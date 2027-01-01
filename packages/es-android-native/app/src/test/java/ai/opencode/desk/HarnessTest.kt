package ai.opencode.desk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HarnessTest {
    @Test fun codexAndClaudeCodeAreLabelled() {
        assertEquals("Codex", Harness.of("codex"))
        assertEquals("Codex", Harness.of(null, "codex"))
        assertEquals("Claude Code", Harness.of("claude-code"))
        assertEquals("Claude Code", Harness.of("Claude_Code"))
        assertEquals("Claude Code", Harness.of(null, "claude"))
    }
    @Test fun openCodeSessionsHaveNoLabel() {
        assertNull(Harness.of("1.4.2", "build"))
        assertNull(Harness.of(null, null))
    }
}
