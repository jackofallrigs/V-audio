package com.wpaudio.dsp

import kotlin.math.pow

enum class ChannelMode(val label: String, val key: String) {
    STEREO("Stereo (L+R)", "stereo"),
    MONO_MIX("Mono Mixdown", "mono"),
    LEFT_ONLY("Left Channel Only", "left"),
    RIGHT_ONLY("Right Channel Only", "right"),
    SWAP("Swap L/R Channels", "swap")
}

/**
 * Apply channel routing to interleaved 16-bit stereo PCM.
 * Input: stereo frames (2 interleaved int16 per frame = 4 bytes/frame).
 * Output: mono frames for MONO_MIX/LEFT/RIGHT/SWAP (2 bytes/frame),
 *         stereo for STEREO (4 bytes/frame, unchanged).
 */
fun routeFrames(pcm: ByteArray, mode: ChannelMode): ByteArray {
    val frames = pcm.size / 4
    return when (mode) {
        ChannelMode.STEREO -> pcm.copyOf()
        ChannelMode.SWAP -> {
            val out = ByteArray(pcm.size)
            for (i in 0 until frames * 2 step 2) {
                // swap the two interleaved shorts (L<->R)
                val lLo = pcm[i]
                val lHi = pcm[i + 1]
                val rLo = pcm[i + 2]
                val rHi = pcm[i + 3]
                out[i] = rLo
                out[i + 1] = rHi
                out[i + 2] = lLo
                out[i + 3] = lHi
            }
            out
        }
        ChannelMode.MONO_MIX -> {
            val out = ByteArray(frames * 2)
            for (i in 0 until frames) {
                val base = i * 4
                val l = readShortLE(pcm, base)
                val r = readShortLE(pcm, base + 2)
                val mix = ((l.toLong() + r.toLong()) / 2).toInt().coerceIn(-32768, 32767).toShort()
                writeShortLE(out, i * 2, mix)
            }
            out
        }
        ChannelMode.LEFT_ONLY -> {
            val out = ByteArray(frames * 2)
            for (i in 0 until frames) {
                writeShortLE(out, i * 2, readShortLE(pcm, i * 4))
            }
            out
        }
        ChannelMode.RIGHT_ONLY -> {
            val out = ByteArray(frames * 2)
            for (i in 0 until frames) {
                writeShortLE(out, i * 2, readShortLE(pcm, i * 4 + 2))
            }
            out
        }
    }
}

/**
 * Software pre-amp / gain boost in dB (0dB to +12dB).
 * factor = 10^(dB/20). Clamp to int16 range.
 */
fun applyGain(pcm: ByteArray, db: Float): ByteArray {
    val factor = 10.0.pow(db / 20.0)
    val out = ByteArray(pcm.size)
    val count = pcm.size / 2
    for (i in 0 until count) {
        val s = readShortLE(pcm, i * 2).toInt()
        val boosted = (s * factor).toInt().coerceIn(-32768, 32767).toShort()
        writeShortLE(out, i * 2, boosted)
    }
    return out
}

private fun readShortLE(buf: ByteArray, offset: Int): Short {
    val lo = (buf[offset].toInt() and 0xff).toShort()
    val hi = (buf[offset + 1].toInt() and 0xff).toShort()
    val result = ((hi.toInt() shl 8) or (lo.toInt() and 0xff)) and 0xffff
    return result.toShort()
}

private fun writeShortLE(buf: ByteArray, offset: Int, value: Short) {
    buf[offset] = (value.toInt() and 0xff).toByte()
    buf[offset + 1] = ((value.toInt() shr 8) and 0xff).toByte()
}