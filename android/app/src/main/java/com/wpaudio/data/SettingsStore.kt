package com.wpaudio.data

import android.content.Context
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.floatPreferencesKey
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map

/** Shared name so the Activity and the streaming service read/write the same store. */
const val SETTINGS_STORE_NAME = "wpaudio_settings"

/** Single DataStore instance per application context (DataStore forbids duplicates). */
val Context.settingsDataStore: DataStore<Preferences> by preferencesDataStore(name = SETTINGS_STORE_NAME)

object SettingsKeys {
    val HOST_IP = stringPreferencesKey("host_ip")
    val HOST_PORT = intPreferencesKey("host_port")
    val JITTER_MS = intPreferencesKey("jitter_ms")
    val AUTO_RECONNECT = booleanPreferencesKey("auto_reconnect")
    val ROUTING = stringPreferencesKey("routing_mode")
    val SAMPLE_RATE = intPreferencesKey("sample_rate")
    val GAIN_DB = floatPreferencesKey("gain_db")
    /** One-time bump of the buffer for settings saved under the old 10-200 ms slider. */
    val JITTER_MIGRATED = booleanPreferencesKey("jitter_migrated_v2")
    /** One-time lowering of the old 320 ms default buffer (latency fix, see
     *  migrateJitterLatency below). */
    val JITTER_LATENCY_MIGRATED = booleanPreferencesKey("jitter_latency_migrated_v3")
    /** Playback source: "local" = the phone's hidden YouTube Music engine,
     *  "pc" = the wireless stream from the desktop V app. Default "local". */
    val SOURCE_MODE = stringPreferencesKey("source_mode")
    /** App-wide backdrop: "art" = dynamic album art (default), "custom" = chosen
     *  gallery image, "none" = flat dark. */
    val BACKGROUND_MODE = stringPreferencesKey("background_mode")
    /** Persisted content:// Uri of the custom background image. */
    val CUSTOM_BG_URI = stringPreferencesKey("custom_bg_uri")
    /** One-shot flag: the battery-optimization nudge has already been shown
     *  (granted or declined), so the app never asks twice. Not part of the
     *  Settings model — read/written directly like JITTER_MIGRATED. */
    val BATTERY_PROMPT_SHOWN = booleanPreferencesKey("battery_prompt_shown")
}

data class Settings(
    val hostIp: String = "",
    /** TCP control port on the PC (the handshake/latency channel), default 9100. */
    val hostPort: Int = 9100,
    /** Jitter-buffer / delay target in ms. 60 ms keeps lip-sync tight on a LAN;
     *  the adaptive buffer still rises under real jitter, and the settings
     *  slider (20-1000 ms) lets users trade delay for robustness. */
    val jitterMs: Int = 60,
    val autoReconnect: Boolean = true,
    val routing: String = "stereo",
    val sampleRate: Int = 48000,
    val gainDb: Float = 0f,
    /** "local" = play YouTube Music on this phone (hidden WebView engine);
     *  "pc" = stream audio from the desktop V app over Wi-Fi. */
    val sourceMode: String = "local",
    /** App-wide backdrop choice: "art" | "custom" | "none". */
    val backgroundMode: String = "art",
    /** content:// Uri string of the custom background image ("" = none picked). */
    val customBackgroundUri: String = ""
) {
    companion object {
        fun from(prefs: Preferences): Settings = Settings(
            hostIp = prefs[SettingsKeys.HOST_IP] ?: "",
            hostPort = prefs[SettingsKeys.HOST_PORT] ?: 9100,
            jitterMs = (prefs[SettingsKeys.JITTER_MS] ?: 60).coerceIn(20, 1000),
            autoReconnect = prefs[SettingsKeys.AUTO_RECONNECT] ?: true,
            routing = prefs[SettingsKeys.ROUTING] ?: "stereo",
            sampleRate = prefs[SettingsKeys.SAMPLE_RATE] ?: 48000,
            gainDb = prefs[SettingsKeys.GAIN_DB] ?: 0f,
            sourceMode = prefs[SettingsKeys.SOURCE_MODE] ?: "local",
            backgroundMode = prefs[SettingsKeys.BACKGROUND_MODE] ?: "art",
            customBackgroundUri = prefs[SettingsKeys.CUSTOM_BG_URI] ?: ""
        )
    }
}

suspend fun readSettings(ds: DataStore<Preferences>): Settings = Settings.from(ds.data.first())

/**
 * Settings saved under the old slider topped out at 200 ms, which was too small to
 * cover ordinary Wi-Fi jitter and audibly starved the output. Raise such a value
 * once; after that the user's own choice is respected.
 */
suspend fun migrateJitter(ds: DataStore<Preferences>) {
    val prefs = ds.data.first()
    if (prefs[SettingsKeys.JITTER_MIGRATED] == true) return
    val stored = prefs[SettingsKeys.JITTER_MS] ?: 320
    if (stored < 320) {
        ds.edit { p ->
            p[SettingsKeys.JITTER_MS] = 320
            p[SettingsKeys.JITTER_MIGRATED] = true
        }
    } else {
        ds.edit { p -> p[SettingsKeys.JITTER_MIGRATED] = true }
    }
}

/**
 * One-time latency fix: the old 320 ms default made lip-sync miss by roughly
 * 0.4 s on a clean LAN, and the ±0.5% PI trim needs ~a minute to drain a fat
 * buffer. Lower a stored value that is *still* the old default — anyone who
 * deliberately picked another value keeps it (the slider still goes to 1000).
 */
suspend fun migrateJitterLatency(ds: DataStore<Preferences>) {
    val prefs = ds.data.first()
    if (prefs[SettingsKeys.JITTER_LATENCY_MIGRATED] == true) return
    val stored = prefs[SettingsKeys.JITTER_MS] ?: 60
    if (stored == 320) {
        ds.edit { p ->
            p[SettingsKeys.JITTER_MS] = 60
            p[SettingsKeys.JITTER_LATENCY_MIGRATED] = true
        }
    } else {
        ds.edit { p -> p[SettingsKeys.JITTER_LATENCY_MIGRATED] = true }
    }
}

/** Whether the one-time battery-optimization nudge has already been shown. */
suspend fun isBatteryPromptShown(ds: DataStore<Preferences>): Boolean =
    ds.data.first()[SettingsKeys.BATTERY_PROMPT_SHOWN] == true

/** Record that the battery-optimization nudge has been shown (granted or
 *  declined) so the app never asks twice. */
suspend fun markBatteryPromptShown(ds: DataStore<Preferences>) {
    ds.edit { p -> p[SettingsKeys.BATTERY_PROMPT_SHOWN] = true }
}

suspend fun updateSettings(ds: DataStore<Preferences>, settings: Settings) {
    ds.edit { prefs ->
        prefs[SettingsKeys.HOST_IP] = settings.hostIp
        prefs[SettingsKeys.HOST_PORT] = settings.hostPort
        prefs[SettingsKeys.JITTER_MS] = settings.jitterMs
        prefs[SettingsKeys.AUTO_RECONNECT] = settings.autoReconnect
        prefs[SettingsKeys.ROUTING] = settings.routing
        prefs[SettingsKeys.SAMPLE_RATE] = settings.sampleRate
        prefs[SettingsKeys.GAIN_DB] = settings.gainDb
        prefs[SettingsKeys.SOURCE_MODE] = settings.sourceMode
        prefs[SettingsKeys.BACKGROUND_MODE] = settings.backgroundMode
        prefs[SettingsKeys.CUSTOM_BG_URI] = settings.customBackgroundUri
    }
}

fun settingsFlow(ds: DataStore<Preferences>): Flow<Settings> = ds.data.map { Settings.from(it) }
