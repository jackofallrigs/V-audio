package com.wpaudio.ui

import android.graphics.BitmapFactory
import android.os.SystemClock
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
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
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wpaudio.Track
import kotlinx.coroutines.delay
import kotlin.math.sin

/** Neon accents for the V audio player card. */
private val NeonPink = Color(0xFFFF007F)
private val NeonPurple = Color(0xFF9D00FF)
private val NeonPinkSoft = Color(0x33FF007F)

/**
 * Now Playing card: album art pulled from the PC's Windows media session (SMTC),
 * the track name/artist, a LIVE progress bar that animates smoothly between the
 * host's position snapshots, a psychedelic bar visualizer, and glass transport
 * buttons (previous, play/pause, next) that drive the player on the PC.
 *
 * The host only pushes a track frame when the song/art/state CHANGES, so elapsed
 * time is interpolated locally from the last snapshot while playback is live.
 */
@Composable
fun NowPlayingCard(
    track: Track,
    live: Boolean,
    onTransport: (String) -> Unit,
    /** Non-null shows the like/heart button (LOCAL engine thumbs-up; PC has none). */
    onLike: (() -> Unit)? = null,
    /** Shuffle/repeat toggles (LOCAL engine only; null hides the buttons). */
    shuffleOn: Boolean = false,
    repeatMode: String = "off",
    onShuffle: (() -> Unit)? = null,
    onRepeat: (() -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    val playing = live && track.present && track.playing
    val accent = if (track.present) NeonPinkSoft else null
    val displayedMs = rememberLivePosition(track, playing)

    GlassCard(modifier = modifier, accent = accent) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Artwork(track)
            Spacer(Modifier.width(14.dp))
            Column(modifier = Modifier.fillMaxWidth()) {
                Text(
                    text = when {
                        !live -> "PC audio link is down"
                        !track.present -> "Nothing playing"
                        else -> track.title
                    },
                    fontSize = 17.sp,
                    fontWeight = FontWeight.Bold,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Spacer(Modifier.height(2.dp))
                Text(
                    text = when {
                        track.present && track.artist.isNotBlank() ->
                            listOf(track.artist, track.album)
                                .filter { it.isNotBlank() }
                                .joinToString(" · ")
                        track.present -> track.app
                        else -> "Play something on the PC to see it here"
                    },
                    fontSize = 12.sp,
                    color = Color.White.copy(alpha = 0.72f),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                Spacer(Modifier.height(10.dp))
                // Psychedelic visualizer: neon bars breathe while the track plays.
                Visualizer(active = playing)
                Spacer(Modifier.height(8.dp))
                LiveProgressBar(track, displayedMs, playing)
            }
        }
        Spacer(Modifier.height(12.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.Center,
            verticalAlignment = Alignment.CenterVertically
        ) {
            val enabled = live && track.present
            if (onShuffle != null) {
                GlassIconButton("shuffle", Glyph.SHUFFLE, enabled, 40.dp, { _ -> onShuffle() }, active = shuffleOn)
                Spacer(Modifier.width(12.dp))
            }
            GlassIconButton("prev", Glyph.PREV, enabled, 46.dp, onTransport)
            Spacer(Modifier.width(12.dp))
            // Play/pause is larger and brighter: it is the control people reach for.
            GlassIconButton("playpause", if (track.playing) Glyph.PAUSE else Glyph.PLAY, enabled, 60.dp, onTransport)
            Spacer(Modifier.width(12.dp))
            GlassIconButton("next", Glyph.NEXT, enabled, 46.dp, onTransport)
            if (onRepeat != null) {
                Spacer(Modifier.width(12.dp))
                GlassIconButton(
                    "repeat",
                    if (repeatMode == "one") Glyph.REPEAT_ONE else Glyph.REPEAT,
                    enabled,
                    40.dp,
                    { _ -> onRepeat() },
                    active = repeatMode != "off"
                )
            }
            if (onLike != null) {
                Spacer(Modifier.width(12.dp))
                GlassIconButton("like", Glyph.LIKE, enabled, 40.dp, { _ -> onLike() })
            }
        }
    }
}

/**
 * Live playback position: the host snapshots position_ms only when the song
 * changes, so while the track is playing we advance the displayed value from the
 * last snapshot using the local clock. Every new host frame re-anchors us, so
 * drift self-corrects and a pause freezes the bar exactly where it stands.
 */
@Composable
private fun rememberLivePosition(track: Track, playing: Boolean): Long {
    var displayed by remember(track.positionMs, track.title) { mutableStateOf(track.positionMs) }
    LaunchedEffect(track.positionMs, track.title, playing) {
        if (!playing || track.durationMs <= 0) return@LaunchedEffect
        val anchorMs = track.positionMs
        val anchorAt = SystemClock.elapsedRealtime()
        while (playing) {
            delay(100)
            val elapsed = SystemClock.elapsedRealtime() - anchorAt
            displayed = (anchorMs + elapsed).coerceAtMost(track.durationMs)
        }
    }
    return displayed
}

/**
 * Psychedelic live visualizer: fourteen neon bars whose heights breathe on offset
 * sine phases — pink at the base melting into purple at the tip. When playback is
 * paused the bars settle into a calm, low idle shimmer.
 */
@Composable
private fun Visualizer(active: Boolean) {
    var phase by remember { mutableStateOf(0f) }
    LaunchedEffect(active) {
        while (true) {
            delay(60)
            phase += if (active) 0.35f else 0.08f
            if (phase > 1000f) phase -= 1000f
        }
    }
    Canvas(
        modifier = Modifier
            .fillMaxWidth()
            .height(26.dp)
    ) {
        val bars = 14
        val gap = size.width * 0.012f
        val barW = (size.width - gap * (bars - 1)) / bars
        val baseY = size.height
        for (i in 0 until bars) {
            // Each bar runs its own rhythm; idle bars are shorter and slower.
            val speed = if (active) 1.0f else 0.45f
            val amp = if (active) 0.55f else 0.18f
            val wobble = (sin(phase * speed + i * 1.7f) * 0.5f + 0.5f)
            val texture = ((i * 37) % 11) / 10f  // fixed per-bar character
            val h = size.height * (0.12f + amp * (0.45f + 0.55f * wobble) * (0.5f + 0.5f * texture))
            val x = i * (barW + gap)
            val brush = Brush.verticalGradient(
                listOf(NeonPurple.copy(alpha = 0.9f), NeonPink.copy(alpha = 0.85f))
            )
            drawRoundRect(
                brush = brush,
                topLeft = Offset(x, baseY - h),
                size = Size(barW, h),
                cornerRadius = androidx.compose.ui.geometry.CornerRadius(barW / 2f, barW / 2f)
            )
        }
    }
}

/**
 * Live progress bar: a glass track with a pink→purple neon fill that glides
 * smoothly (100 ms ticks) instead of jumping once per host frame, plus elapsed
 * and remaining times that count up/down in real time.
 */
@Composable
private fun LiveProgressBar(track: Track, positionMs: Long, playing: Boolean) {
    if (!track.present || track.durationMs <= 0) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(5.dp)
                .clip(RoundedCornerShape(3.dp))
                .background(Color(0x22FFFFFF))
        )
        return
    }
    val fraction = (positionMs.toFloat() / track.durationMs.toFloat()).coerceIn(0f, 1f)
    val shape = RoundedCornerShape(3.dp)
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .height(5.dp)
            .clip(shape)
            .background(Color(0x28FFFFFF))
    ) {
        // Neon glow underlay so the fill reads as light, not paint.
        Canvas(modifier = Modifier.fillMaxSize()) {
            val glowW = size.width * fraction
            drawRoundRect(
                brush = Brush.horizontalGradient(
                    listOf(NeonPink.copy(alpha = 0.35f), NeonPurple.copy(alpha = 0.35f))
                ),
                size = Size(glowW, size.height),
                cornerRadius = androidx.compose.ui.geometry.CornerRadius(size.height / 2f, size.height / 2f)
            )
        }
        Canvas(modifier = Modifier.fillMaxSize()) {
            val fillW = size.width * fraction
            drawRoundRect(
                brush = Brush.horizontalGradient(listOf(NeonPink, NeonPurple)),
                size = Size(fillW, size.height),
                cornerRadius = androidx.compose.ui.geometry.CornerRadius(size.height / 2f, size.height / 2f)
            )
        }
    }
    Spacer(Modifier.height(4.dp))
    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(fmt(positionMs), fontSize = 10.sp, color = Color.White.copy(alpha = 0.6f))
        Text(fmt((track.durationMs - positionMs).coerceAtLeast(0)), fontSize = 10.sp, color = Color.White.copy(alpha = 0.6f))
    }
}

private fun fmt(ms: Long): String {
    val total = (ms / 1000).coerceAtLeast(0)
    return "%d:%02d".format(total / 60, total % 60)
}

private enum class Glyph { PREV, PLAY, PAUSE, NEXT, LIKE, NOTE, SHUFFLE, REPEAT, REPEAT_ONE }

@Composable
private fun GlassIconButton(
    action: String,
    glyph: Glyph,
    enabled: Boolean,
    size: androidx.compose.ui.unit.Dp,
    onTransport: (String) -> Unit,
    /** Lit-up state for toggles (shuffle on / repeat active). */
    active: Boolean = false
) {
    val tint = when {
        !enabled -> Color.White.copy(alpha = 0.32f)
        active -> NeonPink
        else -> Color.White
    }
    val shape = RoundedCornerShape(percent = 50)
    val borderBrush = if (active) {
        Brush.linearGradient(listOf(NeonPink.copy(alpha = 0.95f), NeonPurple.copy(alpha = 0.8f)))
    } else {
        Brush.linearGradient(listOf(NeonPink.copy(alpha = 0.5f), NeonPurple.copy(alpha = 0.35f)))
    }
    Box(
        modifier = Modifier
            .size(size)
            .clip(shape)
            // Semi-transparent dark glass fill with a faint neon tint.
            .background(Brush.linearGradient(listOf(Color(0x2E1A0B2E), Color(0x1A120620))))
            .border(1.dp, borderBrush, shape)
            .clickable(enabled = enabled) { onTransport(action) },
        contentAlignment = Alignment.Center
    ) {
        Canvas(modifier = Modifier.size(size * 0.45f)) {
            drawGlyph(glyph, tint)
        }
    }
}

private fun DrawScope.drawGlyph(glyph: Glyph, color: Color) {
    val w = size.width
    val h = size.height
    val strokeW = w * 0.11f
    when (glyph) {
        Glyph.PLAY -> {
            val p = Path().apply {
                moveTo(w * 0.16f, h * 0.08f)
                lineTo(w * 0.92f, h * 0.5f)
                lineTo(w * 0.16f, h * 0.92f)
                close()
            }
            drawPath(p, color)
        }
        Glyph.PAUSE -> {
            drawLine(color, Offset(w * 0.3f, h * 0.1f), Offset(w * 0.3f, h * 0.9f), strokeWidth = strokeW, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.7f, h * 0.1f), Offset(w * 0.7f, h * 0.9f), strokeWidth = strokeW, cap = StrokeCap.Round)
        }
        Glyph.PREV, Glyph.NEXT -> {
            val flip = glyph == Glyph.PREV
            fun x(v: Float) = if (flip) w - w * v else w * v
            val p = Path().apply {
                moveTo(x(0.86f), h * 0.5f)
                lineTo(x(0.24f), h * 0.12f)
                lineTo(x(0.24f), h * 0.88f)
                close()
            }
            drawPath(p, color)
            drawLine(color, Offset(x(0.12f), h * 0.12f), Offset(x(0.12f), h * 0.88f), strokeWidth = strokeW, cap = StrokeCap.Round)
        }
        Glyph.LIKE -> {
            val p = Path().apply {
                moveTo(w * 0.5f, h * 0.86f)
                cubicTo(w * 0.02f, h * 0.52f, w * 0.14f, h * 0.06f, w * 0.5f, h * 0.3f)
                cubicTo(w * 0.86f, h * 0.06f, w * 0.98f, h * 0.52f, w * 0.5f, h * 0.86f)
                close()
            }
            drawPath(p, color)
        }
        Glyph.NOTE -> {
            drawCircle(color, radius = w * 0.18f, center = Offset(w * 0.32f, h * 0.74f))
            drawLine(color, Offset(w * 0.48f, h * 0.74f), Offset(w * 0.48f, h * 0.16f), strokeWidth = strokeW, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.48f, h * 0.16f), Offset(w * 0.86f, h * 0.26f), strokeWidth = strokeW, cap = StrokeCap.Round)
        }
        Glyph.SHUFFLE -> {
            // Two crossing arrows with heads — the classic shuffle mark.
            val stroke = strokeW * 1.15f
            drawLine(color, Offset(w * 0.1f, h * 0.22f), Offset(w * 0.42f, h * 0.22f), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.42f, h * 0.22f), Offset(w * 0.62f, h * 0.78f), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.62f, h * 0.78f), Offset(w * 0.9f, h * 0.78f), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.1f, h * 0.78f), Offset(w * 0.42f, h * 0.78f), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.42f, h * 0.78f), Offset(w * 0.62f, h * 0.22f), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.62f, h * 0.22f), Offset(w * 0.9f, h * 0.22f), strokeWidth = stroke, cap = StrokeCap.Round)
            // Arrow heads on the right ends.
            val head = w * 0.14f
            drawLine(color, Offset(w * 0.9f, h * 0.22f), Offset(w * 0.9f - head, h * 0.22f - head * 0.8f), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.9f, h * 0.22f), Offset(w * 0.9f - head, h * 0.22f + head * 0.8f), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.9f, h * 0.78f), Offset(w * 0.9f - head, h * 0.78f - head * 0.8f), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(w * 0.9f, h * 0.78f), Offset(w * 0.9f - head, h * 0.78f + head * 0.8f), strokeWidth = stroke, cap = StrokeCap.Round)
        }
        Glyph.REPEAT, Glyph.REPEAT_ONE -> {
            // Rounded rectangle loop with arrow heads; "one" adds a dot.
            val r = w * 0.16f
            val stroke = strokeW * 1.05f
            val left = w * 0.16f
            val right = w * 0.84f
            val top = h * 0.24f
            val bottom = h * 0.76f
            drawArc(color, 180f, 180f, useCenter = false, topLeft = Offset(left, top), size = Size(right - left, (bottom - top) * 2f), style = androidx.compose.ui.graphics.drawscope.Stroke(width = stroke))
            drawLine(color, Offset(left, top + r), Offset(left, bottom), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(right, bottom - r), Offset(right, top), strokeWidth = stroke, cap = StrokeCap.Round)
            // Arrow heads: top-right pointing down, bottom-left pointing up.
            val head = w * 0.13f
            drawLine(color, Offset(right, top + r * 0.6f), Offset(right - head * 0.7f, top), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(right, top + r * 0.6f), Offset(right + head * 0.7f, top), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(left, bottom - r * 0.6f), Offset(left - head * 0.7f, bottom), strokeWidth = stroke, cap = StrokeCap.Round)
            drawLine(color, Offset(left, bottom - r * 0.6f), Offset(left + head * 0.7f, bottom), strokeWidth = stroke, cap = StrokeCap.Round)
            if (glyph == Glyph.REPEAT_ONE) {
                drawCircle(color, radius = w * 0.09f, center = Offset(w * 0.5f, h * 0.5f))
            }
        }
    }
}

/** Frosted square of album art; falls back to a note glyph when the source app has none. */
@Composable
private fun Artwork(track: Track) {
    val shape = RoundedCornerShape(16.dp)
    val bitmap = remember(track.artBytes?.contentHashCode(), track.artId) {
        track.artBytes?.let { bytes ->
            runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
        }
    }
    Box(
        modifier = Modifier
            .size(92.dp)
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0x2E1A0B2E), Color(0x14FFFFFF))), shape)
            .border(1.dp, Brush.linearGradient(listOf(NeonPink.copy(alpha = 0.4f), NeonPurple.copy(alpha = 0.3f))), shape),
        contentAlignment = Alignment.Center
    ) {
        val art = bitmap
        if (art != null) {
            Image(
                bitmap = art,
                contentDescription = "Album art",
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop
            )
        } else if (track.artUrl.isNotBlank()) {
            // Local YouTube Music engine: art arrives as a URL, Coil loads it.
            coil.compose.AsyncImage(
                model = track.artUrl,
                contentDescription = "Album art",
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop
            )
        } else {
            Canvas(modifier = Modifier.size(34.dp)) {
                drawGlyph(Glyph.NOTE, Color.White.copy(alpha = 0.45f))
            }
        }
    }
}