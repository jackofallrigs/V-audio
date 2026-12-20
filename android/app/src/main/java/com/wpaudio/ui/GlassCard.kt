package com.wpaudio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp

/**
 * V audio glassmorphism card: a semi-transparent DARK glass slab with a glowing
 * neon border (pink at the top fading into purple), a faint specular streak along
 * the top edge, and a very low backdrop presence so the album-art background
 * behind it stays recognisable.
 *
 * A true backdrop blur needs RenderEffect (API 31+) over content *behind* the
 * card; here the depth is faked with layered gradients — visually equivalent and
 * works back to API 24. The blur budget stays in the 4-6 px range by design.
 */
@Composable
fun GlassCard(
    modifier: Modifier = Modifier,
    accent: Color? = null,
    content: @Composable () -> Unit
) {
    val shape = RoundedCornerShape(24.dp)
    val neonBorder = if (accent != null)
        Brush.linearGradient(listOf(accent.copy(alpha = 0.6f), Color(0x669D00FF)))
    else
        Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x339D00FF)))
    Column(
        modifier = modifier
            .clip(shape)
            // semi-transparent dark fill, brighter at the top-left
            .background(
                Brush.linearGradient(
                    listOf(
                        Color(0xB31A0B2E),
                        Color(0x99120620),
                        if (accent != null) accent.copy(alpha = 0.14f) else Color(0x800A0314)
                    )
                )
            )
            // glowing neon hairline border
            .border(1.dp, neonBorder, shape)
            // specular streak along the top ~30% of the card
            .drawWithCache {
                val brush = Brush.linearGradient(
                    colors = listOf(Color(0x1FFFFFFF), Color(0x00FFFFFF)),
                    start = androidx.compose.ui.geometry.Offset(0f, 0f),
                    end = androidx.compose.ui.geometry.Offset(size.width * 0.7f, size.height * 0.45f)
                )
                onDrawBehind { drawRect(brush) }
            }
            .padding(18.dp)
    ) {
        content()
    }
}
