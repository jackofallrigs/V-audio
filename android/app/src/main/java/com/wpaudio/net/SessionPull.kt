package com.wpaudio.net

import android.util.Log
import org.json.JSONObject
import java.net.InetSocketAddress
import java.net.Socket

/**
 * One-shot session fetch for the phone-side sign-in bridge (PROTOCOL.md §2).
 *
 * Google refuses sign-in inside embedded browsers, so the phone borrows the
 * PC's YouTube Music session instead: the host runs the desktop app's cookie
 * importer (scripts/import-login.js) against local browsers and the V app's
 * profile, then answers {"get":"session"} with {"session":{ok,cookies,...}}.
 *
 * Opens a plain control socket, asks once, closes - no handshake, no UDP, so
 * it works in local mode where no stream connection exists. Blocking: call
 * from a background thread.
 */
object SessionPull {
    private const val TAG = "wpaudio"

    class Result(val ok: Boolean, val json: JSONObject?, val error: String)

    fun pull(hostIp: String, port: Int, timeoutMs: Int = 25_000): Result {
        if (hostIp.isBlank() || port <= 0) return Result(false, null, "no PC configured")
        var socket: Socket? = null
        return try {
            socket = Socket()
            socket.connect(InetSocketAddress(hostIp, port), 4000)
            socket.soTimeout = timeoutMs
            val out = socket.getOutputStream()
            out.write("{\"get\":\"session\"}\n".toByteArray())
            out.flush()
            val line: String = socket.getInputStream().bufferedReader().readLine()
                ?: return Result(false, null, "host closed the connection")
            val session = JSONObject(line).optJSONObject("session")
                ?: return Result(false, null, "host is too old to export sessions - update pc_host")
            if (!session.optBoolean("ok", false)) {
                val detail = session.optString("detail", "")
                val error = session.optString("error", "unknown")
                return Result(false, session, if (detail.isEmpty()) error else "$error: $detail")
            }
            Result(true, session, "")
        } catch (e: Exception) {
            Log.w(TAG, "session pull from $hostIp:$port failed", e)
            Result(false, null, when (e) {
                is java.net.SocketTimeoutException -> "PC did not answer within ${timeoutMs / 1000}s"
                is java.net.ConnectException -> "cannot reach the PC at $hostIp"
                else -> "${e.javaClass.simpleName}: ${e.message ?: ""}"
            })
        } finally {
            runCatching { socket?.close() }
        }
    }
}