package ai.opencode.desk

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NavTest {
    @Test
    fun push_is_forward() {
        val nav = Nav()
        nav.push(Route.Chat)
        assertTrue(nav.forward)
        assertEquals(Route.Chat, nav.current)
    }

    @Test
    fun pop_is_backward_and_the_outgoing_route_is_gone() {
        val nav = Nav()
        nav.push(Route.Agent("a"))
        assertTrue(nav.pop())
        assertFalse(nav.forward)
        assertEquals(listOf(Route.Home), nav.stack.toList())
    }

    @Test
    fun pop_at_root_is_refused_and_leaves_direction_alone() {
        val nav = Nav()
        assertFalse(nav.pop())
        assertTrue(nav.forward)
        assertEquals(Route.Home, nav.current)
    }

    @Test
    fun push_after_pop_is_forward_again() {
        val nav = Nav()
        nav.push(Route.Chat)
        nav.pop()
        nav.push(Route.Agent("b"))
        assertTrue(nav.forward)
    }

    @Test
    fun pushing_the_current_route_is_a_no_op() {
        val nav = Nav()
        nav.push(Route.Chat)
        nav.pop()
        nav.push(Route.Home)
        assertEquals(1, nav.stack.size)
        assertFalse(nav.forward)
    }
}

class PullRequestsTest {
    private fun state(prs: List<ai.opencode.desk.model.PullRequest>, at: Double? = 1.0, error: String? = null) =
        ai.opencode.desk.model.StateResponse(threads = listOf(ai.opencode.desk.model.Thread(title = "Relay", prs = prs.take(1))), unattached_prs = prs.drop(1), prs_at = at, prs_error = error)
    private fun pr(n: Int, state: String = "open", ci: String = "passing", review: String = "", updated: String = "2026-12-30T10:00:00Z") =
        ai.opencode.desk.model.PullRequest(number = n, title = "PR $n", url = "https://github.com/o/r/pull/$n", repo = "o/r", state = state, ci = ci, reviewDecision = review, updatedAt = updated)

    @org.junit.Test
    fun one_row_per_url_across_hosts_open_and_failing_first() {
        val rows = PullRequests.rows(mapOf(
            "http://a:1" to mapOf("opencode" to state(listOf(pr(1, updated = "2026-12-31T10:00:00Z"), pr(2, state = "merged")))),
            "http://b:1" to mapOf("opencode" to state(listOf(pr(1), pr(3, ci = "failing", updated = "2026-12-01T10:00:00Z")))),
        ))
        org.junit.Assert.assertEquals(listOf(3, 1, 2), rows.map { it.pr.number })
        org.junit.Assert.assertEquals("Relay", rows.first { it.pr.number == 1 }.thread)
        org.junit.Assert.assertEquals("checks failing", rows[0].status)
        org.junit.Assert.assertEquals("merged", rows[2].status)
    }

    @org.junit.Test
    fun status_reads_review_and_merge_state() {
        org.junit.Assert.assertEquals("ready to merge", PullRequests.Row(pr(1, review = "APPROVED").copy(mergeStateStatus = "CLEAN"), "o", "e", null).status)
        org.junit.Assert.assertEquals("changes requested", PullRequests.Row(pr(1, review = "CHANGES_REQUESTED"), "o", "e", null).status)
        org.junit.Assert.assertEquals("draft", PullRequests.Row(pr(1).copy(isDraft = true), "o", "e", null).status)
    }

    @org.junit.Test
    fun empty_list_says_why() {
        org.junit.Assert.assertEquals("No host has answered yet.", PullRequests.unavailable(emptyMap()))
        org.junit.Assert.assertTrue(PullRequests.unavailable(mapOf("o" to mapOf("e" to state(emptyList(), error = "gh: not logged in"))))!!.contains("not logged in"))
        org.junit.Assert.assertEquals("The dashboard has not collected PRs yet.", PullRequests.unavailable(mapOf("o" to mapOf("e" to state(emptyList(), at = null)))))
        org.junit.Assert.assertNull(PullRequests.unavailable(mapOf("o" to mapOf("e" to state(emptyList())))))
    }

    @org.junit.Test
    fun new_session_ids_and_titles() {
        org.junit.Assert.assertTrue(NewSession.id().matches(Regex("^ses_phone_[0-9a-f]{20}$")))
        org.junit.Assert.assertEquals("Fix the flaky pin test", NewSession.title("\n  Fix the flaky pin test\nmore detail"))
        val long = NewSession.title("word ".repeat(30))
        org.junit.Assert.assertTrue(long.endsWith("…") && long.length <= 61)
        org.junit.Assert.assertEquals("New session (phone)", NewSession.title("   "))
    }
}
