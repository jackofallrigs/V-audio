package com.wpaudio.ui

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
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
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wpaudio.VCard

/**
 * Shared glass UI pieces for milestone 2's unified screens: the search field,
 * the sign-in card, glassy loading skeletons, the "play all" pill and the
 * playlist/album detail push view. Both source modes render through these —
 * LOCAL drives them from YtmEngine, PC from the wireless vstate feed.
 */

private val NeonPink = Color(0xFFFF007F)
private val NeonPurple = Color(0xFF9D00FF)

/** Glassy search field (desktop top-bar search, phone form). */
@Composable
fun SearchField(
    query: String,
    onQueryChange: (String) -> Unit,
    onSubmit: () -> Unit,
    modifier: Modifier = Modifier,
    placeholder: String = "Search YouTube Music…"
) {
    val shape = RoundedCornerShape(20.dp)
    TextField(
        value = query,
        onValueChange = onQueryChange,
        modifier = modifier
            .fillMaxWidth()
            .clip(shape),
        placeholder = {
            Text(placeholder, color = Color.White.copy(alpha = 0.4f), fontSize = 14.sp)
        },
        singleLine = true,
        textStyle = TextStyle(color = Color.White, fontSize = 14.sp),
        colors = TextFieldDefaults.colors(
            focusedContainerColor = Color(0xB31A0B2E),
            unfocusedContainerColor = Color(0x99120620),
            focusedIndicatorColor = Color.Transparent,
            unfocusedIndicatorColor = Color.Transparent,
            cursorColor = NeonPink,
        ),
        keyboardOptions = KeyboardOptions(imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { onSubmit() }),
    )
}

/** Sign-in prompt shown when the engine reports a logged-out session. */
@Composable
fun SignInCard(onSignIn: () -> Unit, modifier: Modifier = Modifier) {
    GlassCard(modifier = modifier, accent = NeonPink.copy(alpha = 0.5f)) {
        Column {
            Text(
                text = "Sign in to YouTube Music",
                fontSize = 16.sp,
                fontWeight = FontWeight.Bold,
                color = Color.White
            )
            Spacer(Modifier.height(4.dp))
            Text(
                text = "Your playlists, library and queue need a Google account. " +
                    "Sign-in opens in your browser — Google blocks sign-in forms inside apps.",
                fontSize = 12.sp,
                color = Color.White.copy(alpha = 0.6f)
            )
            Spacer(Modifier.height(12.dp))
            val shape = RoundedCornerShape(16.dp)
            Box(
                modifier = Modifier
                    .clip(shape)
                    .background(Brush.linearGradient(listOf(NeonPink, NeonPurple.copy(alpha = 0.7f))))
                    .clickable { onSignIn() }
                    .padding(horizontal = 22.dp, vertical = 10.dp)
            ) {
                Text(
                    text = "Sign in",
                    color = Color.White,
                    fontWeight = FontWeight.Bold,
                    fontSize = 14.sp
                )
            }
        }
    }
}

/** Chunky neon "▶ Play all" pill used on search results and the detail view. */
@Composable
fun NeonPillButton(label: String, onClick: () -> Unit, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(50)
    Row(
        modifier = modifier
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x4D9D00FF))))
            .border(1.dp, Color(0x80FF007F), shape)
            .clickable { onClick() }
            .padding(horizontal = 18.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        androidx.compose.foundation.Canvas(modifier = Modifier.size(11.dp)) {
            val w = size.width; val h = size.height
            val p = Path().apply {
                moveTo(w * 0.1f, h * 0.05f)
                lineTo(w * 0.95f, h * 0.5f)
                lineTo(w * 0.1f, h * 0.95f)
                close()
            }
            drawPath(p, Color.White)
        }
        Spacer(Modifier.width(8.dp))
        Text(
            text = label,
            fontSize = 13.sp,
            fontWeight = FontWeight.Bold,
            color = Color.White
        )
    }
}

/**
 * Glassy loading skeleton: pulsing placeholder rows inside real glass cards.
 * The desktop app shows its shelves while scraping; on the phone we mirror that
 * with a calm breathing shimmer instead of a spinner.
 */
@Composable
fun GlassSkeletonList(rows: Int = 5) {
    val transition = rememberInfiniteTransition(label = "skeleton")
    val pulse by transition.animateFloat(
        initialValue = 0.10f,
        targetValue = 0.26f,
        animationSpec = infiniteRepeatable(tween(650), RepeatMode.Reverse),
        label = "pulse"
    )
    val barShape = RoundedCornerShape(6.dp)
    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        repeat(rows) {
            GlassCard(Modifier.fillMaxWidth()) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        Modifier
                            .size(44.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .background(Color.White.copy(alpha = pulse))
                    )
                    Spacer(Modifier.width(12.dp))
                    Column {
                        Box(
                            Modifier
                                .width(150.dp)
                                .height(12.dp)
                                .clip(barShape)
                                .background(Color.White.copy(alpha = pulse))
                        )
                        Spacer(Modifier.height(6.dp))
                        Box(
                            Modifier
                                .width(90.dp)
                                .height(9.dp)
                                .clip(barShape)
                                .background(Color.White.copy(alpha = pulse * 0.7f))
                        )
                    }
                }
            }
        }
    }
}

/** A playlist/album the user opened: header info + the track rows scraped for it. */
data class LocalDetail(
    val title: String,
    val art: String = "",
    val subtitle: String = "",
    val songs: List<VCard> = emptyList(),
    val loading: Boolean = false,
    /** PC mode fallback note ("Opening on your PC…") when rows are not pushed yet. */
    val pcNote: String? = null,
)

/**
 * Playlist/album detail push view (desktop's /playlist + /album view, phone form):
 * back arrow, header art + title + subtitle, "Play all", and indexed track rows
 * with art, title, artist and duration.
 */
@Composable
fun DetailView(
    detail: LocalDetail,
    onBack: () -> Unit,
    onPlay: (VCard) -> Unit,
    onPlayAll: (() -> Unit)?,
) {
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState()),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(14.dp))
                .clickable { onBack() }
                .padding(vertical = 6.dp, horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Text(
                text = "‹ Back",
                fontSize = 14.sp,
                fontWeight = FontWeight.SemiBold,
                color = NeonPink
            )
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            ArtTile(
                url = detail.art,
                modifier = Modifier.size(88.dp),
                title = detail.title
            )
            Spacer(Modifier.width(14.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = detail.title.ifBlank { "YouTube Music" },
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    color = Color.White,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
                if (detail.subtitle.isNotBlank()) {
                    Spacer(Modifier.height(3.dp))
                    Text(
                        text = detail.subtitle,
                        fontSize = 12.sp,
                        color = Color.White.copy(alpha = 0.6f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
        when {
            detail.loading -> GlassSkeletonList(rows = 6)
            detail.pcNote != null -> {
                GlassCard(Modifier.fillMaxWidth()) {
                    Column {
                        Text(
                            text = "Opening on your PC…",
                            fontSize = 15.sp,
                            fontWeight = FontWeight.Bold,
                            color = Color.White
                        )
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = detail.pcNote,
                            fontSize = 12.sp,
                            color = Color.White.copy(alpha = 0.6f)
                        )
                    }
                }
                if (detail.songs.isNotEmpty()) {
                    DetailRows(detail.songs, onPlay)
                }
            }
            detail.songs.isEmpty() -> EmptyGlassCard("No tracks found on that page.")
            else -> {
                if (onPlayAll != null) {
                    NeonPillButton(label = "Play all", onClick = onPlayAll)
                }
                DetailRows(detail.songs, onPlay)
            }
        }
        Spacer(Modifier.height(4.dp))
    }
}

@Composable
private fun DetailRows(songs: List<VCard>, onPlay: (VCard) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        songs.forEachIndexed { i, card ->
            DetailRow(index = i + 1, card = card) { onPlay(card) }
        }
    }
}

/** Track row for the detail view: index, art, title, artist, duration on the right. */
@Composable
private fun DetailRow(index: Int, card: VCard, onClick: () -> Unit) {
    val shape = RoundedCornerShape(18.dp)
    GlassCard(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { onClick() },
        accent = if (card.art.isNotBlank()) null else NeonPurple.copy(alpha = 0.25f)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "$index",
                fontSize = 13.sp,
                fontWeight = FontWeight.Bold,
                color = NeonPurple.copy(alpha = 0.85f),
                modifier = Modifier.width(24.dp)
            )
            ArtTile(
                url = card.art,
                modifier = Modifier.size(46.dp),
                title = card.title
            )
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = card.title.ifBlank { "Unknown title" },
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                if (card.sub.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = card.sub,
                        fontSize = 12.sp,
                        color = Color.White.copy(alpha = 0.6f),
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
            // Duration (or any other meta the scrape produced) sits right-aligned.
            if (card.meta.isNotBlank() && card.meta != card.sub) {
                Spacer(Modifier.width(8.dp))
                Text(
                    text = card.meta,
                    fontSize = 11.sp,
                    color = Color.White.copy(alpha = 0.5f),
                    maxLines = 1
                )
            }
        }
    }
}