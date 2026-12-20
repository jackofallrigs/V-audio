package com.wpaudio.net

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.util.Log
import java.util.concurrent.CopyOnWriteArrayList

/**
 * mDNS discovery of the V audio host (PROTOCOL section 6): browse
 * _wpaudio._tcp.local., resolve each hit to an IP and control port, and
 * report the accumulated list. Complements the legacy UDP broadcast in
 * Discovery.kt, which stays as the fallback for networks that block
 * multicast.
 *
 * Browse while the settings UI is open; call Session.stop() when it closes
 * so the radio is not kept awake for nothing.
 */
object NsdDiscovery {

    private const val TAG = "NsdDiscovery"
    private const val SERVICE_TYPE = "_wpaudio._tcp."
    private const val DEFAULT_STREAM_PORT = 9500

    /** A running browse session; stop() it when the UI that started it goes away. */
    class Session(
        private val nsd: NsdManager,
        private val listener: NsdManager.DiscoveryListener
    ) {
        fun stop() {
            runCatching { nsd.stopServiceDiscovery(listener) }
        }
    }

    /**
     * Start browsing. onUpdate receives the full de-duplicated host list each
     * time a new host resolves. Returns null when the NSD service is
     * unavailable; callers then just keep the broadcast/manual paths.
     */
    fun browse(context: Context, onUpdate: (List<Discovery.HostInfo>) -> Unit): Session? {
        val nsd = context.getSystemService(Context.NSD_SERVICE) as? NsdManager ?: return null
        val found = CopyOnWriteArrayList<Discovery.HostInfo>()
        val resolving = CopyOnWriteArrayList<String>()

        val listener = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(regType: String) {
                Log.d(TAG, "browsing $regType")
            }

            override fun onDiscoveryStopped(regType: String) {
                Log.d(TAG, "browsing stopped")
            }

            override fun onServiceLost(service: NsdServiceInfo) {
                // Host went away: drop it so a stale IP stops being offered.
                val name = service.serviceName ?: return
                if (found.removeAll { it.name == name }) {
                    onUpdate(found.toList())
                }
            }

            override fun onStartDiscoveryFailed(regType: String, errorCode: Int) {
                Log.w(TAG, "browse failed ($errorCode); broadcast discovery still works")
                runCatching { nsd.stopServiceDiscovery(this) }
            }

            override fun onStopDiscoveryFailed(regType: String, errorCode: Int) {
                Log.w(TAG, "stop failed ($errorCode)")
            }

            override fun onServiceFound(service: NsdServiceInfo) {
                val name = service.serviceName ?: return
                if (!resolving.add(name)) return // already resolving this one
                runCatching {
                    nsd.resolveService(service, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(info: NsdServiceInfo, errorCode: Int) {
                            resolving.remove(name)
                            Log.w(TAG, "resolve failed for $name ($errorCode)")
                        }

                        override fun onServiceResolved(info: NsdServiceInfo) {
                            resolving.remove(name)
                            val ip = info.host?.hostAddress ?: return
                            val host = Discovery.HostInfo(
                                name = info.serviceName ?: name,
                                ip = ip,
                                streamPort = DEFAULT_STREAM_PORT,
                                controlPort = info.port
                            )
                            if (found.none { it.ip == ip && it.controlPort == host.controlPort }) {
                                found.add(host)
                                onUpdate(found.toList())
                            }
                        }
                    })
                }.onFailure { resolving.remove(name) }
            }
        }

        return try {
            // The second argument of this overload is the protocol, not flags:
            // passing 0 throws IllegalArgumentException("Unsupported protocol").
            nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener)
            Session(nsd, listener)
        } catch (e: Exception) {
            // Any NSD failure degrades gracefully: broadcast discovery and
            // manual IP entry still work, so never crash the app over this.
            Log.w(TAG, "discoverServices failed; falling back to broadcast", e)
            null
        }
    }
}