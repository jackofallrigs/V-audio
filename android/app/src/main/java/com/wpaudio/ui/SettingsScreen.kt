package com.wpaudio.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wpaudio.dsp.ChannelMode
import com.wpaudio.data.Settings

/**
 * Settings card (glass panel).
 * All preferences persist via DataStore and are picked up on the next connect.
 */
@Composable
fun SettingsScreen(
    settings: Settings,
    onSettingsChanged: (Settings) -> Unit,
    modifier: Modifier = Modifier
) {
    GlassCard(modifier = modifier) {
        Column(
            modifier = Modifier.padding(4.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            // Wi-Fi & Network Settings
            SectionTitle("Wi-Fi & Network")
            Text("Host IP", fontSize = 12.sp, color = Color.White.copy(alpha = 0.7f))
            GlassField(
                value = settings.hostIp,
                placeholder = "192.168.1.20",
                onValueChange = { v -> onSettingsChanged(settings.copy(hostIp = v.trim())) }
            )
            Text("Host Port (TCP control)", fontSize = 12.sp, color = Color.White.copy(alpha = 0.7f))
            GlassField(
                value = settings.hostPort.toString(),
                placeholder = "9100",
                onValueChange = { v -> onSettingsChanged(settings.copy(hostPort = v.filter { it.isDigit() }.toIntOrNull() ?: settings.hostPort)) }
            )
            Text("Buffer / Delay: ${settings.jitterMs} ms", fontSize = 12.sp, color = Color.White.copy(alpha = 0.7f))
            Slider(
                value = settings.jitterMs.toFloat(),
                onValueChange = { v -> onSettingsChanged(settings.copy(jitterMs = v.toInt())) },
                valueRange = 20f..1000f,
                steps = 48
            )
            Text(
                "More buffer = fewer dropouts, more lag behind the PC.",
                fontSize = 11.sp,
                color = Color.White.copy(alpha = 0.45f)
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text("Auto-Reconnect", fontSize = 13.sp, color = Color.White)
                Switch(checked = settings.autoReconnect, onCheckedChange = { v ->
                    onSettingsChanged(settings.copy(autoReconnect = v))
                })
            }

            // Audio & Channel Settings
            SectionTitle("Audio & Channels")
            Text("Channel Routing", fontSize = 12.sp, color = Color.White.copy(alpha = 0.7f))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                ChannelMode.entries.forEach { mode ->
                    Pill(
                        text = mode.key.replaceFirstChar { it.uppercase() },
                        selected = settings.routing == mode.key,
                        onClick = { onSettingsChanged(settings.copy(routing = mode.key)) }
                    )
                }
            }
            Text("Sample Rate", fontSize = 12.sp, color = Color.White.copy(alpha = 0.7f))
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf(44100, 48000).forEach { rate ->
                    Pill(
                        text = if (rate == 44100) "44.1 kHz" else "48 kHz",
                        selected = settings.sampleRate == rate,
                        onClick = { onSettingsChanged(settings.copy(sampleRate = rate)) }
                    )
                }
            }
            Text("Gain Boost: %+.1f dB".format(settings.gainDb), fontSize = 12.sp, color = Color.White.copy(alpha = 0.7f))
            Slider(
                value = settings.gainDb,
                onValueChange = { v -> onSettingsChanged(settings.copy(gainDb = v)) },
                valueRange = 0f..12f
            )
        }
    }
}

@Composable
private fun SectionTitle(text: String) {
    Text(text, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, color = Color.White)
}

@Composable
private fun GlassField(
    value: String,
    placeholder: String,
    onValueChange: (String) -> Unit
) {
    TextField(
        value = value,
        onValueChange = onValueChange,
        placeholder = { Text(placeholder, color = Color.White.copy(alpha = 0.35f)) },
        singleLine = true,
        modifier = Modifier.fillMaxWidth(),
        colors = TextFieldDefaults.colors(
            focusedContainerColor = Color(0x22FFFFFF),
            unfocusedContainerColor = Color(0x18FFFFFF),
            focusedTextColor = Color.White,
            unfocusedTextColor = Color.White
        )
    )
}

@Composable
private fun Pill(text: String, selected: Boolean, onClick: () -> Unit) {
    Text(
        text = text,
        fontSize = 12.sp,
        color = if (selected) Color.White else Color.White.copy(alpha = 0.6f),
        modifier = Modifier
            .background(
                if (selected) Color(0x55FFFFFF) else Color(0x1AFFFFFF),
                RoundedCornerShape(50)
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp)
    )
}
