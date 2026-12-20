package com.wpaudio.engine

import android.annotation.SuppressLint
import android.app.Application
import android.content.Context

import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.wpaudio.BridgeState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume

/**
 * One card/item scraped from the hidden YouTube Music page — the same shape as
 * the desktop "vstate" cards already used by BridgeState.VCard, so existing UI
 * (PlaylistTile, QueueRow, ...) can render local-engine results unchanged.
 */
data class BridgeCard(
    val kind: String = "",   // song | video | playlist | album | queue | link
    val title: String = "",
    val sub: String = "",
    val meta: String = "",
    val art: String = "",
    val href: String = "",
) {
    fun toVCard() = com.wpaudio.VCard(kind, title, sub, meta, art, href)
}

/** Snapshot of what the hidden player bar reports (engine.ts meta()). */
data class EngineNowPlaying(
    val present: Boolean = false,
    val title: String = "",
    val artist: String = "",
    val album: String = "",
    val artUrl: String = "",
    val positionSec: Double = 0.0,
    val durationSec: Double = 0.0,
    val playing: Boolean = false,
    /** title|artist|duration key; changes whenever the track changes. */
    val key: String = "",
    /** Shuffle toggle state read from the player bar. */
    val shuffleOn: Boolean = false,
    /** "off" | "all" | "one" repeat mode read from the player bar. */
    val repeatMode: String = "off",
)

/** Google sign-in state of the engine WebView. */
enum class SessionState { UNKNOWN, LOGGED_IN, LOGGED_OUT }

/**
 * The local playback engine: a real music.youtube.com page running inside a
 * hidden (1x1, invisible) WebView, driven by assets/ytm_engine.js — the
 * faithful Android port of the desktop V app's engine.ts.
 *
 * Architecture mirrors the desktop:
 *  - Kotlin polls `YTM.meta()` ~1x/sec (the desktop's tick) and updates
 *    [nowPlaying]; scrape results come back through evaluateJavascript's
 *    one-shot ValueCallback (no @JavascriptInterface push needed).
 *  - Commands go the other way via evaluateJavascript.
 *
 * The WebView lives here (application scope, hosted by PlayerService), NOT in
 * a ViewModel, so it survives activity recreation. While the activity is alive
 * the WebView is attached to a 1x1 alpha-0 INVISIBLE host in the window so the
 * page keeps rendering; audio/JS survive either way, but INVISIBLE is safer.
 *
 * Login: [setLoginVisible] surfaces the same WebView full-size in the UI so
 * the user can complete Google sign-in; cookies persist in the WebView cookie
 * manager. Afterwards [session] is re-probed automatically.
 */
object YtmEngine {

    private const val TAG = "wpaudio-engine"
    private const val ENGINE_URL = "https://music.youtube.com"

    // Direct interactive Google form with the continue target set to YouTube
    // Music. The old music.youtube.com/signin link bounced through a passive
    // flow that a cookie-less WebView loops on forever; this page waits for
    // the user and lands back on YTM after sign-in.
    private const val SIGNIN_URL =
        "https://accounts.google.com/v3/signin/identifier" +
            "?continue=https%3A%2F%2Fmusic.youtube.com%2F" +
            "&hl=en&service=youtube&flowName=GlifWebSignIn&flowEntry=ServiceLogin"

    // Desktop Chrome UA — same identity the Electron app uses so YTM serves
    // the full desktop `ytmusic-player` DOM that engine.ts (and this port)
    // expects, instead of the mobile site. See youtube-storm/src/main.ts.
    private const val DESKTOP_UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    // ---------------------------------------------------------------------
    // Public state
    // ---------------------------------------------------------------------

    private val _nowPlaying = MutableStateFlow(EngineNowPlaying())
    val nowPlaying: StateFlow<EngineNowPlaying> = _nowPlaying.asStateFlow()

    private val _session = MutableStateFlow(SessionState.UNKNOWN)
    val session: StateFlow<SessionState> = _session.asStateFlow()

    private val _loginVisible = MutableStateFlow(false)
    val loginVisible: StateFlow<Boolean> = _loginVisible.asStateFlow()

    /** True once attach() has created the WebView and it is loading. */
    val isAttached: Boolean get() = webView != null

    /** The engine WebView itself — the login UI embeds this via AndroidView. */
    val webView: WebView? get() = _webView

    // ---------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------

    @Volatile private var _webView: WebView? = null
    private val attached = AtomicBoolean(false)
    private val polling = AtomicBoolean(false)
    private val mainHandler = Handler(Looper.getMainLooper())

    /** 1x1 host that keeps the WebView "attached" while hidden. */
    private var hiddenHost: ViewGroup? = null

    private var lastKey = ""
    private var ticks = 0
    private var lastGoogleLoad = 0L
    private var appContext: Context? = null
    private var importAttempted = false

    // ---------------------------------------------------------------------
    // Lifecycle
    // ---------------------------------------------------------------------

    /**
     * Create (idempotent) the engine WebView and start the 1s meta poll.
     * Must be called on the main thread (PlayerService.onCreate).
     */
    @SuppressLint("SetJavaScriptEnabled")
    @Synchronized
    fun attach(context: Context) {
        if (_webView != null) {
            ensureHiddenHost(context.applicationContext as? Application ?: context)
            return
        }
        val app = context.applicationContext
        appContext = app
        val wv = WebView(app)
        _webView = wv

        wv.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            useWideViewPort = true
            loadWithOverviewMode = true
            cacheMode = WebSettings.LOAD_DEFAULT
            userAgentString = DESKTOP_UA
            // Hardware acceleration is on by default; ask explicitly so an
            // OEM-disabled default cannot silently break rendering.
            if (android.os.Build.VERSION.SDK_INT >= 28) {
                // no-op: forceHardwareAcceleration was removed; HW accel is
                // governed by the manifest/application tag.
            }
        }
        CookieManager.getInstance().setAcceptCookie(true)
        // Keep the desktop UA's Sec-CH-UA headers honest for Google sign-in:
        // WebView sends its own; there is no header hook on Android, but the
        // desktop UA plus a real WebView Chromium is accepted by Google.
        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView, request: WebResourceRequest
            ): Boolean = false // let YTM's SPA router own all navigation

            // The engine JS must be present on EVERY document: YTM is an SPA
            // and mostly routes in-place, but a full reload (sign-in redirect,
            // playVideoId fallback) wipes window.YTM. Re-inject each time.
            override fun onPageFinished(view: WebView, url: String?) {
                Log.i(TAG, "page finished: $url")
                // A cookie-less WebView gets bounced between music.youtube.com
                // and accounts.google.com forever (neither side ever sets the
                // signed-out cookie). Detect the fast ping-pong and freeze on
                // the interactive sign-in form instead; the probe reads that
                // page as signed-out and the sign-in card works from there.
                val now = android.os.SystemClock.elapsedRealtime()
                if (url != null && url.contains("accounts.google.com") &&
                    !_loginVisible.value
                ) {
                    if (now - lastGoogleLoad < 20000L) {
                        lastGoogleLoad = 0L
                        Log.i(TAG, "sign-in redirect loop detected; freezing on sign-in form")
                        view.loadUrl(SIGNIN_URL)
                    } else {
                        lastGoogleLoad = now
                    }
                }
                injectEngineJs(view)
            }
        }
        // Surface JS warnings/errors from the engine script: a silent syntax
        // error would leave YTM undefined and every probe returning 'null'.
        wv.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: android.webkit.ConsoleMessage): Boolean {
                if (message.messageLevel() >= android.webkit.ConsoleMessage.MessageLevel.WARNING) {
                    Log.w(TAG, "js console: " + message.message())
                }
                return true
            }
        }

        ensureHiddenHost(app)
        hiddenHost?.addView(
            wv,
            ViewGroup.LayoutParams(1, 1)
        )
        wv.alpha = 0f

        wv.loadUrl(ENGINE_URL)

        startPolling()
        attached.set(true)
        Log.i(TAG, "engine attached, loading $ENGINE_URL")
    }

    /** Read assets/ytm_engine.js and evaluate it inside [wv]. Idempotent-ish:
     *  re-defining window.YTM on every page finish is harmless. */
    private fun injectEngineJs(wv: WebView) {
        val js = runCatching {
            wv.context.assets.open("ytm_engine.js").bufferedReader().use { it.readText() }
        }.getOrNull()
        if (js.isNullOrBlank()) {
            Log.e(TAG, "ytm_engine.js asset missing")
            return
        }
        wv.evaluateJavascript(js, null)
    }

    private fun startPolling() {
        if (polling.compareAndSet(false, true)) scheduleTick(1200)
    }

    /** Attach the hidden 1x1 host to the activity window (INVISIBLE, alpha 0). */
    @Synchronized
    fun attachHiddenHost(activity: android.app.Activity) {
        val wv = _webView ?: return
        val decor = activity.window.decorView as ViewGroup
        val host = hiddenHost ?: FrameLayoutHolder.create(activity).also { hiddenHost = it }
        if (host.parent !== decor) {
            runCatching { (host.parent as? ViewGroup)?.removeView(host) }
            decor.addView(host)
        }
        // Re-parent the webview into the host if the login UI took it out.
        if (wv.parent !== host) {
            runCatching { (wv.parent as? ViewGroup)?.removeView(wv) }
            host.addView(wv, ViewGroup.LayoutParams(1, 1))
        }
        host.visibility = android.view.View.INVISIBLE
        host.alpha = 0f
    }

    /** Remove the hidden host from the (recreated) activity window; keep the WebView. */
    @Synchronized
    fun detachHiddenHost(activity: android.app.Activity) {
        val host = hiddenHost ?: return
        runCatching { (host.parent as? ViewGroup)?.removeView(host) }
        // WebView keeps running detached until the next attach/detach cycle.
    }

    private fun ensureHiddenHost(app: Context) {
        if (hiddenHost == null) hiddenHost = FrameLayoutHolder.create(app)
        val host = hiddenHost!!
        host.layoutParams = ViewGroup.LayoutParams(1, 1)
        host.visibility = android.view.View.INVISIBLE
        host.alpha = 0f
    }

    /** Stop polling; keep the WebView alive (service destroy path). */
    fun pausePolling() {
        polling.set(false)
    }

    fun resumePolling() {
        if (_webView == null) return
        if (polling.compareAndSet(false, true)) scheduleTick(1000)
    }

    /** Full teardown (service stopped / mode switched to PC). */
    @Synchronized
    fun shutdown() {
        polling.set(false)
        _loginVisible.value = false
        val wv = _webView
        _webView = null
        attached.set(false)
        lastKey = ""
        _nowPlaying.value = EngineNowPlaying()
        _session.value = SessionState.UNKNOWN
        if (wv != null) {
            runCatching { (wv.parent as? ViewGroup)?.removeView(wv) }
            runCatching { wv.destroy() }
        }
        hiddenHost = null
    }

    // ---------------------------------------------------------------------
    // Poll loop (desktop's 1s tick)
    // ---------------------------------------------------------------------

    private fun scheduleTick(delayMs: Long) {
        mainHandler.postDelayed({
            if (!polling.get()) return@postDelayed
            val wv = _webView
            if (wv == null) { polling.set(false); return@postDelayed }
            wv.evaluateJavascript("window.YTM ? window.YTM.meta() : 'null'") { result ->
                try {
                    if (result != null && result != "null") {
                        val o = JSONObject(result)
                        val np = EngineNowPlaying(
                            present = true,
                            title = o.optString("title", ""),
                            artist = o.optString("artist", ""),
                            album = o.optString("album", ""),
                            artUrl = o.optString("art", ""),
                            positionSec = o.optDouble("now", 0.0),
                            durationSec = o.optDouble("dur", 0.0),
                            playing = o.optBoolean("playing", false),
                            key = o.optString("key", ""),
                            shuffleOn = o.optBoolean("shuffleOn", false),
                            repeatMode = o.optString("repeat", "off"),
                        )
                        _nowPlaying.value = np
                        if (np.key.isNotBlank() && np.key != lastKey) {
                            lastKey = np.key
                            // Listen Again history from the local engine too.
                            BridgeState.noteTrack(np.title, np.artist, null)
                        }
                    } else if (_nowPlaying.value.present) {
                        _nowPlaying.value = EngineNowPlaying()
                    }
                } catch (t: Throwable) {
                    Log.w(TAG, "meta parse failed", t)
                }
                // Probe the session every ~5 ticks (cheap DOM queries).
                if (++ticks % 5 == 0) probeSession()
                scheduleTick(1000)
            }
        }, delayMs)
    }

    private fun probeSession() {
        val wv = _webView ?: return
        wv.evaluateJavascript("window.YTM ? window.YTM.sessionProbe() : 'null'") { result ->
            try {
                if (result == null || result == "null") {
                    // Silent until now: this is the "engine never starts" trap.
                    Log.w(TAG, "probe: YTM object missing on page")
                    return@evaluateJavascript
                }
                val o = JSONObject(result)
                val next = when (o.optString("state", "unknown")) {
                    "in" -> SessionState.LOGGED_IN
                    "out" -> SessionState.LOGGED_OUT
                    else -> SessionState.UNKNOWN
                }
                if (next != _session.value) {
                    Log.i(
                        TAG,
                        "session ${_session.value} -> $next " +
                            "(ready=${o.optBoolean("ready")} signedOut=${o.optBoolean("signedOut")} lib=${o.optInt("library")})"
                    )
                }
                _session.value = next
                // Google blocks sign-in inside embedded browsers, so when the
                // page reports signed-out we try the PC-exported session file
                // once per process before giving the user the sign-in card.
                if (next == SessionState.LOGGED_OUT && !importAttempted) {
                    importAttempted = true
                    Log.i(TAG, "signed out; trying cookie import from session.json")
                    importSessionFromFile()
                }
            } catch (t: Throwable) {
                Log.w(TAG, "session probe failed", t)
            }
        }
    }

    // ---------------------------------------------------------------------
    // JS evaluation helpers (suspend, main-thread)
    // ---------------------------------------------------------------------

    /** Evaluate JS on the engine WebView and return the raw result string. */
    private suspend fun eval(script: String): String? = withContext(Dispatchers.Main) {
        val wv = _webView ?: return@withContext null
        suspendCancellableCoroutine { cont ->
            wv.evaluateJavascript(script) { result ->
                if (cont.isActive) cont.resume(result)
            }
            cont.invokeOnCancellation { /* one-shot callback; nothing to cancel */ }
        }
    }

    private suspend fun evalJson(script: String): JSONObject? =
        eval(script)?.let { runCatching { JSONObject(it) }.getOrNull() }

    private suspend fun evalCards(script: String): List<BridgeCard> {
        val raw = eval(script) ?: return emptyList()
        return runCatching {
            val arr = JSONArray(raw)
            (0 until arr.length()).mapNotNull { i ->
                val o = arr.optJSONObject(i) ?: return@mapNotNull null
                BridgeCard(
                    kind = o.optString("kind", ""),
                    title = o.optString("title", ""),
                    sub = o.optString("sub", ""),
                    meta = o.optString("meta", ""),
                    art = o.optString("art", ""),
                    href = o.optString("href", ""),
                )
            }
        }.getOrDefault(emptyList())
    }

    private suspend fun evalBool(script: String): Boolean =
        eval(script)?.trim() == "true"

    /** True once the YTM DOM (player bar) is mounted and YTM is injected. */
    suspend fun waitForReady(timeoutMs: Long = 30_000): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (System.currentTimeMillis() < deadline) {
            val o = evalJson("YTM ? YTM.ready() : 'null'")
            if (o != null && o.optBoolean("ready", false)) return true
            kotlinx.coroutines.delay(700)
        }
        return false
    }

    // ---------------------------------------------------------------------
    // Public API (milestone 2 builds on these)
    // ---------------------------------------------------------------------

    /** Scrape song/video rows from the visible page. */
    suspend fun scrapeSongs(): List<BridgeCard> = evalCards("YTM ? YTM.scrapeSongs() : '[]'")

    /** Scrape shelf/home cards (playlists, albums, mixes). */
    suspend fun scrapeShelves(): List<BridgeCard> = evalCards("YTM ? YTM.scrapeShelves() : '[]'")

    /** Scrape the signed-in library's playlist links. */
    suspend fun scrapeLibrary(): List<BridgeCard> =
        evalCards("YTM ? YTM.scrapeLibraryLinks() : '[]'")

    /** Scrape the player queue. */
    suspend fun queueSongs(): List<BridgeCard> = evalCards("YTM ? YTM.queueSongs() : '[]'")

    /** Play a scraped card by clicking its row's anchor (never direct nav). */
    suspend fun playCard(href: String): Boolean =
        evalBool("YTM ? YTM.playCard(${JSONObject.quote(href)}) : 'false'")

    /** Route the SPA to a path (e.g. "/playlist?list=..." or "library"). */
    suspend fun goto(path: String): Boolean =
        evalBool("YTM ? YTM.goto(${JSONObject.quote(path)}) : 'false'")

    /** Navigate to [href], wait for the router to mount the new page, then
     *  scrape song rows. Used by playlist/search/detail views. */
    suspend fun openAndScrapeSongs(href: String, timeoutMs: Long = 9_000): List<BridgeCard> {
        val before = eval("YTM ? YTM.loc() : ''")?.trim('"') ?: ""
        goto(href)
        // Wait for the URL to change, then give the list a moment to render.
        withTimeoutOrNull(timeoutMs) {
            while (true) {
                kotlinx.coroutines.delay(300)
                val now = eval("YTM ? YTM.loc() : ''")?.trim('"') ?: ""
                if (now != before && now.isNotEmpty()) break
            }
        }
        kotlinx.coroutines.delay(900)
        // Retry once: the SPA sometimes needs two attempts after a route.
        var songs = scrapeSongs()
        if (songs.isEmpty()) {
            kotlinx.coroutines.delay(1200)
            songs = scrapeSongs()
        }
        return songs
    }

    /** Ensure playback is running (toggles only when paused). */
    suspend fun play() = evalBool("YTM ? YTM.play() : 'false'")
    /** Ensure playback is paused (toggles only when playing). */
    suspend fun pause() = evalBool("YTM ? YTM.pause() : 'false'")
    suspend fun toggle() = evalBool("YTM ? YTM.toggle() : 'false'")
    suspend fun next() = evalBool("YTM ? YTM.next() : 'false'")
    suspend fun previous() = evalBool("YTM ? YTM.previous() : 'false'")

    /** Type [q] into YTM's search box and press Enter. */
    suspend fun search(q: String): Boolean =
        evalBool("YTM ? YTM.search(${JSONObject.quote(q)}) : 'false'")

    /** Type [q] into the search box, wait for results to mount, scrape them. */
    suspend fun searchAndScrape(q: String): List<BridgeCard> {
        search(q)
        kotlinx.coroutines.delay(1800)
        var songs = scrapeSongs()
        var tries = 0
        while (songs.isEmpty() && tries < 3) {
            kotlinx.coroutines.delay(900)
            songs = scrapeSongs()
            tries++
        }
        return songs
    }

    suspend fun like(): Boolean = evalBool("YTM ? YTM.like() : 'false'")

    /** Shuffle toggle — mirrors the desktop app's player-bar shuffle button. */
    suspend fun toggleShuffle(): Boolean = evalBool("YTM ? YTM.toggleShuffle() : 'false'")

    /** Repeat cycles off → all → one, exactly like YouTube Music's own button. */
    suspend fun cycleRepeat(): Boolean = evalBool("YTM ? YTM.cycleRepeat() : 'false'")

    /**
     * Transport helper for the UI buttons: "playpause" toggles based on the
     * current playing state, "prev"/"next" step tracks.
     */
    suspend fun transport(action: String) {
        when (action) {
            "playpause" -> if (_nowPlaying.value.playing) pause() else play()
            "next" -> next()
            "prev" -> previous()
        }
    }

    /** True when the library probe says the Google account is signed in. */
    suspend fun isLoggedIn(): Boolean {
        probeSession()
        // probeSession posts asynchronously; give it a beat, then read.
        kotlinx.coroutines.delay(250)
        return _session.value == SessionState.LOGGED_IN
    }

    // ---------------------------------------------------------------------
    // Login flow
    // ---------------------------------------------------------------------

    /**
     * Surface (true) or hide (false) the engine WebView for Google sign-in.
     * When shown, the activity's login overlay embeds [webView] full-size;
     * when hidden, the WebView returns to its 1x1 invisible host and the
     * session state is re-probed.
     */
    fun setLoginVisible(visible: Boolean) {
        val wv = _webView ?: return
        // Detach the WebView and flip the visibility flag in the SAME ordered
        // step. The overlay's AndroidView re-adds this WebView, so flipping the
        // flag from a separate post let recomposition win the race and crash
        // with "child already has a parent".
        val apply = {
            if (visible) {
                // Take the WebView out of the hidden host; the AndroidView
                // overlay will attach it to the login screen.
                runCatching { (wv.parent as? ViewGroup)?.removeView(wv) }
                // The hidden host parks this WebView at alpha 0 so nothing
                // draws behind the UI; bring it back to full visibility now
                // that the login overlay owns it, otherwise the sign-in form
                // renders invisible and the overlay looks empty.
                wv.alpha = 1f
                wv.visibility = android.view.View.VISIBLE
                // Only navigate to the sign-in page when we are not confidently
                // logged in; otherwise we would reload and cut playback.
                if (_session.value != SessionState.LOGGED_IN) wv.loadUrl(SIGNIN_URL)
                _loginVisible.value = true
            } else {
                _loginVisible.value = false
                // The overlay disposes its AndroidView a frame later; put the
                // WebView back after that.
                mainHandler.postDelayed({
                    val host = hiddenHost
                    if (host != null && _webView === wv) {
                        runCatching { (wv.parent as? ViewGroup)?.removeView(wv) }
                        runCatching { host.addView(wv, ViewGroup.LayoutParams(1, 1)) }
                        wv.alpha = 0f
                        host.visibility = android.view.View.INVISIBLE
                        // After the overlay closes the browser may still sit on
                        // the Google page or youtube.com home; take it back to
                        // YouTube Music so the engine page exists. Never reload
                        // while logged in (would cut playback).
                        val u = wv.url.orEmpty()
                        if (_session.value != SessionState.LOGGED_IN &&
                            !u.startsWith(ENGINE_URL)
                        ) {
                            wv.loadUrl(ENGINE_URL)
                        }
                    }
                }, 350)
                // Re-probe the session so the UI drops the sign-in card.
                probeSession()
            }
        }
        if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
            apply()
        } else {
            mainHandler.post(apply)
        }
    }

    /**
     * Google refuses sign-in inside embedded browsers ("This browser or app
     * may not be secure") — the same wall the desktop app hit, which it solved
     * with scripts/import-login.js: lift the session out of a real browser
     * instead of building one inside the app. Android port: the PC tool drops
     * the extracted cookies into this app's external files dir as
     * session.json; we inject every cookie into the WebView cookie manager and
     * reload YouTube Music so the page picks the session up.
     * Returns the number of cookies injected (0 when no usable file).
     */
    fun importSessionFromFile(): Int {
        val dir = appContext?.getExternalFilesDir(null) ?: return 0
        val file = java.io.File(dir, "session.json")
        if (!file.exists()) return 0
        val text = runCatching { file.readText() }.getOrNull() ?: return 0
        val root = runCatching { JSONObject(text) }.getOrNull() ?: return 0
        if (!root.optBoolean("ok", false)) {
            Log.w(TAG, "session import: source said ok=false (${root.optString("error")})")
            return 0
        }
        val arr = root.optJSONArray("cookies") ?: JSONArray()
        val cm = CookieManager.getInstance()
        val nowSec = System.currentTimeMillis() / 1000
        var set = 0
        for (i in 0 until arr.length()) {
            val c = arr.optJSONObject(i) ?: continue
            val name = c.optString("name")
            val value = c.optString("value")
            val domain = c.optString("domain")
            if (name.isEmpty() || value.isEmpty() || domain.isEmpty()) continue
            // Chromium's cookie parser rejects CTL characters outright.
            if (value.any { it.code < 0x20 || it.code == 0x7f }) continue
            val sb = StringBuilder()
            sb.append(name).append('=').append(value)
            sb.append("; Path=").append(c.optString("path").ifEmpty { "/" })
            sb.append("; Domain=").append(domain)
            if (c.optBoolean("secure", false)) sb.append("; Secure")
            val expires = c.optLong("expires", 0)
            if (expires > nowSec) sb.append("; Max-Age=").append(expires - nowSec)
            when (c.optString("sameSite", "unspecified")) {
                "no_restriction" -> sb.append("; SameSite=None")
                "strict" -> sb.append("; SameSite=Strict")
                "lax" -> sb.append("; SameSite=Lax")
            }
            runCatching {
                cm.setCookie("https://" + domain.trimStart('.'), sb.toString())
                set++
            }.onFailure { Log.w(TAG, "cookie set failed $name@$domain: ${it.message}") }
            // Belt and braces: some WebView builds ignore the Domain attribute
            // and store host-only cookies. A second copy pinned to the exact
            // page host guarantees music.youtube.com receives its session.
            if (domain.endsWith("youtube.com")) {
                runCatching { cm.setCookie("https://music.youtube.com/", sb.toString()) }
                    .onFailure { Log.w(TAG, "cookie set failed (page host) $name: ${it.message}") }
            }
        }
        cm.flush()
        Log.i(TAG, "session import: injected $set/${arr.length()} cookies from session.json")
        _webView?.post { _webView?.loadUrl(ENGINE_URL) }
        return set
    }

    /** Helper: load the sign-in URL explicitly (unused by default flow). */
    fun loadSignIn() {
        _webView?.loadUrl(SIGNIN_URL)
    }

    /** Album-art byte fetch helper (for future history snapshots). */
    suspend fun fetchArt(url: String): ByteArray? = withContext(Dispatchers.IO) {
        if (url.isBlank()) return@withContext null
        runCatching {
            val conn = java.net.URL(url).openConnection()
            conn.connectTimeout = 8000
            conn.readTimeout = 8000
            conn.getInputStream().use { it.readBytes() }
        }.getOrNull()
    }

    private object FrameLayoutHolder {
        fun create(context: Context): ViewGroup = android.widget.FrameLayout(context)
    }
}