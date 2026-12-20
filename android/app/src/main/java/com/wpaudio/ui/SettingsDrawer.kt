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
import androidx.compose.runtime.DisposableEffect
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
import com.wpaudio.data.Settings
import com.wpaudio.net.Discovery
import com.wpaudio.net.NsdDiscovery
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Glassmorphic settings drawer, now organized as categorized tabs (Phase 5):
 * Source / Connection / Audio / Appearance. Every control that existed in the
 * old flat panel is preserved — it is simply grouped so each tab stays focused
 * and fits without scrolling. Connect / Disconnect and PC discovery live on the
 * Connection tab alongside the host IP / port / auto-reconnect preferences.
 */

private val SettingsTabs = listOf(
    "source" to "Source",
    "connection" to "Connection",
    "audio" to "Audio",
    "appearance" to "Appearance"
)

@Composable
fun SettingsDrawer(
    settings: Settings,
    link: LinkSnapshot,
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
    var selectedTab by remember { mutableStateOf("source") }
    val connected = link.status == LinkStatus.CONNECTED

    // mDNS (PROTOCOL section 6): browse _wpaudio._tcp while the drawer is open
    // so hosts appear without typing an IP. Stopped when the drawer closes.
    var mdnsHosts by remember { mutableStateOf<List<Discovery.HostInfo>>(emptyList()) }
    DisposableEffect(ctx) {
        val session = NsdDiscovery.browse(ctx) { hosts -> mdnsHosts = hosts }
        onDispose { session?.stop() }
    }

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

            // Categorized tab bar: Source / Connection / Audio / Appearance.
            SettingsTabBar(selected = selectedTab, onSelect = { selectedTab = it })
            Spacer(Modifier.height(16.dp))

            when (selectedTab) {
                "source" -> SourceTab(
                    settings = settings,
                    onSettingsChanged = onSettingsChanged,
                    sessionLabel = sessionLabel,
                    onSignIn = onSignIn,
                    onImportSession = onImportSession
                )
                "connection" -> ConnectionTab(
                    settings = settings,
                    link = link,
                    connected = connected,
                    discovering = discovering,
                    mdnsHosts = mdnsHosts,
                    onSelectHost = { host -> onDiscover(listOf(host)) },
                    onDiscoverClick = {
                        discovering = true
                        scope.launch {
                            val hosts = withContext(Dispatchers.IO) { Discovery.discoverOnce() }
                            discovering = false
                            // mDNS hosts first: they are the happy path; the
                            // broadcast sweep fills in anything mDNS missed.
                            onDiscover((mdnsHosts + hosts).distinctBy { it.ip })
                        }
                    },
                    onConnectClick = {
                        if (connected) {
                            ctx.stopService(Intent(ctx, AudioStreamService::class.java))
                        } else {
                            // The service reads settings from DataStore, so persist
                            // first, then hand it the start command.
                            scope.launch {
                                ContextCompat.startForegroundService(
                                    ctx, Intent(ctx, AudioStreamService::class.java)
                                )
                            }
                        }
                    },
                    onSettingsChanged = onSettingsChanged
                )
                "audio" -> AudioSettings(settings = settings, onSettingsChanged = onSettingsChanged)
                "appearance" -> AppearanceTab(
                    settings = settings,
                    onSettingsChanged = onSettingsChanged,
                    onPickBackground = onPickBackground
                )
            }
        }
    }
}

/** Segmented pill tab bar for the settings categories. */
@Composable
private fun SettingsTabBar(selected: String, onSelect: (String) -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        SettingsTabs.forEach { (key, label) ->
            val isSel = selected == key
            val shape = RoundedCornerShape(50)
            Box(
                modifier = Modifier
                    .weight(1f)
                    .clip(shape)
                    .background(
                        if (isSel)
                            Brush.linearGradient(listOf(Color(0x66FF007F), Color(0x339D00FF)))
                        else
                            Brush.linearGradient(listOf(Color(0x22FFFFFF), Color(0x11FFFFFF)))
                    )
                    .border(1.dp, if (isSel) Color(0x99FF007F) else Color(0x3DFFFFFF), shape)
                    .clickable { onSelect(key) }
                    .padding(vertical = 9.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = label,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = if (isSel) Color.White else Color.White.copy(alpha = 0.7f)
                )
            }
        }
    }
}

/** Small section caption used inside a tab. */
@Composable
private fun TabCaption(text: String) {
    Text(
        text = text,
        fontSize = 12.sp,
        color = Color.White.copy(alpha = 0.62f)
    )
}

/** Source tab: where the music comes from + the local YouTube Music account. */
@Composable
private fun SourceTab(
    settings: Settings,
    onSettingsChanged: (Settings) -> Unit,
    sessionLabel: String,
    onSignIn: (() -> Unit)?,
    onImportSession: (() -> Unit)?
) {
    Column {
        TabCaption("Play from")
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

        // YouTube Music account (local engine only): a sign-in entry point that
        // always exists, independent of the session probe.
        if (settings.sourceMode == "local" && onSignIn != null) {
            Spacer(Modifier.height(16.dp))
            TabCaption("YouTube Music account")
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
                    text = "Google blocks sign-in inside apps, so this pulls the YouTube Music session off your PC over the wireless hub.",
                    fontSize = 11.sp,
                    color = Color.White.copy(alpha = 0.5f)
                )
            }
        }
    }
}

/** Connection tab: discover / connect, live status, and host preferences. */
@Composable
private fun ConnectionTab(
    settings: Settings,
    link: LinkSnapshot,
    connected: Boolean,
    discovering: Boolean,
    mdnsHosts: List<Discovery.HostInfo>,
    onSelectHost: (Discovery.HostInfo) -> Unit,
    onDiscoverClick: () -> Unit,
    onConnectClick: () -> Unit,
    onSettingsChanged: (Settings) -> Unit
) {
    Column {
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
                onDiscoverClick()
            }
            GlassActionButton(
                modifier = Modifier.weight(1f),
                label = if (connected) "Disconnect" else "Connect",
                enabled = connected || settings.hostIp.isNotBlank(),
                accent = if (connected) Color(0x33F87171) else Color(0x33FF007F)
            ) {
                onConnectClick()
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
        if (mdnsHosts.isNotEmpty()) {
            Spacer(Modifier.height(14.dp))
            TabCaption("Found on the network")
            Spacer(Modifier.height(6.dp))
            mdnsHosts.forEach { host ->
                val shape = RoundedCornerShape(14.dp)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 3.dp)
                        .clip(shape)
                        .background(Brush.linearGradient(listOf(Color(0x22FFFFFF), Color(0x11FFFFFF))))
                        .border(1.dp, Color(0x3DFFFFFF), shape)
                        .clickable { onSelectHost(host) }
                        .padding(horizontal = 14.dp, vertical = 10.dp)
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(
                            text = host.name.ifBlank { host.ip },
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                            color = Color.White,
                            modifier = Modifier.weight(1f)
                        )
                        Text(
                            text = "${host.ip}:${host.controlPort}",
                            fontSize = 12.sp,
                            color = Color.White.copy(alpha = 0.62f)
                        )
                    }
                }
            }
        }
        Spacer(Modifier.height(16.dp))
        TabCaption("Host")
        Spacer(Modifier.height(8.dp))
        ConnectionSettings(settings = settings, onSettingsChanged = onSettingsChanged)
    }
}

/** Appearance tab: the app-wide backdrop (album art / custom image / none). */
@Composable
private fun AppearanceTab(
    settings: Settings,
    onSettingsChanged: (Settings) -> Unit,
    onPickBackground: () -> Unit
) {
    Column {
        TabCaption("Background")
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