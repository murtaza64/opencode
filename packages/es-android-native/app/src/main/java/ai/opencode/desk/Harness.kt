package ai.opencode.desk

// Which program runs a session, when it isn't OpenCode itself. es-codex marks its sessions
// with version "codex" (and agent "codex" on messages); the Claude Code driver is expected to
// do the same with "claude-code". An OpenCode session (version = a release number) has no label.
object Harness {
    fun of(version: String?, agent: String? = null): String? = label(version) ?: label(agent)

    private fun label(value: String?): String? = when (value?.trim()?.lowercase()?.replace('_', '-')) {
        "codex" -> "Codex"
        "claude-code", "claudecode", "claude" -> "Claude Code"
        else -> null
    }
}
