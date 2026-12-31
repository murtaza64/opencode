package ai.opencode.desk

import ai.opencode.desk.model.PullRequest
import ai.opencode.desk.model.StateResponse

// PRs tab (#260): read-only, from the PR fields the dashboard already puts in lane state. No
// GitHub calls from the phone. Pure rules: one row per PR URL, where it came from, the order,
// and a truthful reason when there is nothing to show.
object PullRequests {
    data class Row(val pr: PullRequest, val origin: String, val editspace: String, val thread: String?) {
        val key get() = pr.url.ifBlank { "$origin|${pr.repo}#${pr.number}" }
        val open get() = pr.state.isBlank() || pr.state == "open"
        // One word for the row's state, strongest signal first.
        val status: String get() = when {
            pr.state == "merged" -> "merged"
            pr.state == "closed" -> "closed"
            pr.isDraft -> "draft"
            pr.ci == "failing" -> "checks failing"
            pr.reviewDecision == "CHANGES_REQUESTED" -> "changes requested"
            pr.reviewDecision == "APPROVED" && pr.mergeStateStatus == "CLEAN" -> "ready to merge"
            pr.reviewDecision == "APPROVED" -> "approved"
            pr.ci == "pending" -> "checks running"
            pr.review_requested.isNotEmpty() -> "review requested"
            else -> "open"
        }
        // Colour family for the status dot: needs you / blocked / fine / done.
        val tone: String get() = when (status) {
            "checks failing", "changes requested" -> "blocker"
            "ready to merge", "approved" -> "needs"
            "merged", "closed" -> "done"
            else -> "busy"
        }
    }

    fun rows(byOrigin: Map<String, Map<String, StateResponse>>): List<Row> =
        byOrigin.flatMap { (origin, states) ->
            states.flatMap { (es, state) ->
                state.threads.flatMap { t -> t.prs.map { Row(it, origin, es, t.title.ifBlank { null }) } } + state.unattached_prs.map { Row(it, origin, es, null) }
            }
        }.distinctBy { it.key }.sortedWith(compareBy({ !it.open }, { it.status != "checks failing" && it.status != "changes requested" }, { -(parseIso(it.pr.updatedAt) ?: 0L) }))

    // Why the list is empty, said plainly; null when it is simply empty because there are no PRs.
    fun unavailable(byOrigin: Map<String, Map<String, StateResponse>>): String? {
        val states = byOrigin.values.flatMap { it.values }
        if (states.isEmpty()) return "No host has answered yet."
        if (states.all { it.prs_error != null }) return "The dashboard could not read GitHub: ${states.first().prs_error!!.take(120)}"
        if (states.all { it.prs_at == null }) return "The dashboard has not collected PRs yet."
        return null
    }
}
