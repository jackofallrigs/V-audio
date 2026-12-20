package com.wpaudio.audio

import com.wpaudio.dsp.ChannelMode
import kotlin.math.min
import kotlin.math.pow

/**
 * The single DSP stage of the v2 playback path (audit A1-A7 fix).
 *
 * The old chain applied routing and gain as two separate allocating passes
 * with hard clipping and no ramping — every volume change or routing toggle
 * produced a click, and two stacked gain stages could clip silently. Here:
 *
 *  - routing and gain happen in ONE pass over the source, writing into a
 *    reusable output buffer (no per-frame allocations at 50 fps);
 *  - the host volume scalar (0.0-1.0) is ramped with a 15 ms linear ramp,
 *    so remote volume moves are click-free by construction;
 *  - the user's phone-side gain (dB) folds into the same scalar — one gain
 *    stage, clamped once at the end;
 *  - output is clamped to int16 only at the final write.
 */
class DspPass {

    private var out = ByteArray(0)

    // --- ramped gain state -------------------------------------------------
    // The requested target is the ONLY state shared across threads: the
    // control thread writes it, the play thread reads it. Everything else
    // below is touched exclusively by the playback thread, so there is no
    // lock and no race.
    @Volatile
    private var pendingTarget = 1.0

    private val rampSamples = 720          // 15 ms at 48 kHz (13.8 ms at 44.1 kHz)
    private var currentScalar = 1.0        // scalar at the end of the last block
    private var rampFrom = 1.0             // scalar when the current ramp began
    private var rampTarget = 1.0           // target of the current ramp
    private var rampElapsed = rampSamples  // ramp samples consumed (== rampSamples => idle)

    /**
     * Ask for a new host volume scalar. The change is reached over 15 ms of
     * audio; calling this mid-ramp just retargets the ramp from wherever the
     * scalar currently is (no click, no restart discontinuity).
     */
    fun setTargetScalar(scalar: Float) {
        pendingTarget = scalar.coerceIn(0f, 1f).toDouble()
    }

    /** Output channel count for a routing mode (drives AudioTrack setup). */
    fun outputChannels(mode: ChannelMode): Int =
        if (mode == ChannelMode.STEREO || mode == ChannelMode.SWAP) 2 else 1

    /**
     * Process [len] bytes of interleaved stereo int16 from the host.
     * Returns the internal output buffer (valid until the next call; the
     * caller must hand it to AudioTrack.write() before then).
     */
    fun process(src: ByteArray, len: Int, mode: ChannelMode, dbGain: Float): ByteArray {
        val inFrames = len / 4
        val outChannels = outputChannels(mode)
        val outLen = inFrames * outChannels * 2
        if (out.size < outLen) out = ByteArray(outLen)

        val dbFactor = 10.0.pow(dbGain.toDouble() / 20.0)

        // Retarget the ramp if the control thread asked for a new scalar.
        val requested = pendingTarget
        if (requested != rampTarget) {
            rampTarget = requested
            rampFrom = currentScalar
            rampElapsed = 0
        }
        // Advance the ramp for this block. The scalar is a straight line from
        // rampFrom to rampTarget over exactly rampSamples samples, so it lands
        // ON the target (no geometric undershoot) whatever the block size.
        val rampActive = rampElapsed < rampSamples
        val rampN = if (rampActive) min(rampSamples - rampElapsed, inFrames) else 0
        val rampBase = rampElapsed
        val s1 = if (rampActive)
            rampFrom + (rampTarget - rampFrom) * (rampBase + rampN).toDouble() / rampSamples
        else rampTarget
        rampElapsed += rampN
        currentScalar = s1

        var o = 0
        for (i in 0 until inFrames) {
            val b = i * 4
            val l = readShortLE(src, b)
            val r = readShortLE(src, b + 2)
            // Per-sample ramped scalar, folded with the fixed dB gain. The
            // sample index is clamped at rampN so a ramp that finishes
            // mid-block holds at its endpoint instead of extrapolating.
            val scalar = if (rampActive)
                rampFrom + (rampTarget - rampFrom) * (rampBase + min(i, rampN)).toDouble() / rampSamples
            else s1
            val g = scalar * dbFactor

            when (mode) {
                ChannelMode.STEREO -> {
                    writeShortLE(out, o, clamp16(l * g)); o += 2
                    writeShortLE(out, o, clamp16(r * g)); o += 2
                }
                ChannelMode.SWAP -> {
                    writeShortLE(out, o, clamp16(r * g)); o += 2
                    writeShortLE(out, o, clamp16(l * g)); o += 2
                }
                ChannelMode.MONO_MIX -> {
                    writeShortLE(out, o, clamp16((l + r) * 0.5 * g)); o += 2
                }
                ChannelMode.LEFT_ONLY -> {
                    writeShortLE(out, o, clamp16(l * g)); o += 2
                }
                ChannelMode.RIGHT_ONLY -> {
                    writeShortLE(out, o, clamp16(r * g)); o += 2
                }
            }
        }
        return out
    }

    private fun clamp16(v: Double): Short =
        v.toInt().coerceIn(-32768, 32767).toShort()

    private fun readShortLE(buf: ByteArray, offset: Int): Double {
        val lo = buf[offset].toInt() and 0xff
        val hi = buf[offset + 1].toInt() and 0xff
        return (((hi shl 8) or lo).toShort()).toDouble()
    }

    private fun writeShortLE(buf: ByteArray, offset: Int, value: Short) {
        buf[offset] = (value.toInt() and 0xff).toByte()
        buf[offset + 1] = ((value.toInt() shr 8) and 0xff).toByte()
    }
}