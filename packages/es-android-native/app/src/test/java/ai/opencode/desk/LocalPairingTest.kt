package ai.opencode.desk

import ai.opencode.desk.net.KeyPin
import ai.opencode.desk.net.LanTrust
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.File
import java.security.KeyStore
import java.security.cert.X509Certificate
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLHandshakeException

class LocalPairingTest {
    // The Mac's reference value: pairProof("abcde-fg2h3", <pin>, "device-123") in lan-front.ts.
    @Test fun proofMatchesTheMac() {
        assertEquals("2O9WW8+VMwXCpnzvvs2MfdTb/TLzBZHA9gXAoFEBnLg=", LocalPairing.proof("abcde-fg2h3", "UI0aThqf08RcCnWQrce3Sl/U5VifNu83ivAnXSQmWYQ=", "device-123"))
    }

    @Test fun normalizesTypedCodes() = assertEquals("ABCDEFG2H3", LocalPairing.normalize(" abcde-fg2h3 "))

    @Test fun parsesTheQRLink() {
        val link = LocalPairing.parse("sheep://pair?host=ygnium&lan=https%3A%2F%2Fygnium.local%3A47143&pin=UI0a%2FU5%3D&code=ABCDE-FG2H3")!!
        assertEquals(LocalPairing.Link("ygnium", "https://ygnium.local:47143", "UI0a/U5=", "ABCDE-FG2H3"), link)
        assertNull("a LAN address needs TLS", LocalPairing.parse("sheep://pair?host=y&lan=http%3A%2F%2Fygnium.local%3A47120&pin=X&code=C"))
        assertNull("and a pin", LocalPairing.parse("sheep://pair?host=y&lan=https%3A%2F%2Fygnium.local%3A47143&code=C"))
        assertNull(LocalPairing.parse("https://example.com/pair?lan=x"))
        assertNull("no code: type it instead", LocalPairing.parse("sheep://pair?host=y&lan=https%3A%2F%2Fy.local%3A47143&pin=X")!!.code)
    }

    @Test fun explainsTheFrontsAnswers() {
        assertNull(LocalPairing.explain(200, null))
        assertEquals("No pairing window is open on the Mac. Run sheep-pair there.", LocalPairing.explain(409, null))
        assertEquals("That code doesn't match.", LocalPairing.explain(401, "That code doesn't match."))
        assertEquals("The Mac answered 502: gateway down", LocalPairing.explain(502, "gateway down"))
    }

    // ---- the pinned key, against a real TLS server with a self-signed certificate ----
    private lateinit var server: MockWebServer
    private lateinit var pin: String
    private val pins = HashMap<String, String>()

    @Before fun tls() {
        val dir = createTempDir("lanpin")
        val ks = File(dir, "k.p12")
        val keytool = File(System.getProperty("java.home"), "bin/keytool").path
        val p = ProcessBuilder(keytool, "-genkeypair", "-alias", "front", "-keyalg", "EC", "-groupname", "secp256r1", "-dname", "CN=ygnium.local",
            "-validity", "2", "-storetype", "PKCS12", "-keystore", ks.path, "-storepass", "testpass", "-keypass", "testpass").redirectErrorStream(true).start()
        check(p.waitFor() == 0) { p.inputStream.bufferedReader().readText() }
        val store = KeyStore.getInstance("PKCS12").apply { ks.inputStream().use { load(it, "testpass".toCharArray()) } }
        pin = KeyPin.of(store.getCertificate("front") as X509Certificate)
        val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply { init(store, "testpass".toCharArray()) }
        val ctx = SSLContext.getInstance("TLS").apply { init(kmf.keyManagers, null, null) }
        server = MockWebServer().apply { useHttps(ctx.socketFactory, false); start() }
    }

    @After fun down() = server.shutdown()

    private fun client() = LanTrust { pins[it] }.install(OkHttpClient.Builder()).build()
    private fun get(c: OkHttpClient) = c.newCall(Request.Builder().url(server.url("/__es/health")).build()).execute().use { it.code }

    @Test fun pinnedKeyIsTrustedWhateverTheName() {
        pins["${server.hostName}:${server.port}"] = pin
        server.enqueue(MockResponse().setBody("{}"))
        assertEquals(200, get(client()))
    }

    @Test fun anotherKeyIsRefusedBeforeAnythingIsSent() {
        pins["${server.hostName}:${server.port}"] = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        server.enqueue(MockResponse().setBody("{}"))
        try { get(client()); fail("trusted the wrong key") } catch (e: SSLHandshakeException) {
            var t: Throwable? = e; var seen = false
            while (t != null) { if (t.message?.contains("untrusted key") == true) seen = true; t = t.cause }
            assertTrue("says untrusted key: $e", seen)
        }
        assertEquals("no request reached the server", 0, server.requestCount)
    }

    @Test fun unpinnedHostsKeepTheSystemChecks() {
        server.enqueue(MockResponse().setBody("{}"))
        try { get(client()); fail("trusted a self-signed certificate with no pin") } catch (_: SSLHandshakeException) {}
    }

    @Test fun learnRecordsTheKeyForATypedCode() {
        server.enqueue(MockResponse().setBody("{}"))
        assertEquals(pin, LanTrust.learn(OkHttpClient(), server.url("/").toString()))
    }
}
