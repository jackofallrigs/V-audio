package com.wpaudio

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.net.wifi.WifiManager
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.widget.Toast
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import com.wpaudio.data.readSettings
import com.wpaudio.data.settingsDataStore
import com.wpaudio.dsp.ChannelMode
import com.wpaudio.dsp.applyGain
import com.wpaudio.dsp.routeFrames
import com.wpaudio.net.StreamClient
import kotlinx.coroutines.runBlocking
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Foreground media-playback service: receives 16-bit PCM over UDP from the PC host,
 * applies channel routing + gain, and plays it through AudioTrack.
 */
class AudioStreamService : Service() {

    private val dataStore: DataStore<Preferences> by lazy { settingsDataStore }

    private var audioTrack: AudioTrack? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var client: StreamClient? = null
    private val bufferQueue = LinkedBlockingQueue<ByteArray>()
    private val threads = mutableListOf<Thread>()

    @Volatile private var streaming = false

    private val mainHandler = Handler(Looper.getMainLooper())

    /** Main-thread work for onStartCommand, run on a worker so StrictMode is happy. */
    private data class StartRequest(
        val hostIp: String,
        val hostPort: Int,
        val sampleRate: Int,
        val routing: String,
        val jitterMs: Int,
        val gainDb: Float,
    )

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        startForeground(1, buildNotification())
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (streaming) return START_STICKY

        val settings = runBlocking { readSettings(dataStore) }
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

        // Control handshake first so a dead host never leaves us half-started.
        // A transient Wi-Fi blip or a host that is still coming up should not end
        // the session, so retry with backoff before giving up.
        var streamClient: StreamClient? = null
        var lastBindError: Exception? = null
        for (attempt in 0 until HANDSHAKE_ATTEMPTS) {
            if (!streaming && attempt > 0) break
            val candidate = try {
                StreamClient(req.hostIp, req.hostPort, STREAM_LISTEN_PORT, req.sampleRate).apply {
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
                streamClient = candidate
                break
            }
            runCatching { candidate?.disconnect() }
            if (attempt < HANDSHAKE_ATTEMPTS - 1) {
                val delayMs = 1000L * (1L shl attempt)  // 1s, 2s, 4s
                Log.w(TAG, "handshake attempt ${attempt + 1} failed, retrying in ${delayMs}ms")
                Thread.sleep(delayMs)
            }
        }
        if (streamClient == null) {
            lastBindError?.let { Log.e(TAG, "could not open audio port $STREAM_LISTEN_PORT", it) }
            Log.e(TAG, "handshake failed to ${req.hostIp}:${req.hostPort} after $HANDSHAKE_ATTEMPTS attempts")
            val reason = lastBindError?.message ?: "Handshake failed - check the PC host is running"
            ConnectionState.failed(req.hostIp, req.hostPort, reason)
            toastOnMain(reason)
            stopSelf()
            return
        }
        client = streamClient
        ConnectionState.connected(req.hostIp, req.hostPort)
        NowPlayingState.transport = { action -> streamClient.transport(action) }
        // Phone -> PC navigation commands (open a playlist/row, go home).
        NowPlayingState.sendCommand = { action, href -> streamClient.sendCmd(action, href) }

        acquireLocks()

        val mode = routingModeFrom(req.routing)
        val channelConfig = when (mode) {
            ChannelMode.STEREO -> AudioFormat.CHANNEL_OUT_STEREO
            else -> AudioFormat.CHANNEL_OUT_MONO
        }
        // Output channels: stereo stays 2, every other routing mode outputs mono.
        val outChannels = if (mode == ChannelMode.STEREO) 2 else 1
        val jitterBytes = req.jitterMs * req.sampleRate * 2 * outChannels / 1000
        val minBuffer = AudioTrack.getMinBufferSize(req.sampleRate, channelConfig, AudioFormat.ENCODING_PCM_16BIT)
        // The AudioTrack itself holds a second cushion on top of the jitter queue,
        // so a scheduling hiccup in the play loop never becomes silence.
        val track = AudioTrack(
            AudioManager.STREAM_MUSIC,
            req.sampleRate,
            channelConfig,
            AudioFormat.ENCODING_PCM_16BIT,
            (jitterBytes * 2).coerceAtLeast(minBuffer.coerceAtLeast(1) * 2),
            AudioTrack.MODE_STREAM
        )
        track.play()
        audioTrack = track

        // Pre-roll: fill the AudioTrack with a chunk of audio before playback
        // starts, and re-fill whenever the queue starves. Without this the track
        // begins empty and every Wi-Fi hiccup turns into an audible stutter.
        val preRollBytes = (jitterBytes / 2).coerceAtLeast(1)
        // Re-priming after a starvation costs silence, so refill with less than the
        // initial pre-roll instead of stalling for the whole buffer again.
        val rePrimeBytes = minOf(preRollBytes, req.sampleRate * 2 * outChannels / 10) // <= 100 ms
        // Only trim when we are far behind (8x the buffer); trimming early is what
        // makes the audio skip ahead.
        val maxQueuedBytes = jitterBytes * 8
        val queuedBytes = AtomicInteger(0)

        // Set the flag BEFORE spawning: both worker loops test `streaming` on
        // entry, so starting them first let them exit immediately and the stream
        // silently produced no audio.
        streaming = true

        // Receive: UDP datagrams -> queue
        spawn("rx") {
            while (streaming) {
                val frame = try {
                    client?.udpReceive() ?: break
                } catch (e: java.net.SocketException) {
                    break  // socket closed during shutdown; not an error
                }
                if (frame.isEmpty()) continue
                bufferQueue.offer(frame)
                queuedBytes.addAndGet(frame.size)
                // If playback fell far behind, drop the oldest audio rather than
                // drifting further from the PC.
                while (queuedBytes.get() > maxQueuedBytes) {
                    val stale = bufferQueue.poll() ?: break
                    queuedBytes.addAndGet(-stale.size)
                }
            }
        }
        // Play: routing + gain -> AudioTrack
        spawn("play") {
            var primed = false
            var needPrime = true
            val bytesPerFrame = 2 * outChannels
            var writtenFrames = 0L
            var lastTune = android.os.SystemClock.elapsedRealtime()
            var rate = 1.0
            while (streaming) {
                if (!primed) {
                    val want = if (needPrime) preRollBytes else rePrimeBytes
                    if (queuedBytes.get() < want) {
                        Thread.sleep(20)
                        continue
                    }
                    primed = true
                    needPrime = false
                }
                val frame = bufferQueue.poll(500, TimeUnit.MILLISECONDS)
                if (frame == null) {
                    // Nothing arrived for half a second: the buffer starved, so
                    // wait for a fresh pre-roll instead of emitting gaps.
                    primed = false
                    needPrime = true
                    continue
                }
                queuedBytes.addAndGet(-frame.size)
                val routed = routeFrames(frame, mode)
                val boosted = applyGain(routed, req.gainDb)
                track.write(boosted, 0, boosted.size)
                writtenFrames += boosted.size / bytesPerFrame

                // Clock-slip correction. The PC sends at its own 48 kHz crystal and
                // the phone plays back at its own, and the two drift apart by tens of
                // ppm. Left alone the buffer creeps up until the trim fires (a hard
                // skip) or drains until it starves (a stutter) - both repeat every few
                // seconds and sound like glitter. Nudge the playback rate by a hair so
                // the buffer level returns to the target; the correction stays well
                // under 1%, which is inaudible.
                val now = android.os.SystemClock.elapsedRealtime()
                if (now - lastTune >= 1000) {
                    lastTune = now
                    val head = track.playbackHeadPosition.toLong() and 0xFFFFFFFFL
                    val inTrack = (writtenFrames - head).coerceAtLeast(0L)
                    val level = inTrack + queuedBytes.get() / bytesPerFrame
                    val target = (preRollBytes / bytesPerFrame).toLong()
                    val err = (level - target).toDouble() / target
                    val next = (rate + err * 0.05).coerceIn(0.99, 1.01)
                    if (Math.abs(next - rate) > 0.0002) {
                        runCatching {
                            val params = track.getPlaybackParams()
                            params.setSpeed(next.toFloat())
                            track.setPlaybackParams(params)
                        }
                        rate = next
                        Log.d(TAG, "buffer ${level}f target ${target}f -> rate ${"%.5f".format(rate)}")
                    }
                }
            }
        }
        // Latency probe over the TCP control channel
        spawn("ping") {
            while (streaming) {
                Thread.sleep(2000)
                client?.pingLatency()
            }
        }
    }

    override fun onDestroy() {
        streaming = false
        ConnectionState.idle()
        NowPlayingState.transport = null
        NowPlayingState.sendCommand = null
        NowPlayingState.clear()
        BridgeState.clearVState()
        threads.forEach { it.interrupt() }
        threads.clear()
        bufferQueue.clear()
        audioTrack?.let {
            try { it.stop() } catch (_: IllegalStateException) {}
            it.release()
        }
        audioTrack = null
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
            }
        }
        t.name = "wpaudio-$name"
        t.isDaemon = true
        threads.add(t)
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
