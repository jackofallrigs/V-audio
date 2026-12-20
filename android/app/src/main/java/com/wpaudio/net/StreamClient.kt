package com.wpaudio.net

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.NetworkInterface
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Control + audio transport for the V-audio stream (PROTOCOL.md).
 *
 * Speaks v2 when the host does (v2_hello/v2_ack capability negotiation,
 * 16-byte packet headers with seq + capture timestamps, 1 Hz heartbeats,
 * a volume channel) and falls back to the legacy v1 handshake against old
 * hosts, so one APK works with every pc_host build.
 */
class StreamClient(
    val hostIp: String,
    val hostPort: Int,
    val listenPort: Int,
    val sampleRate: Int,
    /** Session id from a previous connection, for resume across reconnects. */
    val resumeSessionId: String? = null,
) {
    // Bound to the port we advertise in the handshake so the host can unicast
    // PCM straight back to us. The host unicasts to exactly the addr:port from
    // our hello, so any free ephemeral port works just as well as a fixed one -
    // use that fallback instead of failing when 9600 is somehow taken.
    private val udpSocket: DatagramSocket = bindUdp(listenPort).apply {
        // Bounded blocking receive: the rx worker can then notice shutdown and
        // idle periods instead of wedging inside receive() forever.
        soTimeout = 3000
    }

    /** Actual bound UDP port; may differ from listenPort if we fell back. */
    val boundPort: Int get() = udpSocket.localPort

    private fun bindUdp(port: Int): DatagramSocket {
        var lastError: Exception? = null
        // A generous receive buffer stops the kernel dropping datagrams during a
        // Wi-Fi burst before our reader thread can drain them.
        val rcvBuf = 512 * 1024
        repeat(4) { attempt ->
            try {
                return DatagramSocket(port).apply {
                    reuseAddress = true
                    broadcast = true
                    runCatching { receiveBufferSize = rcvBuf }
                }
            } catch (e: java.net.BindException) {
                lastError = e
                Thread.sleep(250L * (attempt + 1))
            }
        }
        // Never fall back to an ephemeral port silently: the host unicasts PCM to
        // exactly the addr:port we advertise in the hello, and a random high port
        // is frequently blocked by phone-side firewalling. Retry the fixed port
        // once more after a longer pause (the previous session may still be
        // releasing it), and only then give up with a clear error.
        Thread.sleep(1500)
        try {
            return DatagramSocket(port).apply {
                reuseAddress = true
                broadcast = true
                runCatching { receiveBufferSize = rcvBuf }
            }
        } catch (e: Exception) {
            Log.e(TAG, "could not bind UDP port $port", lastError)
            throw IllegalStateException("Audio port $port is busy - close the other V audio session", e)
        }
    }

    private var tcpSocket: Socket? = null
    private var latencyMs: Double? = null
    private var connected = false
    /** Serialises control-channel writes: the ping thread and transport taps
     *  share one socket, and interleaved bytes would corrupt JSON frames. */
    private val sendLock = Any()

    /** Incoming control frames (ack/pong/track/...) land here for the reader loop. */
    private val inbound = LinkedBlockingQueue<JSONObject>()

    // ---- v2 negotiation results (valid after handshake() returns true) ----

    /** 2 = negotiated with a v2 host, 1 = legacy fallback. */
    @Volatile var proto: Int = 1
        private set
    @Volatile var negotiatedSampleRate: Int = sampleRate
        private set
    @Volatile var negotiatedFrameMs: Int = 20
        private set
    @Volatile var bufferTargetMs: Int = 120
        private set
    @Volatile var sessionId: String = ""
        private set
    /** Host-side volume scalar at connect time (0.0-1.0). */
    @Volatile var hostVolumeScalar: Float = 1.0f
        private set

    // ---- liveness (PROTOCOL.md §3: 2.5 heartbeat intervals ≈ 5 s) ----
    @Volatile private var lastHbMs = 0L
    @Volatile private var lastPongMs = 0L

    /**
     * True once the host has sent at least one heartbeat. Genuinely old hosts
     * never do, and the service must not declare them dead on that basis.
     */
    @Volatile var hbSeen: Boolean = false
        private set

    /** True while the host heartbeat (or a pong) arrived within the timeout. */
    fun hostAlive(timeoutMs: Long = 5000): Boolean {
        val now = SystemClock.elapsedRealtime()
        val ref = maxOf(lastHbMs, lastPongMs)
        return ref > 0 && now - ref < timeoutMs
    }

    /** Optional sink for unsolicited "track" frames pushed by the host. */
    @Volatile var onTrack: ((JSONObject) -> Unit)? = null

    /** Sink for "vstate" frames: the desktop V player's full state push. */
    @Volatile var onVState: ((JSONObject) -> Unit)? = null

    /**
     * Sink for "cmd_ack" frames answering a sendCmd(): (action, ok). Kept off the
     * inbound queue so it can never collide with the ping thread's await("pong").
     */
    @Volatile var onCmdAck: ((String, Boolean) -> Unit)? = null

    /** Sink for host "volume" frames: the single gain authority (0.0-1.0). */
    @Volatile var onVolume: ((Float) -> Unit)? = null

    /** Sink for host "hb" heartbeats (1 Hz): liveness + stream stats. */
    @Volatile var onHostHb: ((JSONObject) -> Unit)? = null

    /** Sink for "stream_event" frames: (event, negotiated) after a host change. */
    @Volatile var onStreamEvent: ((String, JSONObject) -> Unit)? = null

    /**
     * Handshake: try v2 negotiation first, fall back to the legacy v1 hello
     * when the host is an older build that does not answer v2_hello.
     */
    fun handshake(): Boolean {
        val tcp = Socket()
        return try {
            tcp.connect(java.net.InetSocketAddress(hostIp, hostPort), 4000)
            // Read/keep-alive timeouts so a silent host can never wedge the service.
            tcp.soTimeout = 6000
            tcp.keepAlive = true
            tcpSocket = tcp
            startReader(tcp)
            if (tryV2Handshake()) return true
            legacyV1Handshake()
        } catch (e: Exception) {
            Log.w(TAG, "handshake failed to $hostIp:$hostPort", e)
            runCatching { tcp.close() }
            tcpSocket = null
            false
        }
    }

    /** v2 capability negotiation (PROTOCOL.md §2). True when v2_ack arrived. */
    private fun tryV2Handshake(): Boolean {
        val hello = JSONObject()
        hello.put("v2_hello", JSONObject().apply {
            put("addr", localIp())
            put("listen_port", boundPort)
            put("caps", JSONObject().apply {
                // The phone can play either rate; list the preferred one first.
                put("rates", org.json.JSONArray().apply {
                    put(sampleRate)
                    put(if (sampleRate == 48000) 44100 else 48000)
                })
                put("channels", 2)
                put("bit_depth", 16)
            })
            if (!resumeSessionId.isNullOrEmpty()) {
                put("resume", JSONObject().put("session_id", resumeSessionId))
            }
        })
        send(hello)
        val ack = await("v2_ack", 4000)?.optJSONObject("v2_ack") ?: return false
        connected = true
        proto = 2
        sessionId = ack.optString("session_id", "")
        hostVolumeScalar = ack.optDouble("volume_scalar", 1.0).toFloat().coerceIn(0f, 1f)
        ack.optJSONObject("negotiated")?.let { n ->
            negotiatedSampleRate = n.optInt("sample_rate", sampleRate)
            negotiatedFrameMs = n.optInt("frame_ms", 20).coerceIn(5, 340)
            bufferTargetMs = n.optInt("buffer_target_ms", 120).coerceIn(40, 400)
        }
        lastHbMs = SystemClock.elapsedRealtime()
        Log.i(TAG, "v2 connected: session=${sessionId.take(8)} rate=$negotiatedSampleRate " +
                "frame=${negotiatedFrameMs}ms resume_ok=${ack.optBoolean("resume_ok")}")
        return true
    }

    /** Legacy v1 handshake for old hosts (kept for mixed-version Wi-Fi). */
    private fun legacyV1Handshake(): Boolean {
        val hello = JSONObject()
        hello.put("hello", JSONObject().apply {
            put("addr", localIp())
            put("port", boundPort)
            put("sample_rate", sampleRate)
            put("channels", 2)
            put("bit_depth", 16)
        })
        send(hello)
        // The host answers with the ack and immediately pushes the current
        // track, so two JSON objects can arrive in one read: parse line by
        // line on a reader thread instead of reading a single blob.
        val ack = await("ack", 6000)
        connected = ack != null
        if (connected) {
            proto = 1
            lastHbMs = SystemClock.elapsedRealtime()
            negotiatedSampleRate = sampleRate
        }
        return connected
    }

    /** Reader loop: splits the newline-delimited JSON control stream. */
    private fun startReader(tcp: Socket) {
        Thread {
            try {
                val reader = tcp.inputStream.bufferedReader()
                while (true) {
                    val line: String?
                    try {
                        line = reader.readLine()
                    } catch (_: SocketTimeoutException) {
                        continue   // brief silence; the 1 Hz heartbeat keeps us alive
                    }
                    if (line == null) break
                    if (line.isBlank()) continue
                    val obj = try {
                        JSONObject(line)
                    } catch (_: Exception) {
                        Log.w(TAG, "unparsable control frame: ${line.take(80)}")
                        continue
                    }
                    // Push frames with dedicated sinks NEVER enter the inbound
                    // queue: await() would otherwise swallow them while waiting
                    // for a different key (audit C-fix).
                    val track = obj.optJSONObject("track")
                    if (track != null) {
                        onTrack?.invoke(track)
                        continue
                    }
                    val vstate = obj.optJSONObject("vstate")
                    if (vstate != null) {
                        onVState?.invoke(vstate)
                        continue
                    }
                    val cmdAck = obj.optJSONObject("cmd_ack")
                    if (cmdAck != null) {
                        // Match the ack back to the command by ts; the host echoes it.
                        val ts = cmdAck.optLong("ts", 0)
                        val ok = cmdAck.optBoolean("ok", false)
                        val action = synchronized(pendingCmds) {
                            val entry = pendingCmds.remove(ts)
                            entry
                        }
                        onCmdAck?.invoke(action ?: "unknown", ok)
                        continue
                    }
                    val volume = obj.optJSONObject("volume")
                    if (volume != null) {
                        val scalar = volume.optDouble("scalar", 1.0).toFloat().coerceIn(0f, 1f)
                        hostVolumeScalar = scalar
                        onVolume?.invoke(scalar)
                        continue
                    }
                    val hb = obj.optJSONObject("hb")
                    if (hb != null) {
                        lastHbMs = SystemClock.elapsedRealtime()
                        hbSeen = true
                        onHostHb?.invoke(hb)
                        continue
                    }
                    val streamEvent = obj.optJSONObject("stream_event")
                    if (streamEvent != null) {
                        val event = streamEvent.optString("event", "capture_restarted")
                        onStreamEvent?.invoke(event, streamEvent.optJSONObject("negotiated") ?: JSONObject())
                        continue
                    }
                    val syncReply = obj.optJSONObject("time_sync_reply")
                    if (syncReply != null) {
                        onTimeSyncReply(syncReply)
                        continue
                    }
                    val volumeAck = obj.optJSONObject("volume_ack")
                    if (volumeAck != null) {
                        continue   // echo of our own volume_local; nothing to do
                    }
                    inbound.offer(obj)
                }
            } catch (_: Exception) {
                // socket closed on shutdown
            }
        }.apply { name = "wpaudio-control-rx"; isDaemon = true }.start()
    }

    // ---- time sync (PROTOCOL.md §3): one-way offset estimate for diagnostics ----
    private val syncSeq = java.util.concurrent.atomic.AtomicInteger(0)
    @Volatile var timeSyncOffsetUs: Long = 0
        private set

    private fun onTimeSyncReply(reply: JSONObject) {
        // t0 = phone send time (phone clock), t1 = host receive time (host clock).
        // We keep the raw RTT; a full two-way offset needs a shared clock domain,
        // which the PI buffer-level loop does not require.
        val t0 = reply.optLong("t0", 0)
        val t1 = reply.optLong("t1", 0)
        if (t0 > 0 && t1 > 0) {
            val rttUs = t1 - t0
            if (rttUs in 0..60_000_000) timeSyncOffsetUs = rttUs / 2
        }
    }

    /** Ask the host for its clock; reply lands in timeSyncOffsetUs. */
    fun timeSync() {
        send(JSONObject().put("time_sync", JSONObject().apply {
            put("seq", syncSeq.incrementAndGet())
            put("t0", System.currentTimeMillis() * 1000)
        }))
    }

    /** Phone heartbeat: buffer level, losses and drift, once a second. */
    fun sendPhb(body: JSONObject) {
        send(JSONObject().put("phb", body))
    }

    /** Tell the host about the phone-side volume scalar (parity with host UI). */
    fun sendVolumeLocal(scalar: Float) {
        send(JSONObject().put("volume_local", JSONObject().put("scalar", scalar.coerceIn(0f, 1f))))
    }

    /** Pull the next frame carrying [key], discarding stale ones. */
    private fun await(key: String, timeoutMs: Long): JSONObject? {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            val left = deadline - System.currentTimeMillis()
            if (left <= 0) return null
            val obj = inbound.poll(left, TimeUnit.MILLISECONDS) ?: return null
            if (obj.has(key)) return obj
        }
    }

    /** Reused across receives: sized to the largest datagram the host can emit. */
    private val udpBuffer = ByteArray(MAX_PACKET_BYTES)

    /**
     * Receive one audio datagram and parse its header (v2 or v1).
     * Blocks until a datagram arrives; returns null only for runt packets.
     */
    fun udpReceiveFrame(): StreamFrame? {
        // The buffer MUST be larger than the largest datagram the host will send.
        // A too-small DatagramSocket buffer silently TRUNCATES the packet: the
        // receive succeeds, and half the audio just vanishes with no error.
        val buf = udpBuffer
        val packet = DatagramPacket(buf, buf.size)
        udpSocket.receive(packet)
        if (packet.length < StreamFrame.HEADER_V1) return null
        // Detect truncation instead of playing a mangled half-frame.
        if (packet.length >= buf.size) {
            Log.w(TAG, "UDP datagram truncated: got ${packet.length}B in a ${buf.size}B buffer")
        }
        return StreamFrame.parse(buf, packet.length)
    }

    /** Legacy helper: v1 payload only. Prefer udpReceiveFrame(). */
    fun udpReceive(): ByteArray = udpReceiveFrame()?.payload ?: ByteArray(0)

    fun send(json: JSONObject) {
        val tcp = tcpSocket ?: run {
            Log.w(TAG, "send dropped: no control socket")
            return
        }
        // The ping thread and transport taps share this socket; serialise writes
        // so a ping frame can never interleave bytes into a transport command.
        synchronized(sendLock) {
            runCatching {
                tcp.outputStream.write((json.toString() + "\n").toByteArray())
                tcp.outputStream.flush()
            }.onFailure { Log.w(TAG, "control send failed", it) }
        }
    }

    /** Ask the PC to play/pause/skip in whatever app is producing the audio. */
    fun transport(action: String) {
        Log.d(TAG, "transport -> $action")
        send(JSONObject().put("transport", JSONObject().put("action", action)))
    }

    /** ts -> action map so cmd_ack frames can be matched back to their command. */
    private val pendingCmds = java.util.HashMap<Long, String>()

    /**
     * Send a navigation command to the desktop V player on the same control
     * socket: {"cmd": {"ts": ..., "action": "open"|"home", "href": ...}}.
     * The host answers with {"cmd_ack": {"ts": ..., "ok": ...}}, surfaced via
     * onCmdAck(action, ok).
     */
    fun sendCmd(action: String, href: String? = null) {
        val ts = System.currentTimeMillis()
        val cmd = JSONObject().put("ts", ts).put("action", action)
        if (href != null) cmd.put("href", href)
        synchronized(pendingCmds) { pendingCmds[ts] = action }
        Log.d(TAG, "cmd -> $action ${href ?: ""}")
        send(JSONObject().put("cmd", cmd))
    }

    fun pingLatency(): Double? {
        val tcp = tcpSocket ?: return null
        val sentUs = System.nanoTime() / 1000
        send(JSONObject().put("ping", JSONObject().apply { put("sent_us", sentUs) }))
        val pong = await("pong", 3000)?.optJSONObject("pong")
        if (pong != null) {
            lastPongMs = SystemClock.elapsedRealtime()
            // RTT is measured locally: the host echoes our own timestamp back.
            // Guard against clock-domain mismatch; only accept sane values.
            val rttMs = (System.nanoTime() / 1000 - sentUs) / 1000.0
            if (rttMs in 0.0..60_000.0) latencyMs = rttMs
        }
        return latencyMs
    }

    fun disconnect() {
        val tcp = tcpSocket ?: return
        runCatching {
            val msg = JSONObject()
            msg.put("disconnect", JSONObject())
            tcp.outputStream.write((msg.toString() + "\n").toByteArray())
            tcp.outputStream.flush()
        }
        runCatching { tcp.close() }
        runCatching { udpSocket.close() }
        tcpSocket = null
        connected = false
        proto = 1
    }

    fun isConnected() = connected
    fun getLatency() = latencyMs

    /** Pick the first non-loopback IPv4 address from the active network interfaces. */
    private fun localIp(): String {
        val interfaces = NetworkInterface.getNetworkInterfaces()
        while (interfaces.hasMoreElements()) {
            val ni = interfaces.nextElement()
            if (!ni.isUp || ni.isLoopback) continue
            for (addr in ni.inetAddresses) {
                if (!addr.isLoopbackAddress && addr is java.net.Inet4Address) {
                    return addr.hostAddress ?: ""
                }
            }
        }
        return ""
    }

    companion object {
        private const val TAG = "wpaudio"

        /**
         * Receive buffer headroom: 48 kHz stereo 16-bit at 20 ms frames (the host
         * default) = 3840 bytes + header. The buffer is sized ~64 KB so a
         * datagram that EXACTLY fills it still means nothing was lost, and
         * raising frame_ms on the PC (up to ~340 ms at 48 kHz) never truncates
         * audio on the phone. A datagram that does fill the buffer is truncated
         * for real and gets logged.
         */
        private const val MAX_RATE = 48000
        private const val MAX_BYTES_PER_MS = MAX_RATE / 1000 * 2 /*ch*/ * 2 /*bytes*/
        private const val MAX_FRAME_MS = 340
        private const val MAX_PACKET_BYTES = 16 + MAX_FRAME_MS * MAX_BYTES_PER_MS
    }
}