package ai.opencode.desk

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

// Pairing over the local network with the Mac's LAN front (packages/es-android/src/lan-front.ts),
// the same protocol as the iPhone (SheepKit LocalPairing.swift). On the Mac, `sheep-pair` opens a
// 10-minute window with a one-time code (5 tries) and shows a QR code:
//   sheep://pair?host=<id>&lan=https://<name>.local:47143&pin=<key pin>&code=<code>
// The phone sends only a proof: HMAC-SHA256(key = code, "sheep-pair-1|<pin>|<device>"), so the
// code is bound to the key the phone saw. A relay with another key can't use it.
object LocalPairing {
    fun normalize(code: String): String = code.uppercase().filter { it in 'A'..'Z' || it in '0'..'9' }

    fun proof(code: String, pin: String, device: String): String {
        val mac = Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(normalize(code).toByteArray(), "HmacSHA256")) }
        return java.util.Base64.getEncoder().encodeToString(mac.doFinal("sheep-pair-1|$pin|$device".toByteArray()))
    }

    data class Link(val host: String, val lan: String, val pin: String, val code: String?)

    /** A sheep://pair link, or null. The LAN address must be https and come with a pin. */
    fun parse(link: String): Link? {
        val uri = runCatching { java.net.URI(link.trim()) }.getOrNull() ?: return null
        if (uri.scheme != "sheep" || uri.host != "pair") return null
        val q = (uri.rawQuery ?: "").split("&").filter { it.contains("=") }.associate {
            val (k, v) = it.split("=", limit = 2)
            k to java.net.URLDecoder.decode(v, "UTF-8")
        }
        val lan = q["lan"]?.trimEnd('/') ?: return null
        val pin = q["pin"]?.takeIf { it.isNotBlank() } ?: return null
        if (!lan.startsWith("https://")) return null
        return Link(q["host"] ?: "", lan, pin, q["code"]?.takeIf { it.isNotBlank() })
    }

    /** What the front's JSON answer means for the person. */
    fun explain(status: Int, error: String?): String? = when (status) {
        200 -> null
        409 -> error ?: "No pairing window is open on the Mac. Run sheep-pair there."
        401 -> error ?: "That code doesn't match."
        else -> error?.let { "The Mac answered $status: $it" } ?: "The Mac answered $status."
    }
}
