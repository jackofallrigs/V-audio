package com.wpaudio.audio

import com.wpaudio.net.StreamFrame
import java.util.TreeMap
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.PI

/**
 * Reorder + loss concealment + adaptive depth for the v2 stream
 * (PROTOCOL.md §4). Fixes audit items B1-B5:
 *
 *  - a holdback window reorders out-of-order datagrams instead of playing
 *    them late or trimming them (the old code silently dropped whole frames
 *    when the queue grew);
 *  - a sequence gap emits PLC — the last good frame repeated with a 5 ms
 *    raised-cosine fade-out, and the frame that fills the gap gets a matching
 *    fade-in — so one lost datagram is a barely-audible burp, not a click
 *    or a stall;
 *  - depth adapts between loMs and hiMs from an RFC-3550-style jitter
 *    estimate, rising fast and falling slowly so it never oscillates.
 *
 * All times are milliseconds from android.os.SystemClock.elapsedRealtime(),
 * passed in by the caller so the buffer itself stays clock-agnostic.
 */
class JitterBuffer(
    private val frameBytes: Int,
    private val sampleRate: Int,
    private val expectedFrameMs: Float,
    initialTargetMs: Int,
    minMs: Int = 40,
    maxMs: Int = 400,
) {
    private data class Entry(val frame: StreamFrame, val arrivalMs: Long)

    /** seq -> entry, ordered for in-order drain. */
    private val pending = TreeMap<Int, Entry>()

    /** Next sequence number the drain side expects to emit. */
    private var nextSeq = 0
    private var primed = false

    /** Last good payload, used as the PLC source. */
    private var lastGood: ByteArray? = null

    /** Set while a concealed (PLC) frame is the most recent output. */
    private var plcPending = false

    /** RFC 3550 jitter estimate (ms) + a slowly-decaying peak for headroom. */
    private var jitterMs = 0.0
    private var jitterPeakMs = 0.0
    private var lastArrivalMs = -1L

    var lostFrames = 0L
        private set
    var dupFrames = 0L
        private set
    var plcFrames = 0L
        private set

    /** Frames currently held (for buffer-level reporting and the PI loop). */
    val heldFrames: Int get() = pending.size

    /** Adapted target depth in frames; the PI loop aims at this. */
    @Volatile var targetFrames: Int = 0
        private set

    private val loMs = min(minMs, initialTargetMs)
    private val hiMs = max(maxMs, initialTargetMs)

    init {
        targetFrames = msToFrames(initialTargetMs)
    }

    // Depth is counted in frames (packets), and one frame lasts expectedFrameMs,
    // so X ms == X / expectedFrameMs frames. The old formula returned samples
    // (ms * sampleRate / 1000), inflating targetFrames ~882x: the PI loop then
    // saw a huge negative error and pinned playback at its -0.5% clamp (audio
    // played slow, buffer crept up forever) and pre-roll could never be met.
    private fun msToFrames(ms: Int): Int =
        max(1, (ms / expectedFrameMs).toInt())

    /**
     * Feed one datagram. [nowMs] is elapsedRealtime() at receive time.
     * Late duplicates are dropped; a gap is *concealed* at drain time (take())
     * once the holdback window proves the frame is not coming, and counted as
     * lost there — not here, because nextSeq is the drain pointer and lags the
     * arrival frontier by the buffer depth.
     */
    @Synchronized
    fun offer(frame: StreamFrame, nowMs: Long) {
        if (!primed) {
            primed = true
            nextSeq = frame.seq
        }
        val delta = frame.seq - nextSeq   // two's-complement wrap = u32 distance
        if (delta < 0) {
            dupFrames++                   // late or retransmitted; drop
            return
        }
        // No lostFrames += delta here: delta = frame.seq - nextSeq includes the
        // frames merely *buffered* ahead of the drain pointer, not lost ones.
        // Counting it added the whole buffer depth to lost_frames on every
        // arrival (~135 frames x 50 pps ~= 6.7k/s of phantom "loss"). Real loss
        // is counted in take() when PLC fires for a confirmed gap.
        // Jitter sample against the expected cadence (gaps included).
        if (lastArrivalMs >= 0) {
            val d = abs((nowMs - lastArrivalMs).toDouble() - expectedFrameMs)
            jitterMs += (d - jitterMs) / 16.0
            jitterPeakMs = max(jitterPeakMs, jitterMs)
        }
        lastArrivalMs = nowMs
        adaptDepth()
        pending[frame.seq] = Entry(frame, nowMs)
    }

    private fun adaptDepth() {
        // p95-ish proxy: running mean plus its decaying peak, doubled for
        // headroom, plus two frames of scheduler slack. Rise fast, fall slow.
        val want = (jitterPeakMs * 2.0 + expectedFrameMs * 2.0).toInt()
        val wantFrames = msToFrames(want.coerceIn(loMs, hiMs))
        targetFrames = if (wantFrames > targetFrames) {
            wantFrames                       // buffer up immediately
        } else if (pending.size <= targetFrames) {
            max(wantFrames, targetFrames - 1) // drain at most one frame per offer
        } else {
            targetFrames
        }
        jitterPeakMs *= 0.999                // very slow decay of the peak
    }

    /**
     * Pop the next frame in order.
     *
     *  - holds a frame for [holdbackMs] so a slightly-early neighbour can
     *    overtake it (reorder window, PROTOCOL.md §4: ~2 frames);
     *  - when the holdback expires with a gap still open, emits PLC;
     *  - returns null when nothing is ready yet (caller should sleep briefly).
     */
    @Synchronized
    fun take(nowMs: Long, holdbackMs: Float = expectedFrameMs * 2): ByteArray? {
        if (!primed) return null
        val entry = pending[nextSeq]
        if (entry == null) {
            // Gap open: wait out the holdback, then conceal.
            if (pending.isEmpty()) return null
            val earliest = pending.values.first()
            if (nowMs - earliest.arrivalMs < holdbackMs) return null
            val src = lastGood ?: return null
            plcFrames++
            lostFrames++                  // a concealed frame was a lost frame
            nextSeq++
            plcPending = true
            return fadeEdges(src.copyOf(), fadeIn = false)
        }
        if (nowMs - entry.arrivalMs < holdbackMs) return null

        val payload = entry.frame.payload
        pending.remove(nextSeq)
        nextSeq++
        lastGood = payload
        // A frame that fills a gap gets the PLC fade-in so the transition
        // out of a concealed burp is click-free.
        val wasPlc = plcPending
        plcPending = false
        return if (wasPlc) fadeEdges(payload.copyOf(), fadeIn = true) else payload
    }

    /** Raised-cosine fade on the tail (PLC out) or head (PLC in) of a frame. */
    private fun fadeEdges(buf: ByteArray, fadeIn: Boolean): ByteArray {
        // int16 => 2 bytes per sample; frameBytes is the interleaved frame
        // stride (channels * 2), so this is correct for mono or stereo.
        val channels = max(1, frameBytes / 2)
        val fadeSamples = (sampleRate * 5 / 1000).coerceAtMost(buf.size / frameBytes)
        if (fadeSamples <= 0) return buf
        val start = if (fadeIn) 0 else buf.size - fadeSamples * frameBytes
        for (ch in 0 until channels) {
            for (i in 0 until fadeSamples) {
                val idx = start + i * frameBytes + ch * 2
                if (idx + 1 >= buf.size) break
                val t = i.toDouble() / fadeSamples
                val w = if (fadeIn) 0.5 * (1.0 - cos(PI * t)) else 0.5 * (1.0 + cos(PI * t))
                val lo = buf[idx].toInt() and 0xff
                val hi = buf[idx + 1].toInt() and 0xff
                val sample = (((hi shl 8) or lo).toShort()).toInt()
                val faded = (sample * w).toInt().coerceIn(-32768, 32767).toShort()
                buf[idx] = (faded.toInt() and 0xff).toByte()
                buf[idx + 1] = ((faded.toInt() shr 8) and 0xff).toByte()
            }
        }
        return buf
    }
}