package com.wpaudio.net

import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import org.json.JSONObject

/**
 * UDP broadcast discovery: send a "discover" query to 255.255.255.255:5200
 * and collect unicast "host_info" / "announce" replies from the PC host.
 * Manual IP entry remains available as a fallback.
 */
object Discovery {

    const val DISCOVERY_PORT = 5200
    private const val LISTEN_TIMEOUT_MS = 4000

    data class HostInfo(val name: String, val ip: String, val streamPort: Int, val controlPort: Int)

    /** Broadcast one query and listen for replies for a bounded window. */
    fun discoverOnce(timeoutMs: Int = LISTEN_TIMEOUT_MS): List<HostInfo> {
        val hosts = mutableListOf<HostInfo>()
        DatagramSocket().use { socket ->
            socket.broadcast = true
            socket.soTimeout = timeoutMs

            // 255.255.255.255 is dropped by some phone radios, so also send a
            // directed broadcast on every IPv4 interface we can find.
            val query = JSONObject().put("msg", "discover")
            val payload = query.toString().toByteArray()
            for (target in broadcastTargets()) {
                try {
                    socket.send(DatagramPacket(payload, payload.size, InetAddress.getByName(target), DISCOVERY_PORT))
                } catch (_: Exception) {
                    // An interface may be down or unreachable; keep trying the others.
                }
            }

            val deadline = System.currentTimeMillis() + timeoutMs.toLong()
            while (System.currentTimeMillis() < deadline) {
                val buf = ByteArray(2048)
                val packet = DatagramPacket(buf, buf.size)
                try {
                    socket.receive(packet)
                } catch (e: java.net.SocketTimeoutException) {
                    break
                } catch (e: java.io.IOException) {
                    break
                }
                val reply = runCatching { JSONObject(String(buf, 0, packet.length)) }.getOrNull() ?: continue
                when (reply.opt("msg") as? String) {
                    "host_info", "announce" -> {
                        val name = reply.optString("host", "")
                        // The announce payload carries the host's LAN IP; fall back to the packet source.
                        val ip = reply.optString("ip", "").ifBlank { packet.address.hostAddress ?: "" }
                        val streamPort = reply.optInt("stream_port", 9500)
                        val controlPort = reply.optInt("control_port", 9100)
                        if (ip.isNotBlank() && hosts.none { it.ip == ip }) {
                            hosts.add(HostInfo(name, ip, streamPort, controlPort))
                        }
                    }
                }
            }
        }
        return hosts
    }

    /** Limited broadcast plus one directed broadcast per IPv4 interface. */
    private fun broadcastTargets(): List<String> {
        val targets = LinkedHashSet<String>()
        targets.add("255.255.255.255")
        try {
            for (ni in NetworkInterface.getNetworkInterfaces()) {
                if (!ni.isUp || ni.isLoopback) continue
                for (param in ni.interfaceAddresses) {
                    val addr = param.address as? java.net.Inet4Address ?: continue
                    if (addr.isLinkLocalAddress) continue
                    // getNetwork() is not exposed on every Android API level, so
                    // derive the directed broadcast as address | ~netmask.
                    val mask = param.networkPrefixLength.toInt()
                    if (mask <= 0 || mask > 32) continue
                    val bytes = addr.address
                    val hostBits = 32 - mask
                    val bcast = ByteArray(4)
                    for (i in 0..3) {
                        val shift = (3 - i) * 8
                        val maskForByte = if (hostBits >= shift + 8) 0xFF
                                          else if (hostBits <= shift) 0x00
                                          else (0xFF ushr (shift + 8 - hostBits)) and 0xFF
                        bcast[i] = ((bytes[i].toInt() and 0xFF) or maskForByte).toByte()
                    }
                    targets.add(bcast.joinToString(".") { (it.toInt() and 0xFF).toString() })
                }
            }
        } catch (_: Exception) {
            // Fall back to the limited broadcast address only.
        }
        return targets.toList()
    }
}
