package com.wpaudio

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings

/**
 * Battery-optimization exemption helpers for uninterrupted background streaming.
 *
 * V audio streams live audio from a PC over Wi-Fi. When the phone's screen
 * turns off, Android's Doze / battery optimizer can suspend network access and
 * cut the stream off mid-playback. Exempting the app from battery optimization
 * lets the foreground streaming service keep its connection alive.
 *
 * The exemption is granted through the system's own confirmation dialog, so it
 * is always user-initiated — which keeps the app compliant with Google Play's
 * policy for REQUEST_IGNORE_BATTERY_OPTIMIZATIONS (that policy requires a
 * clear justification: uninterrupted real-time audio streaming).
 */
object Battery {

    /** True when the app is *not* exempt, i.e. the optimizer may suspend it. */
    fun isOptimized(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        return !pm.isIgnoringBatteryOptimizations(context.packageName)
    }

    /**
     * Opens the system "Ignore battery optimizations?" confirmation dialog for
     * this app. Call from an Activity context (the Compose tree supplies one via
     * LocalContext) so the dialog attaches to the current task.
     */
    fun requestExemption(context: Context) {
        val intent = Intent(
            Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:${context.packageName}")
        )
        context.startActivity(intent)
    }
}