package ai.opencode.desk.net

import java.net.Socket
import java.security.KeyStore
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLEngine
import javax.net.ssl.SSLSession
import javax.net.ssl.SSLSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509ExtendedTrustManager
import javax.net.ssl.X509TrustManager
import okhttp3.OkHttpClient
import okhttp3.internal.tls.OkHostnameVerifier

// The Mac's LAN front (packages/es-android/src/lan-front.ts) has a self-signed key. A host
// paired over the local network is trusted by that key alone: base64 SHA-256 of the
// certificate (DER), learned from the QR code or at pairing, kept per host:port. Every other
// host keeps the system's normal certificate checks.
object KeyPin {
    fun of(cert: X509Certificate): String = java.util.Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256").digest(cert.encoded))
    fun hostPort(origin: String): String? = java.net.URI(origin.trim()).let { u ->
        val host = u.host ?: return null
        val port = if (u.port > 0) u.port else if (u.scheme == "https") 443 else 80
        "${host.lowercase()}:$port"
    }
}

class LanTrust(private val pinFor: (String) -> String?) : X509ExtendedTrustManager() {
    private val system: X509TrustManager = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        .apply { init(null as KeyStore?) }.trustManagers.filterIsInstance<X509TrustManager>().first()

    /** Set when a pinned host showed another key: the caller says "a different key", not a network error. */
    @Volatile var lastRefused: String? = null

    private fun pinned(chain: Array<X509Certificate>, host: String?, port: Int): Boolean {
        val pin = host?.let { pinFor("${it.lowercase()}:$port") } ?: return false
        if (chain.isEmpty() || KeyPin.of(chain[0]) != pin) { lastRefused = "$host:$port"; throw CertificateException("untrusted key at $host:$port") }
        return true
    }

    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, socket: Socket?) {
        val session = (socket as? SSLSocket)?.handshakeSession
        if (pinned(chain, session?.peerHost, session?.peerPort ?: -1)) return
        (system as? X509ExtendedTrustManager)?.checkServerTrusted(chain, authType, socket) ?: system.checkServerTrusted(chain, authType)
    }
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, engine: SSLEngine?) {
        if (pinned(chain, engine?.peerHost, engine?.peerPort ?: -1)) return
        (system as? X509ExtendedTrustManager)?.checkServerTrusted(chain, authType, engine) ?: system.checkServerTrusted(chain, authType)
    }
    // No socket: no host to look a pin up by, so only the system's checks apply.
    override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) = system.checkServerTrusted(chain, authType)
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String, socket: Socket?) = system.checkClientTrusted(chain, authType)
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String, engine: SSLEngine?) = system.checkClientTrusted(chain, authType)
    override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = system.checkClientTrusted(chain, authType)
    override fun getAcceptedIssuers(): Array<X509Certificate> = system.acceptedIssuers

    // The pin stands in for the name check: the front's certificate names ygnium.local, but
    // the key is what was agreed, whatever address reached it.
    val hostnames = HostnameVerifier { host, session: SSLSession ->
        pinFor("${host.lowercase()}:${session.peerPort}") != null || OkHostnameVerifier.verify(host, session)
    }

    fun install(builder: OkHttpClient.Builder): OkHttpClient.Builder {
        val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf(this@LanTrust), null) }
        return builder.sslSocketFactory(context.socketFactory, this).hostnameVerifier(hostnames)
    }

    companion object {
        /** Trust on first use, for a typed code only: whatever key answers is recorded, and the proof binds it. */
        fun learn(client: OkHttpClient, origin: String): String {
            var seen: String? = null
            val recorder = object : X509ExtendedTrustManager() {
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, socket: Socket?) { seen = chain.firstOrNull()?.let(KeyPin::of) }
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String, engine: SSLEngine?) { seen = chain.firstOrNull()?.let(KeyPin::of) }
                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) { seen = chain.firstOrNull()?.let(KeyPin::of) }
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String, socket: Socket?) = throw CertificateException()
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String, engine: SSLEngine?) = throw CertificateException()
                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) = throw CertificateException()
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
            }
            val context = SSLContext.getInstance("TLS").apply { init(null, arrayOf(recorder), null) }
            // No cookie jar, no token: nothing rides this look.
            val look = OkHttpClient.Builder().sslSocketFactory(context.socketFactory, recorder).hostnameVerifier { _, _ -> true }
                .connectTimeout(4, java.util.concurrent.TimeUnit.SECONDS).readTimeout(4, java.util.concurrent.TimeUnit.SECONDS)
                .eventListenerFactory(client.eventListenerFactory).build()
            val error = runCatching { look.newCall(okhttp3.Request.Builder().url(origin.trimEnd('/') + "/__es/health").build()).execute().close() }.exceptionOrNull()
            return seen ?: throw ((error as? java.io.IOException) ?: java.io.IOException(error?.message ?: "$origin showed no certificate"))
        }
    }
}
