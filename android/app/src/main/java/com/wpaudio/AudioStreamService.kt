package com.wpaudio

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.PlaybackParams
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import android.widget.Toast
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import com.wpaudio.audio.ClockPi
import com.wpaudio.audio.DspPass
import com.wpaudio.audio.JitterBuffer
import com.wpaudio.data.migrateJitterLatency
import com.wpaudio.data.readSettings
import com.wpaudio.data.settingsDataStore
import com.wpaudio.dsp.ChannelMode
import com.wpaudio.net.StreamClient
import kotlinx.coroutines.runBlocking
import java.net.SocketException
import java.net.SocketTimeoutException
import kotlin.math.min

/**
 * Foreground media-playback service for the v2 stream (PROTOCOL.md §4).
 *
 * Playback chain per session:
 *   UDP rx thread  -> JitterBuffer (reorder + PLC + adaptive depth)
 *   play thread    -> DspPass (routing + one ramped gain scalar) -> AudioTrack
 *   watch thread   -> host heartbeat liveness, phb telemetry, time sync
 *   clock control  -> ClockPi nudges playback speed ±0.5% to hold buffer level
 *
 * The whole session sits in a reconnect loop: a host rate/device change
 * (stream_event), a dead heartbeat, or a dropped socket ends the session and
 * re-handshakes with the session id, so recovery is automatic when the user
 * left "auto reconnect" on.
 */
class AudioStreamService : Service() {

    private val dataStore: DataStore<Preferences> by lazy { settingsDataStore }

    private var audioTrack: AudioTrack? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var client: StreamClient? = null
    private val threads = mutableListOf<Thread>()

    /** Outer loop alive (service wants a stream). */
    @Volatile private var streaming = false
    /** Inner session alive; flipped by any worker that must end it. */
    @Volatile private var sessionAlive = false
    /** Set by stream_event / watchdog; the session loop re-handshakes. */
    @Volatile private var sessionEnded = false
    /** Session id of the last good connection, for resume. */
    private var lastSessionId: String? = null

    private val mainHandler = Handler(Looper.getMainLooper())

    /** Main-thread work for onStartCommand, run on a worker so StrictMode is happy. */
    private data class StartRequest(
        val hostIp: String,
        val hostPort: Int,
        val sampleRate: Int,
        val routing: String,
        val jitterMs: Int,
        val gainDb: Float,
        val autoReconnect: Boolean,
    )

    private enum class SessionOutcome { STOP, RECONNECT }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(1, buildNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (streaming) return START_STICKY

        val settings = runBlocking {
            // One-time: lower the old 320 ms default buffer *before* it is
            // read, so a background-updated service never streams with the
            // fat buffer even if the app UI was never opened (idempotent).
            migrateJitterLatency(dataStore)
            readSettings(dataStore)
        }
        if (settings.hostIp.isBlank()) {
            ConnectionState.failed("", 0, "No host set")
            stopSelf()
            return START_NOT_STICKY
        }
        ConnectionState.connecting(settings.hostIp, settings.hostPort)

        // The handshake is real network I/O: never run it on the main thread
        // (StrictMode's NetworkOnMainThreadException killed earlier attempts).
        val req = StartRequest(
            settings.hostIp, settings.hostPort, settings.sampleRate,
            settings.routing, settings.jitterMs, settings.gainDb,
            settings.autoReconnect,
        )
        Thread { startStream(req) }.apply { name = "wpaudio-start" }.start()
        return START_STICKY
    }

    /**
     * Catch-all boundary for the start worker. Anything thrown here previously took
     * down the whole process (that is what made Connect "just exit the app"), so the
     * service is shut down cleanly instead.
     */
    private fun startStream(req: StartRequest) {
        try {
            startStreamInner(req)
        } catch (t: Throwable) {
            Log.e(TAG, "start failed", t)
            ConnectionState.failed(req.hostIp, req.hostPort, "Streaming failed: ${t.javaClass.simpleName}")
            toastOnMain("Streaming failed: ${t.javaClass.simpleName}")
            stopSelf()
        }
    }

    private fun startStreamInner(req: StartRequest) {
        // Drop any lingering session from a restart race, then give the OS a
        // beat to finish releasing the UDP port before we rebind it.
        releaseSession()
        Thread.sleep(400)
        streaming = true
        acquireLocks()

        var backoffMs = 1000L
        while (streaming) {
            // Control handshake first so a dead host never leaves us half-started.
            // A transient Wi-Fi blip or a host that is still coming up should not end
            // the session, so retry with backoff before giving up.
            val streamClient = doHandshake(req)
            if (streamClient == null) {
                if (!req.autoReconnect) {
                    val reason = "Handshake failed - check the PC host is running"
                    ConnectionState.failed(req.hostIp, req.hostPort, reason)
                    toastOnMain(reason)
                    stopSelf()
                    return
                }
                // Auto-reconnect: keep trying forever (capped backoff) while the
                // service lives; Disconnect stops the outer loop.
                ConnectionState.connecting(req.hostIp, req.hostPort)
                Log.w(TAG, "reconnect: retrying in ${backoffMs}ms")
                Thread.sleep(backoffMs)
                backoffMs = min(backoffMs * 2, 15_000L)  // spec: reconnect backoff caps at 15s
                continue
            }
            backoffMs = 1000L
            client = streamClient
            lastSessionId = streamClient.sessionId.ifBlank { lastSessionId }
            ConnectionState.connected(req.hostIp, req.hostPort)
            NowPlayingState.transport = { action -> streamClient.transport(action) }
            // Phone -> PC navigation commands (open a playlist/row, go home).
            NowPlayingState.sendCommand = { action, href -> streamClient.sendCmd(action, href) }
            // Host volume authority -> ramped scalar in the DSP pass.
            streamClient.onVolume = { scalar -> dspPass?.setTargetScalar(scalar) }
            // Host changed rate/device/frame size: rebuild the whole chain.
            streamClient.onStreamEvent = { _, _ -> sessionEnded = true; sessionAlive = false }

            val outcome = runSession(req, streamClient)
            runCatching { streamClient.disconnect() }
            client = null
            if (outcome == SessionOutcome.STOP || !streaming) return
            // RECONNECT: loop around and re-handshake (with resume id).
            if (!req.autoReconnect) {
                ConnectionState.failed(req.hostIp, req.hostPort, "Stream dropped")
                toastOnMain("Stream dropped - auto reconnect is off")
                stopSelf()
                return
            }
            ConnectionState.connecting(req.hostIp, req.hostPort)
        }
    }

    /** HANDSHAKE_ATTEMPTS tries with 1/2/4 s backoff; null when all fail. */
    private fun doHandshake(req: StartRequest): StreamClient? {
        var lastBindError: Exception? = null
        for (attempt in 0 until HANDSHAKE_ATTEMPTS) {
            if (!streaming && attempt > 0) break
            val candidate = try {
                StreamClient(
                    req.hostIp, req.hostPort, STREAM_LISTEN_PORT, req.sampleRate,
                    resumeSessionId = lastSessionId,
                ).apply {
                    // Must be set before handshake(): the host pushes the current
                    // track in the same burst as the handshake ack.
                    onTrack = { frame -> NowPlayingState.update(frame) }
                    // Desktop V player state feed (playlists / shelves / queue / rows).
                    onVState = { frame -> BridgeState.update(frame) }
                }
            } catch (e: Exception) {
                lastBindError = e
                null
            }
            if (candidate != null && candidate.handshake()) {
                return candidate
            }
            runCatching { candidate?.disconnect() }
            if (attempt < HANDSHAKE_ATTEMPTS - 1) {
                val delayMs = 1000L * (1L shl attempt)  // 1s, 2s, 4s
                Log.w(TAG, "handshake attempt ${attempt + 1} failed, retrying in ${delayMs}ms")
                Thread.sleep(delayMs)
            }
        }
        lastBindError?.let { Log.e(TAG, "could not open audio port $STREAM_LISTEN_PORT", it) }
        Log.e(TAG, "handshake failed to ${req.hostIp}:${req.hostPort} after $HANDSHAKE_ATTEMPTS attempts")
        return null
    }

    /** Current session's DSP pass, so the volume callback can reach it. */
    @Volatile private var dspPass: DspPass? = null

    /**
     * Run one streaming session until the watchdog, a stream_event, or shutdown
     * ends it. Returns STOP when the service is going away, RECONNECT otherwise.
     */
    private fun runSession(req: StartRequest, streamClient: StreamClient): SessionOutcome {
        // Drop workers from previous sessions so the list stays small across
        // many reconnects.
        synchronized(threads) { threads.removeAll { !it.isAlive } }
        val mode = routingModeFrom(req.routing)
        val outChannels = if (mode == ChannelMode.STEREO || mode == ChannelMode.SWAP) 2 else 1
        val rate = streamClient.negotiatedSampleRate
        val frameMs = streamClient.negotiatedFrameMs

        val channelConfig = if (outChannels == 2) AudioFormat.CHANNEL_OUT_STEREO
                            else AudioFormat.CHANNEL_OUT_MONO
        val minBuffer = AudioTrack.getMinBufferSize(rate, channelConfig, AudioFormat.ENCODING_PCM_16BIT)
            .coerceAtLeast(1)
        // The track holds a cushion on top of the jitter buffer so a scheduling
        // hiccup in the play loop never becomes silence. We never pre-fill it:
        // the PI loop keeps the JitterBuffer at target and the track stays near
        // empty, which is what keeps end-to-end latency low.
        val trackCushionBytes = (req.jitterMs.toLong() * 3 / 2 * rate / 1000 * outChannels * 2).toInt()
        // AudioTrack.Builder is the only API surface that carries audio
        // attributes + performance mode (the legacy constructor has neither).
        val audioFormat = AudioFormat.Builder()
            .setSampleRate(rate)
            .setChannelMask(channelConfig)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .build()
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
            .build()
        val builder = AudioTrack.Builder()
            .setContext(applicationContext)
            .setAudioAttributes(attrs)
            .setAudioFormat(audioFormat)
            .setBufferSizeInBytes((trackCushionBytes * 2).coerceAtLeast(minBuffer * 2))
            .setTransferMode(AudioTrack.MODE_STREAM)
        // Low-latency fast path (API 27+): the same AAudio path Oboe wraps,
        // without dragging the NDK into the build.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
        }
        val track = builder.build()
        audioTrack = track

        val jb = JitterBuffer(
            // frameBytes is the interleaved CHANNEL STRIDE (channels x 2 B)
            // that the PLC fade walks samples by -- not the whole-frame size.
            // Host input is always stereo int16, so the stride is 4. Passing
            // the full frame byte count made the fade compute 960 channels and
            // a 1-sample ramp: concealed bursts played unfaded and the frame
            // that filled the gap was muted to silence.
            frameBytes = 4,
            sampleRate = rate,
            expectedFrameMs = frameMs.toFloat(),
            initialTargetMs = req.jitterMs,
        )
        val dsp = DspPass()
        dsp.setTargetScalar(streamClient.hostVolumeScalar)
        dspPass = dsp
        val clock = ClockPi()

        sessionAlive = true
        sessionEnded = false

        // Pre-roll: half the target depth before the first write, so the very
        // first Wi-Fi hiccup is already covered. Timeout keeps an idle host
        // (send_when_idle=false sends nothing) from hanging the session.
        val preRollFrames = maxOf(1, jb.targetFrames / 2)
        val preRollDeadline = SystemClock.elapsedRealtime() + 3000

        // Receive: UDP datagrams -> jitter buffer (reorder/PLC happen inside).
        spawn("rx") {
            while (sessionAlive && streaming) {
                val frame = try {
                    streamClient.udpReceiveFrame()
                } catch (_: SocketTimeoutException) {
                    continue   // idle host; watchdog decides if this is fatal
                } catch (_: SocketException) {
                    break      // socket closed during shutdown; not an error
                }
                if (frame == null || frame.payload.isEmpty()) continue
                jb.offer(frame, SystemClock.elapsedRealtime())
            }
        }

        // Play: jitter buffer -> DSP -> AudioTrack, with the PI clock loop.
        spawn("play") {
            var primed = false
            var lastPi = SystemClock.elapsedRealtime()
            while (sessionAlive && streaming) {
                val now = SystemClock.elapsedRealtime()
                if (!primed) {
                    if (jb.heldFrames < preRollFrames) {
                        // Buffer not pre-rolled yet: keep waiting, unless the
                        // host is idle past the pre-roll deadline (start anyway).
                        if (now <= preRollDeadline) { Thread.sleep(10); continue }
                    }
                    primed = true
                    track.play()
                }
                val payload = jb.take(now)
                if (payload == null) {
                    // Nothing ready: holdback window or total starvation. Sleep
                    // briefly; the track simply underruns while the host is idle,
                    // which is correct (no PCM means no sound, no artificial gaps).
                    Thread.sleep(10)
                    continue
                }
                val out = dsp.process(payload, payload.size, mode, req.gainDb)
                var off = 0
                while (off < out.size && sessionAlive && streaming) {
                    val n = track.write(out, off, out.size - off)
                    if (n <= 0) break
                    off += n
                }

                // Clock-drift control: hold the buffer at target by nudging the
                // playback speed within ±0.5% (inaudible), every 250 ms.
                if (now - lastPi >= 250) {
                    lastPi = now
                    val speed = clock.update(jb.heldFrames, jb.targetFrames, now)
                    if (speed != 1.0f) {
                        runCatching {
                            val params = PlaybackParams()
                            params.speed = speed
                            track.playbackParams = params
                        }
                    }
                }
            }
        }

        // Watch: host liveness, phone heartbeat telemetry, clock sync.
        spawn("watch") {
            var lastPhb = 0L
            var lastSync = 0L
            while (sessionAlive && streaming) {
                Thread.sleep(500)
                val now = SystemClock.elapsedRealtime()
                if (now - lastPhb >= 1000) {
                    lastPhb = now
                    streamClient.sendPhb(org.json.JSONObject().apply {
                        put("buffer_ms", jb.heldFrames * frameMs)
                        put("target_ms", jb.targetFrames * frameMs)
                        put("lost_frames", jb.lostFrames)
                        put("plc_frames", jb.plcFrames)
                        put("drift", clock.rate.toDouble())
                        put("proto", streamClient.proto)
                    })
                }
                if (now - lastSync >= 5000) {
                    lastSync = now
                    streamClient.timeSync()
                }
                // Liveness: 2.5 heartbeat intervals without hb or pong (PROTOCOL §3).
                // Only enforced once the host has proven it sends heartbeats, so a
                // genuinely old v1 host is never wrongly declared dead.
                if (streamClient.hbSeen && !streamClient.hostAlive(5000)) {
                    Log.w(TAG, "host heartbeat stale - ending session")
                    sessionEnded = true
                    sessionAlive = false
                }
            }
        }

        // Wait for any worker to end the session, then tear it down.
        while (sessionAlive && streaming) {
            Thread.sleep(100)
        }
        sessionAlive = false
        threads.forEach { it.interrupt() }
        // rx may be blocked in udpSocket.receive() for up to its soTimeout;
        // give the workers a moment to notice, then move on regardless.
        Thread.sleep(200)
        try { track.stop() } catch (_: IllegalStateException) {}
        runCatching { track.release() }
        if (audioTrack === track) audioTrack = null
        dspPass = null
        return if (streaming) SessionOutcome.RECONNECT else SessionOutcome.STOP
    }

    override fun onDestroy() {
        streaming = false
        sessionAlive = false
        ConnectionState.idle()
        NowPlayingState.transport = null
        NowPlayingState.sendCommand = null
        NowPlayingState.clear()
        BridgeState.clearVState()
        synchronized(threads) {
            threads.forEach { it.interrupt() }
            threads.clear()
        }
        audioTrack?.let {
            try { it.stop() } catch (_: IllegalStateException) {}
            it.release()
        }
        audioTrack = null
        dspPass = null
        releaseSession()
        releaseLocks()
        super.onDestroy()
    }

    /** Close the control socket and free the UDP listen port. */
    private fun releaseSession() {
        client?.disconnect()
        client = null
    }

    /**
     * Toast must run on the main looper. startStream() works on the "wpaudio-start"
     * worker thread, and calling Toast.makeText() there throws
     * "Can't toast on a thread that has not called Looper.prepare()" and killed the
     * whole app the moment a connection attempt failed.
     */
    private fun toastOnMain(message: String) {
        mainHandler.post {
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        }
    }

    private fun spawn(name: String, body: () -> Unit) {
        val t = Thread {
            try {
                body()
            } catch (_: InterruptedException) {
                // shutdown requested
            } catch (t: Throwable) {
                Log.e(TAG, "session worker $name died", t)
                sessionAlive = false
            }
        }
        t.name = "wpaudio-$name"
        t.isDaemon = true
        synchronized(threads) { threads.add(t) }
        t.start()
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireLocks() {
        if (wakeLock == null) {
            val powerMgr = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = powerMgr.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wpaudio:stream").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
        if (wifiLock == null) {
            val wifiMgr = getSystemService(Context.WIFI_SERVICE) as WifiManager
            wifiLock = wifiMgr.createWifiLock(WifiManager.WIFI_MODE_FULL_LOW_LATENCY, "wpaudio:wifi").apply {
                setReferenceCounted(false)
                acquire()
            }
        }
    }

    private fun releaseLocks() {
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
    }

    private fun buildNotification(): Notification {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Audio Streaming",
            NotificationManager.IMPORTANCE_LOW
        )
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("V audio")
            .setContentText("Receiving PC audio over Wi-Fi")
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setOngoing(true)
            .build()
    }

    private fun routingModeFrom(routing: String): ChannelMode = when (routing) {
        "mono" -> ChannelMode.MONO_MIX
        "left" -> ChannelMode.LEFT_ONLY
        "right" -> ChannelMode.RIGHT_ONLY
        "swap" -> ChannelMode.SWAP
        else -> ChannelMode.STEREO
    }

    companion object {
        private const val TAG = "wpaudio"
        private const val CHANNEL_ID = "wpaudio_stream"
        /** Handshake tries before the session is declared dead (1s, 2s, 4s backoff). */
        private const val HANDSHAKE_ATTEMPTS = 4
        /** UDP port this phone listens on for the PCM stream. */
        const val STREAM_LISTEN_PORT = 9600
    }
}