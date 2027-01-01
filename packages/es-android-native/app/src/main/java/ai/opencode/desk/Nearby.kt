package ai.opencode.desk

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import androidx.compose.runtime.mutableStateListOf

// Macs with a pairing window open: `sheep-pair` advertises _esheep._tcp with TXT host, label
// and lan (the front's https address) while its window is open, and stops after pairing.
data class NearbyMac(val host: String, val label: String, val lan: String)

class Nearby(context: Context) {
    private val nsd = context.getSystemService(Context.NSD_SERVICE) as NsdManager
    val macs = mutableStateListOf<NearbyMac>()
    private val names = HashMap<String, NearbyMac>()
    private var listener: NsdManager.DiscoveryListener? = null
    private val main = android.os.Handler(android.os.Looper.getMainLooper())

    fun start() {
        if (listener != null) return
        val l = object : NsdManager.DiscoveryListener {
            override fun onDiscoveryStarted(serviceType: String) {}
            override fun onDiscoveryStopped(serviceType: String) {}
            override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) { listener = null }
            override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
            override fun onServiceFound(info: NsdServiceInfo) = resolve(info)
            override fun onServiceLost(info: NsdServiceInfo) {
                main.post { names.remove(info.serviceName)?.let { gone -> if (names.values.none { it == gone }) macs.remove(gone) } }
            }
        }
        listener = l
        runCatching { nsd.discoverServices("_esheep._tcp", NsdManager.PROTOCOL_DNS_SD, l) }.onFailure { listener = null }
    }

    fun stop() { listener?.let { runCatching { nsd.stopServiceDiscovery(it) } }; listener = null }

    @Suppress("DEPRECATION")
    private fun resolve(info: NsdServiceInfo) {
        runCatching {
            nsd.resolveService(info, object : NsdManager.ResolveListener {
                override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
                    // One resolve at a time on older Androids: try again shortly.
                    if (errorCode == NsdManager.FAILURE_ALREADY_ACTIVE) main.postDelayed({ resolve(info) }, 500)
                }
                override fun onServiceResolved(resolved: NsdServiceInfo) {
                    val txt = resolved.attributes.mapValues { (_, v) -> v?.toString(Charsets.UTF_8).orEmpty() }
                    val lan = txt["lan"]?.takeIf { it.startsWith("https://") } ?: return
                    val mac = NearbyMac(txt["host"].orEmpty(), txt["label"]?.ifBlank { null } ?: txt["host"].orEmpty().ifBlank { resolved.serviceName }, lan)
                    main.post { names[info.serviceName] = mac; if (mac !in macs) macs.add(mac) }
                }
            })
        }
    }
}
