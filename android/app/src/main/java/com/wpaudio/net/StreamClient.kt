package com.wpaudio.net

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Socket
import java.net.NetworkInterface
import java.net.InetAddress
import android.util.Log
import org.json.JSONObject
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

class StreamClient(
    val hostIp: String,
    val hostPort: Int,
    val listenPort: Int,
    val sampleRate: Int
) {
    // Bound to the port we advertise in the handshake so the host can unicast
    // PCM straight back to us. The host unicasts to exactly the addr:port from
    // our hello, so any free ephemeral port works just as well as a fixed one -
    // use that fallback instead of failing when 9600 is somehow taken.
    private val udpSocket: DatagramSocket = bindUdp(listenPort)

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

    /** Optional sink for unsolicited "track" frames pushed by the host. */
    @Volatile var onTrack: ((JSONObject) -> Unit)? = null

    /** Sink for "vstate" frames: the desktop V player's full state push. */
    @Volatile var onVState: ((JSONObject) -> Unit)? = null

    /**
     * Sink for "cmd_ack" frames answering a sendCmd(): (action, ok). Kept off the
     * inbound queue so it can never collide with the ping thread's await("pong").
     */
    @Volatile var onCmdAck: ((String, Boolean) -> Unit)? = null

    fun handshake(): Boolean {
        val tcp = Socket()
        return try {
            tcp.connect(java.net.InetSocketAddress(hostIp, hostPort), 4000)
            // Read/keep-alive timeouts so a silent host can never wedge the service.
            tcp.soTimeout = 6000
            tcp.keepAlive = true
            tcpSocket = tcp
            val hello = JSONObject()
            hello.put("hello", JSONObject().apply {
                put("addr", localIp())
                put("port", boundPort)
                put("sample_rate", sampleRate)
                put("channels", 2)
                put("bit_depth", 16)
            })
            tcpSocket!!.outputStream.write((hello.toString() + "\n").toByteArray())
            tcpSocket!!.outputStream.flush()
            // The host answers with the ack and immediately pushes the current
            // track, so two JSON objects can arrive in one read: parse line by
            // line on a reader thread instead of reading a single blob.
            startReader(tcp)
            val ack = await("ack", 6000)
            connected = ack != null
            connected
        } catch (e: Exception) {
            android.util.Log.w(TAG, "handshake failed to $hostIp:$hostPort", e)
            runCatching { tcp.close() }
            tcpSocket = null
            false
        }
    }

    /** Reader loop: splits the newline-delimited JSON control stream. */
    private fun startReader(tcp: Socket) {
        Thread {
            try {
                val reader = tcp.inputStream.bufferedReader()
                while (true) {
                    val line = reader.readLine() ?: break
                    if (line.isBlank()) continue
                    val obj = try {
                        JSONObject(line)
                    } catch (_: Exception) {
                        Log.w(TAG, "unparsable control frame: ${line.take(80)}")
                        continue
                    }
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
                    inbound.offer(obj)
                }
            } catch (_: Exception) {
                // socket closed on shutdown
            }
        }.apply { name = "wpaudio-control-rx"; isDaemon = true }.start()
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

    fun udpReceive(): ByteArray {
        // The buffer MUST be larger than the largest datagram the host will send.
        // A too-small DatagramSocket buffer silently TRUNCATES the packet: the
        // receive succeeds, and half the audio just vanishes with no error.
        val buf = udpBuffer
        val packet = DatagramPacket(buf, buf.size)
        udpSocket.receive(packet)
        if (packet.length < 4) return ByteArray(0)
        // Detect truncation instead of playing a mangled half-frame.
        if (packet.length >= buf.size) {
            Log.w(TAG, "UDP datagram truncated: got ${packet.length}B in a ${buf.size}B buffer")
        }
        // strip the 4-byte sequence header, return PCM payload
        val payloadLen = (packet.length - 4).coerceAtLeast(0)
        return ByteArray(payloadLen).apply {
            System.arraycopy(packet.data, 4, this, 0, payloadLen)
        }
    }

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
            tcp.outputStream.write(msg.toString().toByteArray())
            tcp.outputStream.flush()
        }
        runCatching { tcp.close() }
        udpSocket.close()
        tcpSocket = null
        connected = false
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
         * default) = 3840 bytes + 4-byte sequence header. The buffer is sized
         * ~64 KB so a datagram that EXACTLY fills it still means nothing was lost,
         * and raising frame_ms on the PC (up to ~340 ms at 48 kHz) never truncates
         * audio on the phone. A datagram that does fill the buffer is truncated
         * for real and gets logged.
         */
        private const val MAX_RATE = 48000
        private const val MAX_BYTES_PER_MS = MAX_RATE / 1000 * 2 /*ch*/ * 2 /*bytes*/
        private const val MAX_FRAME_MS = 340
        private const val MAX_PACKET_BYTES = 4 + MAX_FRAME_MS * MAX_BYTES_PER_MS
    }
}