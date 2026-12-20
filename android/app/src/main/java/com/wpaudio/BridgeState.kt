package com.wpaudio

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONArray
import org.json.JSONObject

/**
 * One card/item from the desktop V player's state push: playlists, shelves,
 * queue entries and page rows all share this shape. For queue/row entries the
 * artist lives in `sub`. `art` may be an empty string (no artwork).
 */
data class VCard(
    val kind: String = "",
    val title: String = "",
    val sub: String = "",
    val meta: String = "",
    val art: String = "",
    val href: String = "",
)

/**
 * A slice of the desktop V player's state, pushed by the PC host as "vstate"
 * frames whenever it changes. `present` is false until the first frame lands,
 * which is what the UI uses to show its "start the PC app" placeholder.
 */
data class VState(
    val present: Boolean = false,
    val ts: Long = 0,
    val view: String = "",
    val playlists: List<VCard> = emptyList(),
    val shelves: List<VCard> = emptyList(),
    val queue: List<VCard> = emptyList(),
    val rows: List<VCard> = emptyList(),
    /** Shuffle / repeat mirrored from the PC's player bar. */
    val shuffleOn: Boolean = false,
    val repeatMode: String = "off",
)

/** One "Listen Again" history entry: a track that played on the PC. */
data class HistoryItem(
    val title: String,
    val artist: String,
    /** Art snapshot of the now-playing cache at the time the track was current. */
    val artBytes: ByteArray? = null,
) {
    override fun equals(other: Any?): Boolean =
        other is HistoryItem && other.title == title && other.artist == artist
    override fun hashCode(): Int = 31 * title.hashCode() + artist.hashCode()
}

/**
 * Bridge between the PC host's "vstate" feed and the UI, in the same style as
 * NowPlayingState: a process-wide object holding StateFlows, written only by
 * AudioStreamService (via StreamClient callbacks) and read only by Compose.
 *
 * Also owns the local "Listen Again" history: every time the now-playing
 * track's title+artist changes it is prepended to the list (consecutive
 * duplicates dropped, capped at 50).
 */
object BridgeState {

    private const val HISTORY_CAP = 50

    private val _vstate = MutableStateFlow(VState())
    val vstate: StateFlow<VState> = _vstate.asStateFlow()

    private val _history = MutableStateFlow<List<HistoryItem>>(emptyList())
    val history: StateFlow<List<HistoryItem>> = _history.asStateFlow()

    /** Last vstate timestamp, exposed so the UI can show staleness if it wants. */
    val lastUpdate: Long get() = _vstate.value.ts

    /** Apply one pushed "vstate" frame from the host. */
    fun update(frame: JSONObject) {
        _vstate.value = VState(
            present = true,
            ts = frame.optLong("ts", 0),
            view = frame.optString("view", ""),
            playlists = cardList(frame.optJSONArray("playlists")),
            shelves = cardList(frame.optJSONArray("shelves")),
            queue = cardList(frame.optJSONArray("queue")),
            rows = cardList(frame.optJSONArray("rows")),
            shuffleOn = frame.optBoolean("shuffleOn", false),
            repeatMode = frame.optString("repeat", "off"),
        )
    }

    /**
     * Record a track change in the Listen Again history. Called from
     * NowPlayingState.update() whenever title+artist differ from the previous
     * track. The art snapshot is whatever the now-playing cache holds for the
     * track (matched by title — it is the current track by definition).
     */
    fun noteTrack(title: String, artist: String, artBytes: ByteArray?) {
        if (title.isBlank()) return
        val current = _history.value
        val item = HistoryItem(title, artist, artBytes?.copyOf())
        // Dedupe consecutive duplicates: same track replayed / position updates.
        if (current.isNotEmpty() && current.first() == item) return
        _history.value = (listOf(item) + current).take(HISTORY_CAP)
    }

    /** Drop all bridge state on disconnect (vstate only; history is local). */
    fun clearVState() {
        _vstate.value = VState()
    }

    private fun cardList(arr: JSONArray?): List<VCard> {
        if (arr == null) return emptyList()
        return (0 until arr.length()).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            VCard(
                kind = o.optString("kind", ""),
                title = o.optString("title", ""),
                sub = o.optString("sub", ""),
                meta = o.optString("meta", ""),
                art = o.optString("art", ""),
                href = o.optString("href", ""),
            )
        }
    }
}