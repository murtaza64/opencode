package ai.opencode.desk

import java.util.UUID

object NewSession {
    // Client-chosen Core session id: phone-made sessions are recognisable and retry-safe.
    fun id(): String = "ses_phone_" + UUID.randomUUID().toString().replace("-", "").take(20)

    // A title from the first line of the first message, cut on a word boundary.
    fun title(text: String): String {
        val line = text.trim().lineSequence().firstOrNull { it.isNotBlank() }?.trim().orEmpty()
        if (line.length <= 60) return line.ifBlank { "New session (phone)" }
        val cut = line.take(60).substringBeforeLast(' ').ifBlank { line.take(60) }
        return "$cut…"
    }
}
