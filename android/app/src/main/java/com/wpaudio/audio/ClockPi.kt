package com.wpaudio.audio

import kotlin.math.abs

/**
 * PI controller that holds the jitter-buffer level at target by nudging
 * AudioTrack's playback speed within ±0.5% (audit B5 fix: the old code
 * snapped between ±1% speed steps once a second — an audible wobble).
 *
 * error = (level - target) / target   (positive = too full = drain faster)
 * rate  = 1 + clamp(Kp·e + Ki·∫e dt, ±0.005)
 *
 * The correction is tiny and continuous: ±0.5% is inaudible on music and
 * enough to absorb Wi-Fi/clock drift (typically < 0.1%) indefinitely.
 * Updates are expected every ~250 ms from the playback thread.
 */
class ClockPi {

    private var integral = 0.0
    private var lastMs = -1L

    @Volatile
    var rate: Float = 1.0f
        private set

    fun update(levelFrames: Int, targetFrames: Int, nowMs: Long): Float {
        if (lastMs < 0) {
            lastMs = nowMs
            return rate
        }
        val dt = (nowMs - lastMs) / 1000.0
        lastMs = nowMs
        if (dt <= 0.0 || targetFrames <= 0) return rate

        val e = (levelFrames - targetFrames).toDouble() / targetFrames
        integral = (integral + e * dt).coerceIn(-2.0, 2.0)   // anti-windup
        val corr = (KP * e + KI * integral).coerceIn(-0.005, 0.005)
        val raw = 1.0 + corr
        rate = if (abs(raw - 1.0) < DEADBAND) 1.0f else raw.toFloat()
        return rate
    }

    /** Call when the track is rebuilt or the session restarts. */
    fun reset() {
        integral = 0.0
        lastMs = -1L
        rate = 1.0f
    }

    private companion object {
        private const val KP = 0.10
        private const val KI = 0.02
        private const val DEADBAND = 0.0003
    }
}