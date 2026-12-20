package com.wpaudio.ui

import android.content.Context
import android.content.Intent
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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import com.wpaudio.AudioStreamService
import com.wpaudio.LinkSnapshot
import com.wpaudio.LinkStatus
import com.wpaudio.Track
import com.wpaudio.data.Settings
import com.wpaudio.net.Discovery
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Glassmorphic settings drawer: every connection control lives here — Connect /
 * Disconnect, PC discovery, and the full preferences panel — so the main screen
 * stays decluttered behind the album-art backdrop.
 */
@Composable
fun SettingsDrawer(
    settings: Settings,
    link: LinkSnapshot,
    track: Track,
    onSettingsChanged: (Settings) -> Unit,
    ctx: Context,
    scope: CoroutineScope,
    onDiscover: (List<Discovery.HostInfo>) -> Unit,
    onPickBackground: () -> Unit,
    sessionLabel: String = "",
    onSignIn: (() -> Unit)? = null,
    onImportSession: (() -> Unit)? = null,
    onClose: () -> Unit
) {
    var discovering by remember { mutableStateOf(false) }
    val connected = link.status == LinkStatus.CONNECTED

    // Dim scrim so the glass panel reads as a layer above the album-art backdrop.
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xAA000000))
            .clickable { onClose() }
            .padding(16.dp),
        contentAlignment = Alignment.BottomCenter
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 640.dp)
                .verticalScroll(rememberScrollState())
                .clip(RoundedCornerShape(28.dp))
                // Semi-transparent dark glass fill with a faint neon tint.
                .background(
                    Brush.linearGradient(
                        listOf(Color(0xE61A0B2E), Color(0xD9120620), Color(0xCC0A0314))
                    )
                )
                // Glowing neon border: pink at the top fading into purple.
                .border(
                    1.dp,
                    Brush.linearGradient(listOf(Color(0x99FF007F), Color(0x669D00FF))),
                    RoundedCornerShape(28.dp)
                )
                .padding(18.dp)
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    "V audio settings",
                    fontSize = 16.sp,
                    fontWeight = FontWeight.Bold,
                    color = Color(0xFF9D00FF)
                )
                Spacer(Modifier.weight(1f))
                GlassPill("Close") { onClose() }
            }
            Spacer(Modifier.height(12.dp))

            // Source mode: play locally on this phone (hidden YouTube Music
            // engine) or stream from the PC over Wi-Fi.
            Text(
                text = "Source",
                fontSize = 12.sp,
                color = Color.White.copy(alpha = 0.62f)
            )
            Spacer(Modifier.height(6.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                ModePill(
                    label = "This phone",
                    selected = settings.sourceMode == "local"
                ) {
                    onSettingsChanged(settings.copy(sourceMode = "local"))
                }
                ModePill(
                    label = "PC",
                    selected = settings.sourceMode != "local"
                ) {
                    onSettingsChanged(settings.copy(sourceMode = "pc"))
                }
            }
            Spacer(Modifier.height(14.dp))

            // YouTube Music account (local engine only): a sign-in entry point
            // that always exists, independent of the session probe.
            if (settings.sourceMode == "local" && onSignIn != null) {
                Text(
                    text = "YouTube Music account",
                    fontSize = 12.sp,
                    color = Color.White.copy(alpha = 0.62f)
                )
                Spacer(Modifier.height(6.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Text(
                        text = sessionLabel.ifBlank { "Unknown sign-in state" },
                        fontSize = 12.sp,
                        color = Color.White.copy(alpha = 0.7f),
                        modifier = Modifier.weight(1f)
                    )
                    GlassActionButton(
                        modifier = Modifier.weight(1f),
                        label = "Sign in / account",
                        enabled = true,
                        accent = Color(0x33FF007F)
                    ) {
                        onSignIn()
                    }
                }
                if (onImportSession != null) {
                    Spacer(Modifier.height(8.dp))
                    GlassActionButton(
                        modifier = Modifier.fillMaxWidth(),
                        label = "Import session from PC",
                        enabled = true,
                        accent = Color(0x339D00FF)
                    ) {
                        onImportSession()
                    }
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "Google blocks sign-in inside apps, so this borrows the session exported from your PC.",
                        fontSize = 11.sp,
                        color = Color.White.copy(alpha = 0.5f)
                    )
                }
                Spacer(Modifier.height(14.dp))
            }

            // Backgrounds (the desktop app's backgrounds feature, phone form):
            // dynamic album art, a gallery image, or flat dark.
            Text(
                text = "Backgrounds",
                fontSize = 12.sp,
                color = Color.White.copy(alpha = 0.62f)
            )
            Spacer(Modifier.height(6.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                ModePill(
                    label = "Album art",
                    selected = settings.backgroundMode == "art"
                ) {
                    onSettingsChanged(settings.copy(backgroundMode = "art"))
                }
                ModePill(
                    label = "Custom image",
                    selected = settings.backgroundMode == "custom"
                ) {
                    onSettingsChanged(settings.copy(backgroundMode = "custom"))
                }
                ModePill(
                    label = "None",
                    selected = settings.backgroundMode == "none"
                ) {
                    onSettingsChanged(settings.copy(backgroundMode = "none"))
                }
            }
            Spacer(Modifier.height(8.dp))
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (settings.customBackgroundUri.isNotBlank()) {
                    coil.compose.AsyncImage(
                        model = settings.customBackgroundUri,
                        contentDescription = "Custom background",
                        modifier = Modifier
                            .size(48.dp)
                            .clip(RoundedCornerShape(12.dp))
                    )
                    Spacer(Modifier.width(10.dp))
                }
                GlassActionButton(
                    modifier = Modifier.weight(1f),
                    label = if (settings.customBackgroundUri.isBlank()) "Pick an image" else "Change image",
                    enabled = true,
                    accent = Color(0x339D00FF)
                ) {
                    onPickBackground()
                }
            }
            Spacer(Modifier.height(14.dp))

            // Connection controls: discover the PC, then connect or disconnect.
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                GlassActionButton(
                    modifier = Modifier.weight(1f),
                    label = if (discovering) "Searching…" else "Discover PC",
                    enabled = !discovering && !connected,
                    accent = Color(0x339D00FF)
                ) {
                    discovering = true
                    scope.launch {
                        val hosts = withContext(Dispatchers.IO) { Discovery.discoverOnce() }
                        discovering = false
                        onDiscover(hosts)
                    }
                }
                GlassActionButton(
                    modifier = Modifier.weight(1f),
                    label = if (connected) "Disconnect" else "Connect",
                    enabled = connected || settings.hostIp.isNotBlank(),
                    accent = if (connected) Color(0x33F87171) else Color(0x33FF007F)
                ) {
                    if (connected) {
                        ctx.stopService(Intent(ctx, AudioStreamService::class.java))
                    } else {
                        // The service reads settings from DataStore, so persist
                        // first, then hand it the start command.
                        scope.launch {
                            // Settings are already saved by the caller on change;
                            // give DataStore a beat, then start the stream.
                            ContextCompat.startForegroundService(
                                ctx, Intent(ctx, AudioStreamService::class.java)
                            )
                        }
                    }
                }
            }
            Spacer(Modifier.height(6.dp))
            Text(
                text = when {
                    connected -> "Streaming from ${link.hostIp}:${link.hostPort}"
                    link.status == LinkStatus.CONNECTING -> "Handshaking with ${link.hostIp}…"
                    link.lastError.isNotBlank() -> link.lastError
                    settings.hostIp.isBlank() -> "Discover the PC or enter its IP below"
                    else -> "Ready to connect to ${settings.hostIp}:${settings.hostPort}"
                },
                fontSize = 12.sp,
                color = Color.White.copy(alpha = 0.62f)
            )
            Spacer(Modifier.height(14.dp))

            // The full preferences panel (network, buffer, routing, sample rate, gain).
            SettingsScreen(settings = settings, onSettingsChanged = onSettingsChanged)
        }
    }
}

/** Selectable pill for the source-mode toggle (This phone / PC). */
@Composable
private fun ModePill(label: String, selected: Boolean, onClick: () -> Unit) {
    val shape = RoundedCornerShape(50)
    Box(
        modifier = Modifier
            .clip(shape)
            .background(
                if (selected)
                    Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x339D00FF)))
                else
                    Brush.linearGradient(listOf(Color(0x22FFFFFF), Color(0x11FFFFFF)))
            )
            .border(1.dp, if (selected) Color(0x99FF007F) else Color(0x3DFFFFFF), shape)
            .clickable { onClick() }
            .padding(horizontal = 18.dp, vertical = 9.dp)
    ) {
        Text(
            text = label,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            color = if (selected) Color.White else Color.White.copy(alpha = 0.7f)
        )
    }
}

/** Small glass pill button (used for Close). */
@Composable
private fun GlassPill(label: String, onClick: () -> Unit) {
    val shape = RoundedCornerShape(50)
    Text(
        text = label,
        fontSize = 13.sp,
        fontWeight = FontWeight.SemiBold,
        color = Color.White.copy(alpha = 0.85f),
        modifier = Modifier
            .clip(shape)
            .background(Brush.linearGradient(listOf(Color(0x22FFFFFF), Color(0x11FFFFFF))))
            .border(1.dp, Color(0x3DFFFFFF), shape)
            .clickable { onClick() }
            .padding(horizontal = 14.dp, vertical = 7.dp)
    )
}

/** Chunky glass action button with a neon-tinted glow border. */
@Composable
private fun GlassActionButton(
    modifier: Modifier = Modifier,
    label: String,
    enabled: Boolean,
    accent: Color,
    onClick: () -> Unit
) {
    val shape = RoundedCornerShape(18.dp)
    Box(
        modifier = modifier
            .clip(shape)
            .background(Brush.linearGradient(listOf(accent, Color(0x14FFFFFF))))
            .border(1.dp, accent.copy(alpha = 0.55f), shape)
            .clickable(enabled = enabled) { onClick() }
            .padding(vertical = 12.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text = label,
            fontSize = 14.sp,
            fontWeight = FontWeight.Bold,
            color = if (enabled) Color.White else Color.White.copy(alpha = 0.35f)
        )
    }
}