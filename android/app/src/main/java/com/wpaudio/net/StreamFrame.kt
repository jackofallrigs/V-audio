package com.wpaudio.net

/**
 * One received audio datagram, parsed per PROTOCOL.md §1.
 *
 * v2 header (16 bytes, big-endian):
 *   u8 magic (0x56) | u8 version (2) | u8 flags | u8 codec
 *   u32 seq | u64 capture timestamp in microseconds
 * v1 (legacy host) header: u32 seq only; payload already gain-baked.
 */
data class StreamFrame(
    val proto: Int,
    val seq: Int,
    val tsUs: Long,
    val codec: Int,
    val payload: ByteArray,
) {
    companion object {
        const val MAGIC = 0x56
        const val VERSION = 2
        const val HEADER_V2 = 16
        const val HEADER_V1 = 4

        /**
         * Parse one datagram. Returns null when the packet is too short to be
         * even a v1 header. Sequences are compared with plain Int subtraction
         * everywhere: two's-complement wrap is exactly u32 wrap arithmetic for
         * any distance below 2^31 frames (years of audio at 50 fps).
         */
        fun parse(packet: ByteArray, len: Int): StreamFrame? {
            if (len < HEADER_V1) return null
            if (len >= HEADER_V2 &&
                (packet[0].toInt() and 0xff) == MAGIC &&
                (packet[1].toInt() and 0xff) == VERSION
            ) {
                val codec = packet[3].toInt() and 0xff
                var seq = 0
                for (i in 4 until 8) seq = (seq shl 8) or (packet[i].toInt() and 0xff)
                var ts = 0L
                for (i in 8 until 16) ts = (ts shl 8) or (packet[i].toLong() and 0xff)
                return StreamFrame(VERSION, seq, ts, codec, packet.copyOfRange(HEADER_V2, len))
            }
            var seq = 0
            for (i in 0 until 4) seq = (seq shl 8) or (packet[i].toInt() and 0xff)
            return StreamFrame(1, seq, 0L, 0, packet.copyOfRange(HEADER_V1, len))
        }
    }
}