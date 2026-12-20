package com.wpaudio.ui

import android.graphics.BitmapFactory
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
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil.compose.AsyncImage
import com.wpaudio.HistoryItem
import com.wpaudio.VCard
import com.wpaudio.VState

/** Neon accents shared with the rest of the V audio UI. */
private val NeonPink = Color(0xFFFF007F)
private val NeonPurple = Color(0xFF9D00FF)
private val White72 = Color.White.copy(alpha = 0.72f)
private val White60 = Color.White.copy(alpha = 0.6f)

/** Bottom navigation destination ids (mirrors the desktop's sidebar views). */
enum class Tab { HOME, LISTEN_AGAIN, LIBRARY, QUEUE, SEARCH }

// ---------------------------------------------------------------------------
// Bottom navigation bar
// ---------------------------------------------------------------------------

/**
 * Neon glass bottom navigation bar: five destinations (Home, Listen Again,
 * Library, Queue, Search) drawn with Canvas glyphs — the phone form of the
 * desktop app's sidebar views. The selected item glows neon purple with a
 * pink halo; unselected items rest at low-alpha white.
 */
@Composable
fun BottomNavBar(selected: Tab, onSelect: (Tab) -> Unit, modifier: Modifier = Modifier) {
    val shape = RoundedCornerShape(28.dp)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0xCC1A0B2E), Color(0xCC120620))))
            .border(1.dp, Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x339D00FF))), shape)
            .padding(horizontal = 4.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        NavItem("Home", Tab.HOME, selected, onSelect, Modifier.weight(1f)) { navHome(it) }
        NavItem("Listen Again", Tab.LISTEN_AGAIN, selected, onSelect, Modifier.weight(1f)) { navHistory(it) }
        NavItem("Library", Tab.LIBRARY, selected, onSelect, Modifier.weight(1f)) { navList(it) }
        NavItem("Queue", Tab.QUEUE, selected, onSelect, Modifier.weight(1f)) { navQueue(it) }
        NavItem("Search", Tab.SEARCH, selected, onSelect, Modifier.weight(1f)) { navSearch(it) }
    }
}

@Composable
private fun NavItem(
    label: String,
    tab: Tab,
    selected: Tab,
    onSelect: (Tab) -> Unit,
    modifier: Modifier = Modifier,
    icon: DrawScope.(Color) -> Unit
) {
    val isSel = selected == tab
    val tint = if (isSel) NeonPurple else Color.White.copy(alpha = 0.45f)
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(18.dp))
            .background(
                if (isSel) Brush.linearGradient(listOf(Color(0x33FF007F), Color(0x229D00FF)))
                else Brush.linearGradient(listOf(Color.Transparent, Color.Transparent))
            )
            .clickable { onSelect(tab) }
            .padding(horizontal = 2.dp, vertical = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Box(contentAlignment = Alignment.Center) {
            if (isSel) {
                // Pink glow halo behind the selected glyph.
                Canvas(modifier = Modifier.size(40.dp)) {
                    drawCircle(
                        Brush.radialGradient(listOf(Color(0x4DFF007F), Color(0x00000000))),
                        radius = size.minDimension / 2f
                    )
                }
            }
            Canvas(modifier = Modifier.size(22.dp)) { icon(tint) }
        }
        Spacer(Modifier.height(3.dp))
        Text(
            text = label,
            fontSize = 9.5.sp,
            fontWeight = if (isSel) FontWeight.Bold else FontWeight.Medium,
            color = if (isSel) Color.White else Color.White.copy(alpha = 0.5f),
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
    }
}

// --- nav glyphs (Canvas-drawn, matching the gear/player idiom) ---

private fun DrawScope.navHome(tint: Color) {
    val w = size.width; val h = size.height
    val strokeW = w * 0.09f
    // roof
    val roof = Path().apply {
        moveTo(w * 0.1f, h * 0.52f)
        lineTo(w * 0.5f, h * 0.12f)
        lineTo(w * 0.9f, h * 0.52f)
    }
    drawPath(roof, tint, style = Stroke(strokeW, cap = StrokeCap.Round, join = androidx.compose.ui.graphics.StrokeJoin.Round))
    // body
    val body = Path().apply {
        moveTo(w * 0.2f, h * 0.46f)
        lineTo(w * 0.2f, h * 0.88f)
        lineTo(w * 0.8f, h * 0.88f)
        lineTo(w * 0.8f, h * 0.46f)
    }
    drawPath(body, tint, style = Stroke(strokeW, cap = StrokeCap.Round, join = androidx.compose.ui.graphics.StrokeJoin.Round))
}

private fun DrawScope.navHistory(tint: Color) {
    val w = size.width; val h = size.height
    val strokeW = w * 0.1f
    val r = w * 0.36f
    val c = Offset(w * 0.5f, h * 0.5f)
    // circular arrow: arc from top-right around to the top
    drawArc(
        color = tint,
        startAngle = -60f, sweepAngle = 300f, useCenter = false,
        topLeft = Offset(c.x - r, c.y - r), size = androidx.compose.ui.geometry.Size(r * 2, r * 2),
        style = Stroke(strokeW, cap = StrokeCap.Round)
    )
    // arrowhead at the arc start
    val a = Math.toRadians(-60.0)
    val tip = Offset(c.x + r * Math.cos(a).toFloat(), c.y + r * Math.sin(a).toFloat())
    val head = Path().apply {
        moveTo(tip.x - w * 0.02f, tip.y - h * 0.18f)
        lineTo(tip.x + w * 0.14f, tip.y - h * 0.04f)
        lineTo(tip.x - w * 0.1f, tip.y + h * 0.06f)
        close()
    }
    drawPath(head, tint)
    // clock hands
    drawLine(tint, c, Offset(c.x, c.y - r * 0.55f), strokeWidth = strokeW * 0.85f, cap = StrokeCap.Round)
    drawLine(tint, c, Offset(c.x + r * 0.5f, c.y + r * 0.1f), strokeWidth = strokeW * 0.85f, cap = StrokeCap.Round)
}

private fun DrawScope.navList(tint: Color) {
    val w = size.width; val h = size.height
    val strokeW = w * 0.1f
    for (i in 0 until 3) {
        val y = h * (0.22f + i * 0.28f)
        drawCircle(tint, radius = strokeW * 0.7f, center = Offset(w * 0.16f, y))
        drawLine(tint, Offset(w * 0.36f, y), Offset(w * 0.92f, y), strokeWidth = strokeW, cap = StrokeCap.Round)
    }
}

private fun DrawScope.navQueue(tint: Color) {
    val w = size.width; val h = size.height
    val strokeW = w * 0.1f
    // up-next play triangle at the top
    val tri = Path().apply {
        moveTo(w * 0.12f, h * 0.1f)
        lineTo(w * 0.44f, h * 0.28f)
        lineTo(w * 0.12f, h * 0.46f)
        close()
    }
    drawPath(tri, tint)
    for (i in 0 until 3) {
        val y = h * (0.2f + i * 0.3f)
        drawLine(tint, Offset(w * 0.56f, y), Offset(w * 0.92f, y), strokeWidth = strokeW, cap = StrokeCap.Round)
    }
}

private fun DrawScope.navSearch(tint: Color) {
    val w = size.width; val h = size.height
    val strokeW = w * 0.1f
    val r = w * 0.3f
    val c = Offset(w * 0.42f, h * 0.42f)
    drawCircle(tint, radius = r, center = c, style = Stroke(strokeW))
    drawLine(tint, Offset(c.x + r * 0.72f, c.y + r * 0.72f), Offset(w * 0.92f, h * 0.92f), strokeWidth = strokeW, cap = StrokeCap.Round)
}

// ---------------------------------------------------------------------------
// Section header
// ---------------------------------------------------------------------------

@Composable
fun SectionHeader(title: String, subtitle: String? = null) {
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(
            text = title,
            fontSize = 18.sp,
            fontWeight = FontWeight.Bold,
            color = Color.White
        )
        if (subtitle != null) {
            Spacer(Modifier.width(8.dp))
            Text(text = subtitle, fontSize = 12.sp, color = White60)
        }
    }
}

// ---------------------------------------------------------------------------
// Remote art thumbnail (Coil) with neon gradient placeholder
// ---------------------------------------------------------------------------

/**
 * Rounded remote-art thumbnail: Coil loads the URL from the PC's vstate feed.
 * Empty/failed art falls back to a neon pink→purple gradient placeholder with
 * a soft note glyph, so tiles never show a broken image.
 */
@Composable
fun ArtThumb(url: String, size: androidx.compose.ui.unit.Dp, corner: androidx.compose.ui.unit.Dp = 14.dp, title: String = "") {
    val shape = RoundedCornerShape(corner)
    Box(
        modifier = Modifier
            .size(size)
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0xFF2A0A4A), Color(0xFF4A0A33))))
            .border(
                1.dp,
                Brush.linearGradient(listOf(NeonPink.copy(alpha = 0.4f), NeonPurple.copy(alpha = 0.3f))),
                shape
            ),
        contentAlignment = Alignment.Center
    ) {
        if (url.isNotBlank()) {
            AsyncImage(
                model = url,
                contentDescription = "Artwork for $title",
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop
            )
        } else {
            // Neon gradient placeholder when the host supplies no art URL.
            Canvas(modifier = Modifier.fillMaxSize()) {
                drawRect(Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x669D00FF))))
            }
        }
    }
}

/**
 * Square art tile that fills its parent (used by playlist/shelf tiles, where
 * the caller controls the width via weight/fixed size).
 */
@Composable
fun ArtTile(url: String, modifier: Modifier = Modifier, title: String = "") {
    val shape = RoundedCornerShape(14.dp)
    Box(
        modifier = modifier
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0xFF2A0A4A), Color(0xFF4A0A33))))
            .border(
                1.dp,
                Brush.linearGradient(listOf(NeonPink.copy(alpha = 0.4f), NeonPurple.copy(alpha = 0.3f))),
                shape
            ),
        contentAlignment = Alignment.Center
    ) {
        if (url.isNotBlank()) {
            AsyncImage(
                model = url,
                contentDescription = "Artwork for $title",
                modifier = Modifier.fillMaxSize(),
                contentScale = ContentScale.Crop
            )
        } else {
            Canvas(modifier = Modifier.fillMaxSize()) {
                drawRect(Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x669D00FF))))
            }
        }
    }
}

/** Local-art thumbnail for Listen Again history rows (bytes from the art cache). */
@Composable
fun ArtBytesThumb(artBytes: ByteArray?, size: androidx.compose.ui.unit.Dp, corner: androidx.compose.ui.unit.Dp = 14.dp) {
    val shape = RoundedCornerShape(corner)
    val bitmap = remember(artBytes?.contentHashCode()) {
        artBytes?.let { bytes ->
            runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap() }.getOrNull()
        }
    }
    Box(
        modifier = Modifier
            .size(size)
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0xFF2A0A4A), Color(0xFF4A0A33))))
            .border(
                1.dp,
                Brush.linearGradient(listOf(NeonPink.copy(alpha = 0.4f), NeonPurple.copy(alpha = 0.3f))),
                shape
            ),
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
        } else {
            Canvas(modifier = Modifier.fillMaxSize()) {
                drawRect(Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x669D00FF))))
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Playlist / shelf tile (vertical card: art on top, title + sub below)
// ---------------------------------------------------------------------------

@Composable
fun PlaylistTile(card: VCard, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val shape = RoundedCornerShape(20.dp)
    Column(
        modifier = modifier
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0xB31A0B2E), Color(0x99120620))))
            .border(1.dp, Brush.linearGradient(listOf(Color(0x4DFF007F), Color(0x269D00FF))), shape)
            .clickable { onClick() }
            .padding(10.dp)
    ) {
        ArtTile(url = card.art, modifier = Modifier.fillMaxWidth().aspectRatio(1f), title = card.title)
        Spacer(Modifier.height(8.dp))
        Text(
            text = card.title.ifBlank { "Untitled" },
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            color = Color.White,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis
        )
        if (card.sub.isNotBlank()) {
            Spacer(Modifier.height(2.dp))
            Text(
                text = card.sub,
                fontSize = 11.sp,
                color = White60,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

// ---------------------------------------------------------------------------
// Queue / history row (index + thumb + title + sub)
// ---------------------------------------------------------------------------

@Composable
fun QueueRow(index: Int?, card: VCard, onClick: () -> Unit) {
    GlassCard(modifier = Modifier.fillMaxWidth().clickable { onClick() }) {
        // GlassCard pads 18.dp; pull the row content back to a compact layout.
        Row(verticalAlignment = Alignment.CenterVertically) {
            if (index != null) {
                Text(
                    text = "$index",
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Bold,
                    color = NeonPurple,
                    modifier = Modifier.width(24.dp)
                )
                Spacer(Modifier.width(10.dp))
            }
            ArtThumb(card.art, size = 48.dp, corner = 12.dp, title = card.title)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = card.title.ifBlank { "Untitled" },
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                val sub = card.sub.ifBlank { card.meta }
                if (sub.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = sub,
                        fontSize = 12.sp,
                        color = White60,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

@Composable
fun HistoryRow(item: HistoryItem, onClick: (() -> Unit)?) {
    GlassCard(modifier = Modifier
        .fillMaxWidth()
        .then(if (onClick != null) Modifier.clickable { onClick() } else Modifier)
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            ArtBytesThumb(item.artBytes, size = 48.dp, corner = 12.dp)
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    text = item.title,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = Color.White,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                if (item.artist.isNotBlank()) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = item.artist,
                        fontSize = 12.sp,
                        color = White60,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------
// "Waiting for the PC" placeholder + empty states
// ---------------------------------------------------------------------------

@Composable
fun PcWaitingCard(message: String) {
    GlassCard(modifier = Modifier.fillMaxWidth()) {
        Column {
            Text(
                text = "Waiting for the PC",
                fontSize = 15.sp,
                fontWeight = FontWeight.Bold,
                color = NeonPurple
            )
            Spacer(Modifier.height(4.dp))
            Text(
                text = message,
                fontSize = 12.sp,
                color = White72
            )
        }
    }
}

@Composable
fun EmptyGlassCard(message: String) {
    GlassCard(modifier = Modifier.fillMaxWidth()) {
        Text(
            text = message,
            fontSize = 13.sp,
            color = White60,
            modifier = Modifier.fillMaxWidth(),
            textAlign = androidx.compose.ui.text.style.TextAlign.Center
        )
    }
}

// ---------------------------------------------------------------------------
// Compact mini player bar (shown on non-Home tabs)
// ---------------------------------------------------------------------------

/**
 * Slim glass mini-bar: current track title/artist + a neon play/pause button.
 * Keeps transport within reach on tabs other than Home.
 */
@Composable
fun MiniPlayerBar(
    title: String,
    artist: String,
    playing: Boolean,
    enabled: Boolean,
    onTogglePlay: () -> Unit,
    modifier: Modifier = Modifier
) {
    val shape = RoundedCornerShape(20.dp)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0xB31A0B2E), Color(0x99120620))))
            .border(1.dp, Brush.linearGradient(listOf(Color(0x4DFF007F), Color(0x269D00FF))), shape)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column(Modifier.weight(1f)) {
            Text(
                text = title.ifBlank { "Nothing playing" },
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                color = Color.White,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
            if (artist.isNotBlank()) {
                Text(
                    text = artist,
                    fontSize = 11.sp,
                    color = White60,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
        Spacer(Modifier.width(10.dp))
        Box(
            modifier = Modifier
                .size(38.dp)
                .clip(RoundedCornerShape(percent = 50))
                .background(Brush.linearGradient(listOf(Color(0x33FF007F), Color(0x229D00FF))))
                .border(1.dp, Brush.linearGradient(listOf(NeonPink.copy(alpha = 0.5f), NeonPurple.copy(alpha = 0.35f))), RoundedCornerShape(percent = 50))
                .clickable(enabled = enabled) { onTogglePlay() },
            contentAlignment = Alignment.Center
        ) {
            Canvas(modifier = Modifier.size(16.dp)) {
                val w = size.width; val h = size.height
                val tint = Color.White
                if (playing) {
                    drawLine(tint, Offset(w * 0.3f, h * 0.1f), Offset(w * 0.3f, h * 0.9f), strokeWidth = w * 0.16f, cap = StrokeCap.Round)
                    drawLine(tint, Offset(w * 0.7f, h * 0.1f), Offset(w * 0.7f, h * 0.9f), strokeWidth = w * 0.16f, cap = StrokeCap.Round)
                } else {
                    val p = Path().apply {
                        moveTo(w * 0.2f, h * 0.08f)
                        lineTo(w * 0.92f, h * 0.5f)
                        lineTo(w * 0.2f, h * 0.92f)
                        close()
                    }
                    drawPath(p, tint)
                }
            }
        }
    }
}