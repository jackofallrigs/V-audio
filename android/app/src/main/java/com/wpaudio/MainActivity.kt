package com.wpaudio

import android.content.Intent
import android.graphics.BitmapFactory
import android.os.Bundle
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.lifecycleScope
import com.wpaudio.data.Settings
import com.wpaudio.data.isBatteryPromptShown
import com.wpaudio.data.markBatteryPromptShown
import com.wpaudio.data.migrateJitter
import com.wpaudio.data.migrateJitterLatency
import com.wpaudio.data.readSettings
import com.wpaudio.data.settingsDataStore
import com.wpaudio.data.settingsFlow
import com.wpaudio.data.updateSettings
import com.wpaudio.engine.BridgeCard
import com.wpaudio.engine.PlayerService
import com.wpaudio.engine.SessionState
import com.wpaudio.engine.YtmEngine
import com.wpaudio.ui.BottomNavBar
import com.wpaudio.ui.DetailView
import com.wpaudio.ui.GlassCard
import com.wpaudio.ui.HomeTab
import com.wpaudio.ui.LibraryTab
import com.wpaudio.ui.ListenAgainTab
import com.wpaudio.ui.LocalDetail
import com.wpaudio.ui.MiniPlayerBar
import com.wpaudio.ui.PcSearchTab
import com.wpaudio.ui.QueueTab
import com.wpaudio.ui.SearchTab
import com.wpaudio.ui.SettingsDrawer
import com.wpaudio.ui.Tab
import kotlinx.coroutines.launch

/**
 * V audio main screen — neon pinkish-purple glassmorphism, mirroring the
 * desktop V player: album-art (or custom-image) backdrop, gradient "V audio"
 * wordmark with search + settings gear, connection status badge, a
 * five-destination bottom navigation bar (Home / Listen Again / Library /
 * Queue / Search) and glass content panels. Both source modes render through
 * the same unified tabs: LOCAL drives them from YtmEngine, PC from the
 * wireless vstate feed.
 */
@Composable
fun MainActivityScreen(
    settings: Settings,
    link: LinkSnapshot,
    track: Track,
    onSettingsChanged: (Settings) -> Unit,
    onPickBackground: () -> Unit,
    modifier: Modifier = Modifier
) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var settingsOpen by remember { mutableStateOf(false) }
    var tab by remember { mutableStateOf(Tab.HOME) }

    val vstate by BridgeState.vstate.collectAsState()
    val history by BridgeState.history.collectAsState()

    // --- Local YouTube Music engine mode ("This phone") -------------------
    val local = settings.sourceMode == "local"
    val engineNp by YtmEngine.nowPlaying.collectAsState()
    val session by YtmEngine.session.collectAsState()
    val loginVisible by YtmEngine.loginVisible.collectAsState()

    // Scraped content for the local tabs (library / shelves / queue / search).
    var libPlaylists by remember { mutableStateOf<List<BridgeCard>>(emptyList()) }
    var libShelves by remember { mutableStateOf<List<BridgeCard>>(emptyList()) }
    var localQueue by remember { mutableStateOf<List<BridgeCard>>(emptyList()) }
    var localLoading by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }
    var searchResults by remember { mutableStateOf<List<VCard>?>(null) }
    var searchLoading by remember { mutableStateOf(false) }
    var detail by remember { mutableStateOf<LocalDetail?>(null) }
    // Monotonic token so a slow scrape cannot overwrite a newer detail view.
    var detailSeq by remember { mutableStateOf(0) }

    // Mode switch: "This phone" runs the engine service (and stops the Wi-Fi
    // streamer so two audio sources never fight); "PC" does the reverse.
    LaunchedEffect(settings.sourceMode) {
        if (local) {
            ctx.stopService(Intent(ctx, AudioStreamService::class.java))
            PlayerService.start(ctx)
            // Once the service has created the WebView, park it in this
            // activity's window (1x1, invisible) so it keeps rendering.
            kotlinx.coroutines.delay(400)
            (ctx as? android.app.Activity)?.let { YtmEngine.attachHiddenHost(it) }
        } else {
            PlayerService.stop(ctx)
        }
    }

    // Refresh scraped library / shelves / queue when those tabs are shown.
    LaunchedEffect(local, tab) {
        if (!local) return@LaunchedEffect
        localLoading = true
        // The engine WebView boots asynchronously; wait briefly for it to attach.
        val deadline = System.currentTimeMillis() + 15_000
        while (!YtmEngine.isAttached && System.currentTimeMillis() < deadline) {
            kotlinx.coroutines.delay(400)
        }
        if (YtmEngine.isAttached) {
            when (tab) {
                Tab.HOME, Tab.LIBRARY -> {
                    libPlaylists = YtmEngine.scrapeLibrary()
                    libShelves = YtmEngine.scrapeShelves()
                }
                Tab.QUEUE -> localQueue = YtmEngine.queueSongs()
                else -> Unit
            }
        }
        localLoading = false
    }

    // Map the engine's now-playing snapshot onto the existing Track shape so
    // NowPlayingCard / MiniPlayerBar / the backdrop render it unchanged.
    val localTrack = remember(engineNp) {
        Track(
            present = engineNp.present,
            title = engineNp.title,
            artist = engineNp.artist,
            album = engineNp.album,
            app = "YouTube Music",
            playing = engineNp.playing,
            positionMs = (engineNp.positionSec * 1000).toLong(),
            durationMs = (engineNp.durationSec * 1000).toLong(),
            artUrl = engineNp.artUrl,
            shuffleOn = engineNp.shuffleOn,
            repeatMode = engineNp.repeatMode,
        )
    }
    val displayTrack = if (local) localTrack else track

    // Transport: local mode drives the engine, PC mode the wireless session.
    val onTransport: (String) -> Unit = { action ->
        if (local) scope.launch { YtmEngine.transport(action) }
        else NowPlayingState.transport?.invoke(action)
    }
    // Like/thumbs-up only exists on the local engine (PC vstate has no like cmd).
    val onLike: (() -> Unit)? = if (local) ({ scope.launch { YtmEngine.like() } }) else null

    // Open a playlist/album/shelf card: LOCAL scrapes the page into the detail
    // push view; PC shows pushed rows if present, else tells the PC to open it.
    val onOpenCard: (VCard) -> Unit = { card ->
        if (local) {
            val token = ++detailSeq
            detail = LocalDetail(
                title = card.title.ifBlank { "YouTube Music" },
                art = card.art,
                subtitle = card.sub,
                loading = true
            )
            scope.launch {
                val songs = YtmEngine.openAndScrapeSongs(card.href).map { it.toVCard() }
                if (detailSeq == token) {
                    detail = LocalDetail(
                        title = card.title.ifBlank { "YouTube Music" },
                        art = card.art,
                        subtitle = card.sub,
                        songs = songs
                    )
                }
            }
        } else {
            val rows = vstate.rows
            if (rows.isNotEmpty()) {
                detail = LocalDetail(
                    title = card.title.ifBlank { "YouTube Music" },
                    art = card.art,
                    subtitle = "${rows.size} tracks",
                    songs = rows
                )
            } else {
                openOnPc(card.href)
                detail = LocalDetail(
                    title = card.title.ifBlank { "YouTube Music" },
                    art = card.art,
                    subtitle = "Sent to the PC",
                    pcNote = "The list opens on the desktop V app. It appears here " +
                        "as soon as the PC pushes its current page."
                )
            }
        }
    }
    val onPlaySong: (VCard) -> Unit = { card ->
        if (local) scope.launch { YtmEngine.playCard(card.href) }
        else openOnPc(card.href)
    }

    val onSubmitSearch: () -> Unit = {
        val q = searchQuery.trim()
        if (q.isNotEmpty() && local) {
            scope.launch {
                searchLoading = true
                searchResults = YtmEngine.searchAndScrape(q).map { it.toVCard() }
                searchLoading = false
            }
        }
    }

    // Root: the backdrop sits BEHIND everything (album art / custom image /
    // flat dark), the glass UI on top.
    Box(modifier = modifier.fillMaxSize()) {
        AppBackdrop(
            mode = settings.backgroundMode,
            customUri = settings.customBackgroundUri,
            track = displayTrack,
            status = link.status
        )

        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 16.dp, vertical = 14.dp)
        ) {
            // App header: gradient wordmark + search entry + settings gear.
            Header(
                onSearch = { tab = Tab.SEARCH },
                onSettings = { settingsOpen = true }
            )
            Spacer(Modifier.height(10.dp))
            // Compact connection status badge.
            StatusBadge(link, settings, local = local, session = session, enginePresent = engineNp.present)
            Spacer(Modifier.height(12.dp))

            // Tab content fills the space between the badge and the bottom nav.
            Box(modifier = Modifier.weight(1f)) {
                val detailView = detail
                when {
                    detailView != null -> DetailView(
                        detail = detailView,
                        onBack = {
                            detail = null
                            if (local) scope.launch { YtmEngine.goto("/") }
                        },
                        onPlay = onPlaySong,
                        onPlayAll = detailView.songs.firstOrNull()?.let { first ->
                            { onPlaySong(first) }
                        }
                    )
                    local -> when (tab) {
                        Tab.HOME -> HomeTab(
                            track = displayTrack,
                            live = true,
                            signedOut = session == SessionState.LOGGED_OUT,
                            loading = localLoading,
                            waitingForPc = false,
                            playlists = libPlaylists.map { it.toVCard() },
                            shelves = libShelves.map { it.toVCard() },
                            browseTitle = "Browse on YouTube Music",
                            onTransport = onTransport,
                            onLike = onLike,
                            onOpenCard = onOpenCard,
                            onSignIn = { YtmEngine.setLoginVisible(true) },
                            emptyHint = "No playlists found yet. Sign in or open the Library tab to browse.",
                            shuffleOn = engineNp.shuffleOn,
                            repeatMode = engineNp.repeatMode,
                            onShuffle = { scope.launch { YtmEngine.toggleShuffle() } },
                            onRepeat = { scope.launch { YtmEngine.cycleRepeat() } }
                        )
                        Tab.LISTEN_AGAIN -> ListenAgainTab(history)
                        Tab.LIBRARY -> LibraryTab(
                            playlists = libPlaylists.map { it.toVCard() },
                            shelves = libShelves.map { it.toVCard() },
                            loading = localLoading,
                            waitingForPc = false,
                            browseTitle = "Browse on YouTube Music",
                            onOpenCard = onOpenCard,
                            emptyHint = "No playlists found yet — browse YouTube Music below."
                        )
                        Tab.QUEUE -> QueueTab(
                            queue = localQueue.map { it.toVCard() },
                            loading = localLoading,
                            waitingForPc = false,
                            emptyHint = "Queue is empty — play something from your library.",
                            onPlay = onPlaySong
                        )
                        Tab.SEARCH -> SearchTab(
                            query = searchQuery,
                            onQueryChange = { searchQuery = it },
                            onSubmit = onSubmitSearch,
                            results = searchResults,
                            loading = searchLoading,
                            onPlay = onPlaySong
                        )
                    }
                    else -> when (tab) {
                        Tab.HOME -> HomeTab(
                            track = displayTrack,
                            live = link.status == LinkStatus.CONNECTED,
                            signedOut = false,
                            loading = false,
                            waitingForPc = !vstate.present,
                            playlists = vstate.playlists,
                            shelves = vstate.shelves,
                            browseTitle = "Browse on your PC",
                            onTransport = onTransport,
                            onLike = null,
                            onOpenCard = onOpenCard,
                            onSignIn = null,
                            emptyHint = "No playlists on the PC yet.",
                            shuffleOn = vstate.shuffleOn,
                            repeatMode = vstate.repeatMode,
                            onShuffle = { NowPlayingState.sendCommand?.invoke("shuffle", null) },
                            onRepeat = { NowPlayingState.sendCommand?.invoke("repeat", null) }
                        )
                        Tab.LISTEN_AGAIN -> ListenAgainTab(history)
                        Tab.LIBRARY -> LibraryTab(
                            playlists = vstate.playlists,
                            shelves = vstate.shelves,
                            loading = false,
                            waitingForPc = !vstate.present,
                            browseTitle = "Browse on your PC",
                            onOpenCard = onOpenCard,
                            emptyHint = "No playlists on the PC yet."
                        )
                        Tab.QUEUE -> QueueTab(
                            queue = vstate.queue,
                            loading = false,
                            waitingForPc = !vstate.present,
                            emptyHint = "Nothing queued on the PC",
                            onPlay = onPlaySong
                        )
                        Tab.SEARCH -> PcSearchTab()
                    }
                }
            }

            // Compact mini-bar keeps transport within reach off the Home tab.
            if (tab != Tab.HOME && displayTrack.present) {
                MiniPlayerBar(
                    title = displayTrack.title,
                    artist = displayTrack.artist,
                    playing = displayTrack.playing,
                    enabled = (if (local) true else link.status == LinkStatus.CONNECTED) && displayTrack.present,
                    onTogglePlay = { onTransport("playpause") },
                    modifier = Modifier.padding(bottom = 10.dp)
                )
                Spacer(Modifier.height(2.dp))
            }

            BottomNavBar(
                selected = tab,
                onSelect = { next ->
                    tab = next
                    detail = null
                    // Tapping the Home nav item also tells the source to navigate
                    // back to its home page, mirroring the desktop's nav behaviour.
                    if (next == Tab.HOME) {
                        if (local) scope.launch { YtmEngine.goto("/") }
                        else NowPlayingState.sendCommand?.invoke("home", null)
                    }
                }
            )
        }
    }

    // Google sign-in overlay: surfaces the engine WebView full-size so the
    // user can complete login; closing it hides the WebView again.
    if (loginVisible) {
        val wv = YtmEngine.webView
        if (wv != null) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .background(Color(0xF00A0314))
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(16.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text(
                        text = "Sign in to YouTube Music",
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        color = Color.White,
                        modifier = Modifier.weight(1f)
                    )
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(percent = 50))
                            .background(Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x339D00FF))))
                            .clickable { YtmEngine.setLoginVisible(false) }
                            .padding(horizontal = 18.dp, vertical = 10.dp)
                    ) {
                        Text("Done", color = Color.White, fontWeight = FontWeight.Bold, fontSize = 14.sp)
                    }
                }
                androidx.compose.ui.viewinterop.AndroidView(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f),
                    factory = {
                        // The WebView is reused between the hidden 1x1 host and
                        // this overlay; detach it first or Compose's addView
                        // throws "child already has a parent" on re-insertion.
                        (wv.parent as? android.view.ViewGroup)?.removeView(wv)
                        wv
                    }
                ) {}
            }
        }
    }

    // Glassmorphic settings drawer/bottom sheet — connection controls + backgrounds.
    if (settingsOpen) {
        SettingsDrawer(
            settings = settings,
            link = link,
            onSettingsChanged = onSettingsChanged,
            ctx = ctx,
            scope = scope,
            onDiscover = { hosts ->
                val first = hosts.firstOrNull()
                if (first != null) {
                    onSettingsChanged(settings.copy(hostIp = first.ip, hostPort = first.controlPort))
                    Toast.makeText(ctx, "Found ${first.name} at ${first.ip}", Toast.LENGTH_SHORT).show()
                } else {
                    Toast.makeText(ctx, "No PC found — enter 192.168.x.x manually", Toast.LENGTH_LONG).show()
                }
            },
            onPickBackground = onPickBackground,
            sessionLabel = when (session) {
                SessionState.LOGGED_IN -> "Signed in to YouTube Music"
                SessionState.LOGGED_OUT -> "Not signed in"
                SessionState.UNKNOWN -> "Checking sign-in…"
            },
            onSignIn = {
                settingsOpen = false
                YtmEngine.setLoginVisible(true)
            },
            onImportSession = {
                val n = YtmEngine.importSessionFromFile()
                Toast.makeText(
                    ctx,
                    if (n > 0) "Imported $n session cookies — reloading YouTube Music"
                    else "No session.json on this phone yet",
                    Toast.LENGTH_LONG
                ).show()
            },
            onClose = { settingsOpen = false }
        )
    }
}

/** Ask the PC to open an href (playlist/album card, queue/row song). */
private fun openOnPc(href: String) {
    if (href.isBlank()) return
    NowPlayingState.sendCommand?.invoke("open", href)
}

/** Gear drawn with Canvas (keeps the APK small, matches the glassy look). */
@Composable
private fun GearIcon(onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .size(38.dp)
            .clip(RoundedCornerShape(percent = 50))
            .background(Brush.linearGradient(listOf(Color(0x33FF007F), Color(0x149D00FF))))
            .border(1.dp, Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x339D00FF))), RoundedCornerShape(percent = 50))
            .clickable { onClick() },
        contentAlignment = Alignment.Center
    ) {
        Canvas(modifier = Modifier.size(20.dp)) {
            val w = size.width
            val h = size.height
            val cx = w / 2f
            val cy = h / 2f
            val ringR = w * 0.24f
            val strokeW = w * 0.14f
            val toothR = w * 0.17f
            // 8 stubby teeth around a HOLLOW ring: a filled centre plus long
            // thin rays read as a sun, not a gear.
            for (i in 0 until 8) {
                val angle = Math.PI * i / 4.0
                val cos = Math.cos(angle).toFloat()
                val sin = Math.sin(angle).toFloat()
                drawLine(
                    NeonPinkishPurple,
                    Offset(cx + ringR * cos, cy + ringR * sin),
                    Offset(cx + (ringR + toothR) * cos, cy + (ringR + toothR) * sin),
                    strokeWidth = strokeW,
                    cap = StrokeCap.Round
                )
            }
            drawCircle(
                NeonPinkishPurple,
                radius = ringR,
                center = Offset(cx, cy),
                style = Stroke(strokeW)
            )
        }
    }
}

/** Global search entry in the top bar (desktop top-bar search): jumps to Search. */
@Composable
private fun SearchIconButton(onClick: () -> Unit) {
    Box(
        modifier = Modifier
            .size(38.dp)
            .clip(RoundedCornerShape(percent = 50))
            .background(Brush.linearGradient(listOf(Color(0x33FF007F), Color(0x149D00FF))))
            .border(1.dp, Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x339D00FF))), RoundedCornerShape(percent = 50))
            .clickable { onClick() },
        contentAlignment = Alignment.Center
    ) {
        Canvas(modifier = Modifier.size(20.dp)) {
            val w = size.width
            val h = size.height
            val strokeW = w * 0.1f
            val r = w * 0.3f
            val c = Offset(w * 0.42f, h * 0.42f)
            drawCircle(NeonPinkishPurple, radius = r, center = c, style = Stroke(strokeW))
            drawLine(
                NeonPinkishPurple,
                Offset(c.x + r * 0.72f, c.y + r * 0.72f),
                Offset(w * 0.92f, h * 0.92f),
                strokeWidth = strokeW,
                cap = StrokeCap.Round
            )
        }
    }
}

/** "V audio" app header: neon gradient wordmark + search + settings gear. */
@Composable
private fun Header(onSearch: () -> Unit, onSettings: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically
    ) {
        // Neon glow behind the wordmark so "V audio" reads as light, not paint.
        Box(
            modifier = Modifier.weight(1f)
        ) {
            Canvas(modifier = Modifier.fillMaxWidth()) {
                val w = size.width
                val h = size.height
                drawCircle(
                    brush = Brush.radialGradient(
                        listOf(Color(0x33FF007F), Color(0x00000000)),
                        center = Offset(w * 0.22f, h / 2f),
                        radius = w * 0.35f
                    ),
                    radius = w * 0.35f,
                    center = Offset(w * 0.22f, h / 2f)
                )
            }
            Text(
                text = "V audio",
                style = TextStyle(
                    fontSize = 26.sp,
                    fontWeight = FontWeight.Bold,
                    brush = Brush.linearGradient(listOf(Color(0xFFFF007F), Color(0xFF9D00FF)))
                ),
                modifier = Modifier.padding(start = 4.dp)
            )
        }
        Spacer(Modifier.width(10.dp))
        SearchIconButton(onSearch)
        Spacer(Modifier.width(8.dp))
        GearIcon(onSettings)
    }
}

/** Compact connection status badge (wireless link or local engine state). */
@Composable
private fun StatusBadge(
    link: LinkSnapshot,
    settings: Settings,
    local: Boolean = false,
    session: SessionState = SessionState.UNKNOWN,
    enginePresent: Boolean = false
) {
    val badgeStatus = if (local) {
        when {
            enginePresent -> LinkStatus.CONNECTED
            session == SessionState.LOGGED_OUT -> LinkStatus.CONNECTING
            else -> LinkStatus.CONNECTING
        }
    } else link.status
    val badgeText = if (local) {
        when {
            session == SessionState.LOGGED_IN -> "This phone · YouTube Music"
            session == SessionState.LOGGED_OUT -> "This phone · sign in for your library"
            enginePresent -> "This phone · starting engine…"
            else -> "This phone · starting engine…"
        }
    } else when {
        link.status == LinkStatus.CONNECTED -> "Connected"
        link.status == LinkStatus.CONNECTING -> "Connecting…"
        link.lastError.isNotBlank() -> "Not connected"
        settings.hostIp.isBlank() -> "No host set"
        else -> "Disconnected"
    }
    GlassCard(accent = dotColor(badgeStatus)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Box(
                modifier = Modifier
                    .size(10.dp)
                    .background(dotColor(badgeStatus), CircleShape)
            )
            Text(
                text = badgeText,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
                color = dotColor(badgeStatus),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

/** Neon pinkish-purple accent used across the V audio UI (#9D00FF). */
internal val NeonPinkishPurple = Color(0xFF9D00FF)

/** Green when streaming, amber while handshaking, red when the link is down. */
private fun dotColor(status: LinkStatus): Color = when (status) {
    LinkStatus.CONNECTED -> Color(0xFF4ADE80)
    LinkStatus.CONNECTING -> Color(0xFFFBBF24)
    LinkStatus.DISCONNECTED -> Color(0xFFF87171)
}

/**
 * App-wide backdrop behind all tabs, honouring the settings choice:
 *  - "art"    : dynamic album-art backdrop (desktop's default behaviour)
 *  - "custom" : the user's picked gallery image under a heavy scrim + neon tint
 *  - "none"   : flat dark
 * No RenderEffect/blur APIs — the soft look comes from the scrim gradients.
 */
@Composable
private fun AppBackdrop(mode: String, customUri: String, track: Track, status: LinkStatus) {
    when (mode) {
        "none" -> Box(
            Modifier
                .fillMaxSize()
                .background(Color(0xFF0A0314))
        )
        "custom" -> if (customUri.isBlank()) {
            MeshBackdrop(status)
        } else {
            Box(modifier = Modifier.fillMaxSize()) {
                coil.compose.AsyncImage(
                    model = customUri,
                    contentDescription = null,
                    modifier = Modifier.fillMaxSize(),
                    contentScale = ContentScale.Crop
                )
                // Heavy dark scrim + subtle neon tint so glass cards stay readable.
                Canvas(modifier = Modifier.fillMaxSize()) {
                    drawRect(Color(0xA605010C))
                    drawCircle(
                        brush = Brush.radialGradient(
                            listOf(Color(0x2AFF007F), Color(0x00000000)),
                            center = Offset(size.width * 0.15f, size.height * 0.12f),
                            radius = size.width * 0.7f
                        ),
                        radius = size.width * 0.7f,
                        center = Offset(size.width * 0.15f, size.height * 0.12f)
                    )
                    drawCircle(
                        brush = Brush.radialGradient(
                            listOf(Color(0x269D00FF), Color(0x00000000)),
                            center = Offset(size.width * 0.88f, size.height * 0.85f),
                            radius = size.width * 0.7f
                        ),
                        radius = size.width * 0.7f,
                        center = Offset(size.width * 0.88f, size.height * 0.85f)
                    )
                    val edge = maxOf(size.width, size.height) * 0.9f
                    drawCircle(
                        brush = Brush.radialGradient(
                            listOf(Color(0x00000000), Color(0x8C000000)),
                            center = Offset(size.width / 2f, size.height / 2f),
                            radius = edge
                        ),
                        radius = edge,
                        center = Offset(size.width / 2f, size.height / 2f)
                    )
                }
            }
        }
        else -> AlbumArtBackdrop(track, status)
    }
}

/**
 * Dynamic background: the currently playing track's album artwork stretched
 * full-screen, with a dark vignette + tint overlay so foreground glass UI stays
 * readable. No blur/RenderEffect APIs — the scrim gradients do the softening,
 * which keeps everything minSdk-24 safe. Falls back to the neon mesh gradient
 * while no artwork is available.
 */
@Composable
private fun AlbumArtBackdrop(track: Track, status: LinkStatus) {
    val bitmap = remember(track.artBytes?.contentHashCode(), track.artId) {
        track.artBytes?.let { bytes ->
            runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
        }
    }
    if (bitmap == null && track.artUrl.isBlank()) {
        // No art yet: the neon mesh gradient carries the theme.
        MeshBackdrop(status)
        return
    }
    Box(modifier = Modifier.fillMaxSize()) {
        if (bitmap != null) {
            Image(
                bitmap = bitmap,
                contentDescription = null,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop
            )
        } else {
            // Local engine: art arrives as a URL, Coil loads it.
            coil.compose.AsyncImage(
                model = track.artUrl,
                contentDescription = null,
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop
            )
        }
        // Dark vignette: a flat tint for readability plus edge darkening so the
        // centre of the art glows through while the corners fade to black.
        Canvas(modifier = Modifier.fillMaxSize()) {
            drawRect(Color(0x4D000000))
            val edge = maxOf(size.width, size.height) * 0.9f
            val center = Offset(size.width / 2f, size.height / 2f)
            drawCircle(
                brush = Brush.radialGradient(
                    listOf(Color(0x00000000), Color(0x8C000000)),
                    center = center,
                    radius = edge
                ),
                radius = edge,
                center = center
            )
        }
    }
}

/**
 * Background: a deep mesh gradient lit by three soft radial neon orbs.
 * The accent orb takes the link colour.
 */
@Composable
private fun MeshBackdrop(status: LinkStatus) {
    val accent = when (status) {
        LinkStatus.CONNECTED -> Color(0x33FF007F)
        LinkStatus.CONNECTING -> Color(0x339D00FF)
        LinkStatus.DISCONNECTED -> Color(0x33E2555B)
    }
    Canvas(Modifier.fillMaxSize()) {
        drawCircle(
            Brush.radialGradient(listOf(Color(0x4DFF007F), Color(0x00000000)), center = Offset(size.width * 0.15f, size.height * 0.12f), radius = size.width * 0.65f),
            radius = size.width * 0.65f,
            center = Offset(size.width * 0.15f, size.height * 0.12f)
        )
        drawCircle(
            Brush.radialGradient(listOf(Color(0x409D00FF), Color(0x00000000)), center = Offset(size.width * 0.9f, size.height * 0.38f), radius = size.width * 0.55f),
            radius = size.width * 0.55f,
            center = Offset(size.width * 0.9f, size.height * 0.38f)
        )
        drawCircle(
            Brush.radialGradient(listOf(accent, Color(0x00000000)), center = Offset(size.width * 0.4f, size.height * 0.92f), radius = size.width * 0.6f),
            radius = size.width * 0.6f,
            center = Offset(size.width * 0.4f, size.height * 0.92f)
        )
    }
}

/**
 * Host Activity: wires Compose content to the DataStore settings and starts
 * AudioStreamService via the Connect/Disconnect buttons in the settings drawer.
 */
class MainActivity : ComponentActivity() {

    /**
     * Gallery photo picker for the custom background. PickVisualMedia is the
     * modern contract and transparently falls back to the documents UI on
     * older devices, so it is minSdk-24 safe.
     */
    private val pickBackground = registerForActivityResult(
        ActivityResultContracts.PickVisualMedia()
    ) { uri ->
        if (uri != null) {
            // Keep read access across reboots; some providers do not support
            // persistable grants, in which case the URI still works this session.
            runCatching {
                contentResolver.takePersistableUriPermission(
                    uri, Intent.FLAG_GRANT_READ_URI_PERMISSION
                )
            }
            val app = applicationContext
            lifecycleScope.launch {
                val current = readSettings(app.settingsDataStore)
                updateSettings(
                    app.settingsDataStore,
                    current.copy(customBackgroundUri = uri.toString(), backgroundMode = "custom")
                )
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        handlePairIntent(intent)
        // Keep the engine WebView attached to the window (1x1, invisible) so
        // the hidden YouTube Music page keeps rendering while the glass UI is
        // on top. The WebView itself lives in PlayerService/YtmEngine scope.
        YtmEngine.attachHiddenHost(this)
        setContent {
            val scope = rememberCoroutineScope()
            // One-time settings migrations: raise a buffer saved under the old
            // 10-200 ms slider, then lower the old 320 ms default for latency.
            LaunchedEffect(Unit) {
                migrateJitter(settingsDataStore)
                migrateJitterLatency(settingsDataStore)
            }
            val settings by settingsFlow(settingsDataStore).collectAsState(initial = Settings())
            // The service is started unbound, so it publishes link state through
            // ConnectionState; observing it here is what makes the badge update.
            val link by ConnectionState.snapshot.collectAsState()
            val track by NowPlayingState.track.collectAsState()
            MainActivityScreen(
                settings = settings,
                link = link,
                track = track,
                onSettingsChanged = { updated ->
                    scope.launch { updateSettings(settingsDataStore, updated) }
                },
                onPickBackground = {
                    pickBackground.launch(
                        PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)
                    )
                }
            )
            // One-time nudge: the first time a PC stream connects, offer to
            // exempt the app from battery optimization so Doze can't suspend
            // the stream when the screen sleeps.
            BatteryPromptGate(link)
        }
    }

    /**
     * QR pairing (PROTOCOL section 6): the PC dashboard renders a
     * wpaudio://pair?proto=2&ip=...&cp=... deep link that stock camera apps
     * open straight into the app. Prefill the host fields so the user only
     * has to press Connect. The singleTop launch mode delivers repeat scans
     * here instead of stacking activity instances.
     */
    private fun handlePairIntent(intent: Intent?) {
        val data = intent?.data ?: return
        if (data.scheme != "wpaudio" || data.host != "pair") return
        val ip = data.getQueryParameter("ip")?.takeIf { it.isNotBlank() } ?: return
        val port = data.getQueryParameter("cp")?.toIntOrNull() ?: 9100
        Toast.makeText(this, "Pairing with $ip — press Connect", Toast.LENGTH_LONG).show()
        lifecycleScope.launch {
            val current = readSettings(settingsDataStore)
            updateSettings(settingsDataStore, current.copy(hostIp = ip, hostPort = port))
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handlePairIntent(intent)
    }

    override fun onDestroy() {
        // The window goes away with the Activity; the engine WebView itself
        // lives on in PlayerService scope until the service is stopped.
        YtmEngine.detachHiddenHost(this)
        super.onDestroy()
    }
}

/**
 * One-time nudge: the first time a PC stream reaches CONNECTED while the app is
 * still subject to battery optimization, offer to request an exemption so
 * Android's Doze mode can't suspend the stream when the screen sleeps. Asked at
 * most once (the flag is persisted); the exemption itself is granted through the
 * system dialog, so the use stays user-initiated and Play-policy compliant.
 */
@Composable
private fun BatteryPromptGate(link: LinkSnapshot) {
    val ctx = LocalContext.current
    val scope = rememberCoroutineScope()
    var show by remember { mutableStateOf(false) }

    LaunchedEffect(link.status) {
        if (link.status == LinkStatus.CONNECTED &&
            Battery.isOptimized(ctx) &&
            !isBatteryPromptShown(ctx.settingsDataStore)
        ) {
            show = true
        }
    }

    if (show) {
        AlertDialog(
            onDismissRequest = {
                show = false
                scope.launch { markBatteryPromptShown(ctx.settingsDataStore) }
            },
            title = { Text("Keep streaming in the background?") },
            text = {
                Text(
                    "Android's battery optimizer can pause V audio when the screen " +
                        "turns off, cutting off playback from your PC. Allowing " +
                        "unrestricted background access keeps the stream alive. You " +
                        "can change this later in your phone's battery settings."
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    show = false
                    Battery.requestExemption(ctx)
                    scope.launch { markBatteryPromptShown(ctx.settingsDataStore) }
                }) { Text("Allow") }
            },
            dismissButton = {
                TextButton(onClick = {
                    show = false
                    scope.launch { markBatteryPromptShown(ctx.settingsDataStore) }
                }) { Text("Not now") }
            }
        )
    }
}