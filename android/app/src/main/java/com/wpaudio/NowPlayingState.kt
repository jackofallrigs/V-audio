package com.wpaudio

import android.util.Base64
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject

/**
 * Now-playing state mirrored from the PC host. The host owns Windows' SMTC session
 * (Spotify / Music / Brave / VLC all publish there) and pushes "track" frames down
 * the TCP control channel; this is what the Now Playing card renders.
 */
data class Track(
    val present: Boolean = false,
    val title: String = "",
    val artist: String = "",
    val album: String = "",
    val app: String = "",
    val playing: Boolean = false,
    val positionMs: Long = 0,
    val durationMs: Long = 0,
    val artId: String = "",
    /** Decoded album art bytes (JPEG/PNG), or null when the source supplies none. */
    val artBytes: ByteArray? = null,
    /** Remote album-art URL (local YouTube Music engine); used when artBytes is null. */
    val artUrl: String = "",
    /** Shuffle / repeat state of the local engine (PC frames leave these off). */
    val shuffleOn: Boolean = false,
    /** "off" | "all" | "one" — local engine repeat mode. */
    val repeatMode: String = "off",
) {
    /** Art is only resent when the artwork changes, so remember it across tracks. */
    fun sameArtAs(other: Track) = other.artId.isNotBlank() && other.artId == artId
}

object NowPlayingState {

    private val _track = MutableStateFlow(Track())
    val track: StateFlow<Track> = _track.asStateFlow()

    /**
     * Set by AudioStreamService while a session is live: forwards
     * play/pause/next/prev to the PC. Null when disconnected, so the UI can
     * disable the transport buttons.
     */
    @Volatile var transport: ((String) -> Unit)? = null

    /**
     * Set by AudioStreamService while a session is live: forwards navigation
     * commands ("open" with an href, or "home") to the desktop V player via
     * StreamClient.sendCmd(). Null when disconnected, so the UI can no-op taps.
     */
    @Volatile var sendCommand: ((action: String, href: String?) -> Unit)? = null

    /** Apply one pushed "track" frame from the host. */
    fun update(frame: JSONObject) {
        val previous = _track.value
        if (!frame.optBoolean("present", false)) {
            _track.value = Track()
            return
        }
        val artId = frame.optString("art_id", "")
        // The host ships bytes only when the artwork changes; carry them forward.
        val b64 = frame.optString("art_b64", "")
        val bytes = when {
            b64.isNotEmpty() -> runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull()
            artId.isNotEmpty() && previous.artId == artId -> previous.artBytes
            else -> previous.artBytes.takeIf { artId.isNotEmpty() && artId == previous.artId }
        }
        val newTrack = Track(
            present = true,
            title = frame.optString("title", ""),
            artist = frame.optString("artist", ""),
            album = frame.optString("album", ""),
            app = frame.optString("app", ""),
            // SMTC: 4 = Playing, 3 = Paused, 5 = Stopped
            playing = frame.optInt("status", 0) == 4,
            positionMs = frame.optLong("position_ms", 0),
            durationMs = frame.optLong("duration_ms", 0),
            artId = artId,
            artBytes = bytes,
        )
        // "Listen Again": prepend when the title+artist actually changed.
        if (newTrack.title != previous.title || newTrack.artist != previous.artist) {
            BridgeState.noteTrack(newTrack.title, newTrack.artist, newTrack.artBytes)
        }
        _track.value = newTrack
    }

    fun clear() {
        _track.value = Track()
    }
}
