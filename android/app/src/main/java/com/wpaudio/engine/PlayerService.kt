package com.wpaudio.engine

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import com.wpaudio.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Foreground service that HOSTS the local YouTube Music engine so playback
 * survives screen-off and activity recreation. The WebView itself lives in
 * [YtmEngine] (application scope); this service only owns the foreground
 * notification, the partial wake lock while playing, and the play/pause
 * PendingIntent actions.
 *
 * Declared with foregroundServiceType="mediaPlayback" (API 29+); the type is
 * ignored on older levels where the plain foreground service suffices.
 */
class PlayerService : Service() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var wakeLock: PowerManager.WakeLock? = null
    private var wasPlaying = false
    private var lastNotifiedKey = ""

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createChannel()
        // The WebView must be created on the main thread; onCreate is main.
        YtmEngine.attach(this)
        startForeground(NOTIFICATION_ID, buildNotification("Starting YouTube Music…", false))
        scope.launch {
            YtmEngine.nowPlaying.collect { np -> updateFor(np) }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_TOGGLE -> scope.launch { YtmEngine.toggle() }
            ACTION_PLAY -> scope.launch { YtmEngine.play() }
            ACTION_PAUSE -> scope.launch { YtmEngine.pause() }
            ACTION_NEXT -> scope.launch { YtmEngine.next() }
            ACTION_PREV -> scope.launch { YtmEngine.previous() }
            ACTION_STOP -> {
                stopSelf()
                return START_NOT_STICKY
            }
        }
        return START_STICKY
    }

    /** Notification text + wake-lock management driven by the engine state. */
    private fun updateFor(np: EngineNowPlaying) {
        val title = np.title.ifBlank { "YouTube Music" }
        val label = if (np.present) {
            (if (np.playing) "Playing — " else "Paused — ") + title +
                if (np.artist.isNotBlank()) " · " + np.artist else ""
        } else {
            "YouTube Music engine"
        }
        if (np.key != lastNotifiedKey || np.playing != wasPlaying || !np.present) {
            lastNotifiedKey = np.key
            getSystemService(NotificationManager::class.java)
                .notify(NOTIFICATION_ID, buildNotification(label, np.playing))
        }
        if (np.playing && !wasPlaying) acquireWakeLock()
        if (!np.playing && wasPlaying) releaseWakeLock()
        wasPlaying = np.playing
    }

    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "wpaudio:engine")
            .apply { setReferenceCounted(false); acquire(6 * 60 * 60 * 1000L) }
    }

    private fun releaseWakeLock() {
        runCatching { if (wakeLock?.isHeld == true) wakeLock?.release() }
        wakeLock = null
    }

    override fun onDestroy() {
        scope.cancel()
        releaseWakeLock()
        // Keep the WebView alive across brief service restarts? No: when the
        // service is stopped deliberately (mode switch / stop action) the
        // engine is torn down so audio cannot linger.
        YtmEngine.shutdown()
        super.onDestroy()
    }

    // ---------------------------------------------------------------------
    // Notification
    // ---------------------------------------------------------------------

    private fun createChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "YouTube Music playback",
            NotificationManager.IMPORTANCE_LOW
        )
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun buildNotification(text: String, playing: Boolean): Notification {
        val open = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val toggleAction = if (playing) "Pause" else "Play"
        val toggleIntent = serviceIntent(if (playing) ACTION_PAUSE else ACTION_PLAY)
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("V audio")
            .setContentText(text)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setOngoing(true)
            .setContentIntent(open)
            .addAction(
                if (playing) android.R.drawable.ic_media_pause else android.R.drawable.ic_media_play,
                toggleAction,
                toggleIntent
            )
            .addAction(0, "Next", serviceIntent(ACTION_NEXT))
            .addAction(0, "Previous", serviceIntent(ACTION_PREV))
            .addAction(0, "Stop", serviceIntent(ACTION_STOP))
        return builder.build()
    }

    private fun serviceIntent(action: String): PendingIntent {
        val intent = Intent(this, PlayerService::class.java).setAction(action)
        return PendingIntent.getService(
            this, action.hashCode(), intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    companion object {
        private const val TAG = "wpaudio-engine"
        private const val CHANNEL_ID = "wpaudio_engine"
        private const val NOTIFICATION_ID = 2

        const val ACTION_TOGGLE = "com.wpaudio.engine.TOGGLE"
        const val ACTION_PLAY = "com.wpaudio.engine.PLAY"
        const val ACTION_PAUSE = "com.wpaudio.engine.PAUSE"
        const val ACTION_NEXT = "com.wpaudio.engine.NEXT"
        const val ACTION_PREV = "com.wpaudio.engine.PREV"
        const val ACTION_STOP = "com.wpaudio.engine.STOP"

        /** Start the engine service (idempotent). */
        fun start(context: Context) {
            val intent = Intent(context, PlayerService::class.java)
            androidx.core.content.ContextCompat.startForegroundService(context, intent)
        }

        /** Stop the engine service and tear the engine down. */
        fun stop(context: Context) {
            context.stopService(Intent(context, PlayerService::class.java))
        }
    }
}