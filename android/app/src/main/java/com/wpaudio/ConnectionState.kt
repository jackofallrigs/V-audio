package com.wpaudio

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Single source of truth for the streaming session, shared between
 * AudioStreamService (the only writer) and the UI (the only reader).
 *
 * The service is started with startForegroundService() and is never bound, so the
 * Activity has no handle on it — that is why the screen used to look identical
 * whether the stream was up or down. A process-wide StateFlow bridges that gap and
 * recomposes the Compose tree the moment the session changes.
 */
enum class LinkStatus { DISCONNECTED, CONNECTING, CONNECTED }

data class LinkSnapshot(
    val status: LinkStatus = LinkStatus.DISCONNECTED,
    val hostIp: String = "",
    val hostPort: Int = 0,
    val lastError: String = "",
)

object ConnectionState {

    private val _snapshot = MutableStateFlow(LinkSnapshot())
    val snapshot: StateFlow<LinkSnapshot> = _snapshot.asStateFlow()

    fun connecting(hostIp: String, hostPort: Int) {
        _snapshot.value = LinkSnapshot(LinkStatus.CONNECTING, hostIp, hostPort)
    }

    fun connected(hostIp: String, hostPort: Int) {
        _snapshot.value = LinkSnapshot(LinkStatus.CONNECTED, hostIp, hostPort)
    }

    /** Terminal state after a failure; keeps the reason so the UI can show it. */
    fun failed(hostIp: String, hostPort: Int, reason: String) {
        _snapshot.value = LinkSnapshot(LinkStatus.DISCONNECTED, hostIp, hostPort, reason)
    }

    fun idle() {
        _snapshot.value = LinkSnapshot(LinkStatus.DISCONNECTED, _snapshot.value.hostIp, _snapshot.value.hostPort)
    }
}
