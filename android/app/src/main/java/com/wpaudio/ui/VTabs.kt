package com.wpaudio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wpaudio.HistoryItem
import com.wpaudio.Track
import com.wpaudio.VCard

/**
 * The unified bottom-nav tabs (milestone 2). Every tab renders plain VCard
 * data, so LOCAL mode (YtmEngine scrapes) and PC mode (wireless vstate feed)
 * share one implementation — exactly like the desktop shell's view switch.
 */

private val NeonPink = Color(0xFFFF007F)
private val NeonPurple = Color(0xFF9D00FF)

// ---------------------------------------------------------------------------
// Home — hero now-playing + "Your playlists" strip + browse shelves
// ---------------------------------------------------------------------------

/**
 * Home tab, mirrored from the desktop hero stage: NowPlayingCard up top, the
 * "Your playlists" tile strip, then the browse shelves. LOCAL signed-out shows
 * the glassy sign-in card instead of the library rows; PC disconnected shows
 * the waiting card.
 */
@Composable
fun HomeTab(
    track: Track,
    live: Boolean,
    signedOut: Boolean,
    loading: Boolean,
    waitingForPc: Boolean,
    playlists: List<VCard>,
    shelves: List<VCard>,
    browseTitle: String,
    onTransport: (String) -> Unit,
    onLike: (() -> Unit)?,
    onOpenCard: (VCard) -> Unit,
    onSignIn: (() -> Unit)?,
    emptyHint: String,
    /** Shuffle/repeat state + toggles (local engine only; nulls hide buttons). */
    shuffleOn: Boolean = false,
    repeatMode: String = "off",
    onShuffle: (() -> Unit)? = null,
    onRepeat: (() -> Unit)? = null,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(14.dp)
    ) {
        NowPlayingCard(
            track = track,
            live = live,
            onTransport = onTransport,
            onLike = onLike,
            shuffleOn = shuffleOn,
            repeatMode = repeatMode,
            onShuffle = onShuffle,
            onRepeat = onRepeat
        )

        // NOTE: no early returns from this lambda — structured branches only.
        // (Early `return@Column` here corrupted the Compose group stack and
        // crashed the app whenever PC mode composed the waiting-for-PC path.)
        if (signedOut) {
            if (onSignIn != null) SignInCard(onSignIn)
            Spacer(Modifier.height(4.dp))
        } else if (waitingForPc) {
            PcWaitingCard("Connect to the PC to see its playlists and shelves here.")
        } else {
            when {
                loading && playlists.isEmpty() -> GlassSkeletonList(rows = 2)
                playlists.isEmpty() -> {
                    EmptyGlassCard(emptyHint)
                    // Always keep a sign-in entry point on this tab: if the
                    // session probe misreports "logged in" while the library
                    // scrape comes back empty, the user still needs a way in.
                    if (onSignIn != null) {
                        Spacer(Modifier.height(2.dp))
                        SignInCard(onSignIn)
                    }
                }
                else -> {
                    SectionHeader("Your playlists", subtitle = "${playlists.size} playlists")
                    LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        items(playlists) { card ->
                            PlaylistTile(
                                card = card,
                                modifier = Modifier.width(150.dp),
                                onClick = { onOpenCard(card) }
                            )
                        }
                    }
                }
            }

            val browse = shelves.filter { it.href.isNotBlank() }.take(12)
            if (browse.isNotEmpty()) {
                SectionHeader(browseTitle, subtitle = "${browse.size} picks")
                LazyRow(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    items(browse) { card ->
                        PlaylistTile(
                            card = card,
                            modifier = Modifier.width(150.dp),
                            onClick = { onOpenCard(card) }
                        )
                    }
                }
            }
            Spacer(Modifier.height(4.dp))
        }
    }
}

// ---------------------------------------------------------------------------
// Listen Again — unified history (BridgeState merges both sources)
// ---------------------------------------------------------------------------

@Composable
fun ListenAgainTab(history: List<HistoryItem>) {
    if (history.isEmpty()) {
        EmptyGlassCard("Nothing played yet — hits will collect here as tracks play.")
        return
    }
    LazyColumn(
        modifier = Modifier.fillMaxSize(),
        verticalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        item { SectionHeader("Listen again", subtitle = "${history.size} tracks") }
        items(history) { item ->
            HistoryRow(item = item, onClick = null)
        }
        item { Spacer(Modifier.height(4.dp)) }
    }
}

// ---------------------------------------------------------------------------
// Library — 2-column playlist grid + browse grid (desktop library view)
// ---------------------------------------------------------------------------

@Composable
fun LibraryTab(
    playlists: List<VCard>,
    shelves: List<VCard>,
    loading: Boolean,
    waitingForPc: Boolean,
    browseTitle: String,
    onOpenCard: (VCard) -> Unit,
    emptyHint: String,
) {
    if (waitingForPc) {
        PcWaitingCard("Connect to the PC to see its library here.")
        return
    }
    val browse = shelves.filter { it.href.isNotBlank() }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        SectionHeader("Your playlists", subtitle = "${playlists.size} playlists")
        when {
            loading && playlists.isEmpty() -> GlassSkeletonList(rows = 3)
            playlists.isEmpty() -> EmptyGlassCard(emptyHint)
            else -> playlistGrid(playlists, onOpenCard)
        }
        if (browse.isNotEmpty()) {
            Spacer(Modifier.height(2.dp))
            SectionHeader(browseTitle, subtitle = "${browse.size} items")
            playlistGrid(browse, onOpenCard)
        }
        Spacer(Modifier.height(4.dp))
    }
}

/** Two-column chunked grid of playlist/album tiles. */
@Composable
private fun playlistGrid(cards: List<VCard>, onOpenCard: (VCard) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        cards.chunked(2).forEach { rowCards ->
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                rowCards.forEach { card ->
                    Box(Modifier.weight(1f)) {
                        PlaylistTile(
                            card = card,
                            modifier = Modifier.fillMaxWidth(),
                            onClick = { onOpenCard(card) }
                        )
                    }
                }
                if (rowCards.size == 1) Spacer(Modifier.weight(1f))
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Queue — indexed up-next rows; tapping jumps to the track
// ---------------------------------------------------------------------------

@Composable
fun QueueTab(
    queue: List<VCard>,
    loading: Boolean,
    waitingForPc: Boolean,
    emptyHint: String,
    onPlay: (VCard) -> Unit,
) {
    if (waitingForPc) {
        PcWaitingCard("Connect to the PC to see its queue here.")
        return
    }
    when {
        loading && queue.isEmpty() -> GlassSkeletonList(rows = 5)
        queue.isEmpty() -> EmptyGlassCard(emptyHint)
        else -> LazyColumn(
            modifier = Modifier.fillMaxSize(),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            item { SectionHeader("Up next", subtitle = "${queue.size} tracks") }
            items(queue.size) { index ->
                QueueRow(index = index + 1, card = queue[index]) { onPlay(queue[index]) }
            }
            item { Spacer(Modifier.height(4.dp)) }
        }
    }
}

// ---------------------------------------------------------------------------
// Search — LOCAL: engine results; PC: tasteful glassy hint
// ---------------------------------------------------------------------------

/** LOCAL search tab: glassy field, results with play buttons and "play all". */
@Composable
fun SearchTab(
    query: String,
    onQueryChange: (String) -> Unit,
    onSubmit: () -> Unit,
    results: List<VCard>?,
    loading: Boolean,
    onPlay: (VCard) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        SearchField(query = query, onQueryChange = onQueryChange, onSubmit = onSubmit)
        when {
            loading -> GlassSkeletonList(rows = 6)
            results == null ->
                EmptyGlassCard("Search YouTube Music from this box — results land right here.")
            results.isEmpty() ->
                EmptyGlassCard("Nothing found — try another search.")
            else -> {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    SectionHeader("Search results", subtitle = "${results.size} tracks")
                    Spacer(Modifier.weight(1f))
                    NeonPillButton(label = "Play all", onClick = { onPlay(results.first()) })
                }
                results.forEachIndexed { i, card ->
                    QueueRow(index = i + 1, card = card) { onPlay(card) }
                }
            }
        }
        Spacer(Modifier.height(4.dp))
    }
}

/** PC mode has no on-device engine: a glassy hint, never a dead end. */
@Composable
fun PcSearchTab() {
    val shape = RoundedCornerShape(24.dp)
    GlassCard(Modifier.fillMaxWidth(), accent = NeonPink.copy(alpha = 0.5f)) {
        Column {
            Text(
                text = "Search runs on the This phone mode",
                fontSize = 16.sp,
                fontWeight = FontWeight.Bold,
                color = Color.White
            )
            Spacer(Modifier.height(6.dp))
            Text(
                text = "Search needs the phone's own YouTube Music engine. " +
                    "Open Settings (the gear) and switch the source to \"This phone\" " +
                    "to search from here — or keep searching on the PC itself; " +
                    "its results show up in your library and queue.",
                fontSize = 13.sp,
                color = Color.White.copy(alpha = 0.65f)
            )
        }
    }
}