package ai.opencode.desk.ui

import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.opencode.desk.DeskStore
import ai.opencode.desk.Fleet
import ai.opencode.desk.Nav
import ai.opencode.desk.NewSession
import ai.opencode.desk.PullRequests
import ai.opencode.desk.Tabs
import ai.opencode.desk.parseIso
import kotlinx.coroutines.launch

// ---- PRs (#260): read-only, from the dashboard's PR fields; tap opens GitHub in the browser ----

@Composable
fun PullRequestsTab(store: DeskStore, nav: Nav) {
    val rows = store.pullRequests
    val context = LocalContext.current
    LazyColumn(Modifier.fillMaxSize().testTag("prs"), state = nav.lists[Tabs.PRS], contentPadding = PaddingValues(bottom = 24.dp)) {
        val open = rows.filter { it.open }
        val closed = rows.filterNot { it.open }
        item { Label("${open.size} open · ${closed.size} recently closed", modifier = Modifier.padding(horizontal = 20.dp, vertical = 4.dp)) }
        if (open.isNotEmpty()) {
            item { SectionHeader("Open", "${open.size}") }
            items(open, key = { "pr-" + it.key }) { PrRow(store, it) { open(context, it.pr.url) } }
        }
        if (closed.isNotEmpty()) {
            item { SectionHeader("Recently closed") }
            items(closed, key = { "pr-" + it.key }) { PrRow(store, it) { open(context, it.pr.url) } }
        }
        if (rows.isEmpty()) item {
            Text(store.pullRequestsUnavailable ?: "No pull requests in these projects.", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(20.dp).testTag("prs-empty"))
        }
    }
}

private fun open(context: android.content.Context, url: String) {
    if (!url.startsWith("https://")) return
    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
}

@Composable
private fun PrRow(store: DeskStore, row: PullRequests.Row, onClick: () -> Unit) {
    val pr = row.pr
    val color = when (row.tone) { "blocker" -> Ink.Red; "needs" -> Ink.Amber; "done" -> Ink.Dim; else -> Ink.Green }
    Row(
        Modifier.fillMaxWidth().clickable(enabled = pr.url.startsWith("https://"), onClick = onClick).padding(horizontal = 20.dp, vertical = 10.dp)
            .semantics(mergeDescendants = true) { contentDescription = "${pr.repo} pull request ${pr.number}, ${pr.title}, ${row.status}" }.testTag("pr-${pr.number}"),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        StatusDot(when (row.tone) { "blocker" -> "error"; "needs" -> "starting"; "done" -> "unknown"; else -> "busy" }, 7)
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f)) {
            Text(pr.title, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
            Label(listOfNotNull("${pr.repo.substringAfter('/')}#${pr.number}", row.status, pr.additions?.let { "+$it −${pr.deletions ?: 0}" }, store.takeIf { it.fleet.size > 1 }?.hostLabel(row.origin), row.thread).joinToString(" · "), color = color)
        }
        parseIso(pr.updatedAt)?.let { Label(age(store.now, it)) }
    }
}

// ---- New session (#260): pick the host and project explicitly, then the first message ----

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewSessionSheet(store: DeskStore, onDismiss: () -> Unit) {
    val hosts = store.fleet.filter { it.reach == Fleet.Reach.Ok }
    var origin by rememberSaveable { mutableStateOf(hosts.firstOrNull()?.origin ?: store.gateway.origin) }
    val projects = store.projectsOn(origin)
    var project by rememberSaveable(origin) { mutableStateOf(projects.firstOrNull { it.first == "opencode" }?.first ?: projects.firstOrNull()?.first) }
    var text by rememberSaveable { mutableStateOf("") }
    // Fixed at sheet open so a retry after a lost response adopts the same session.
    val id = rememberSaveable { NewSession.id() }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var done by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Ink.Panel) {
        // The sheet is its own window, so it needs its own testTagsAsResourceId root.
        Column(Modifier.semantics { testTagsAsResourceId = true }.fillMaxWidth().imePadding().padding(horizontal = 20.dp).padding(bottom = 24.dp).testTag("new-session-sheet")) {
            Text("New session", style = MaterialTheme.typography.titleLarge)
            Spacer(Modifier.height(12.dp))
            Label("host")
            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp), contentPadding = PaddingValues(vertical = 6.dp)) {
                items(hosts.size, key = { hosts[it].origin }) { i -> val h = hosts[i]; Choice(h.label, origin == h.origin, "ns-host-$i") { origin = h.origin } }
            }
            Label("project")
            LazyRow(horizontalArrangement = Arrangement.spacedBy(8.dp), contentPadding = PaddingValues(vertical = 6.dp)) {
                items(projects, key = { it.first }) { (name, _) -> Choice(name, project == name, "ns-project-$name") { project = name } }
            }
            if (projects.isEmpty()) Label("This host lists no project with a root yet.", color = Ink.Amber)
            Spacer(Modifier.height(8.dp))
            TextField(
                value = text, onValueChange = { text = it },
                placeholder = { Text("What should it do?", color = Ink.Dim) },
                modifier = Modifier.fillMaxWidth().testTag("ns-text"), minLines = 3, maxLines = 8,
                shape = RoundedCornerShape(4.dp),
                colors = TextFieldDefaults.colors(focusedContainerColor = Ink.Raised, unfocusedContainerColor = Ink.Raised, focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent, cursorColor = Ink.Blue),
            )
            error?.let { Label(it, color = Ink.Red, modifier = Modifier.padding(top = 6.dp)) }
            if (done) Label("Started on ${store.hostLabel(origin)} · $project. It appears under Agents once the host lists it.", color = Ink.Green, modifier = Modifier.padding(top = 6.dp).testTag("ns-done"))
            Spacer(Modifier.height(12.dp))
            Button(
                enabled = !busy && !done && project != null && text.isNotBlank(),
                onClick = {
                    busy = true; error = null
                    scope.launch {
                        store.newSession(origin, project!!, text, id).fold({ done = true }, { error = it.message ?: "Could not start the session" })
                        busy = false
                    }
                },
                colors = ButtonDefaults.buttonColors(containerColor = Ink.Blue, contentColor = Ink.Black),
                modifier = Modifier.fillMaxWidth().testTag("ns-start"),
            ) { Text(if (busy) "Starting…" else "Start on ${store.hostLabel(origin)}${project?.let { " · $it" } ?: ""}") }
        }
    }
}

@Composable
private fun Choice(text: String, selected: Boolean, tag: String, onClick: () -> Unit) {
    Text(
        text, style = MaterialTheme.typography.bodyMedium, color = if (selected) Ink.Black else Ink.Text,
        modifier = Modifier.clickable(onClick = onClick)
            .background(if (selected) Ink.Text else Ink.Raised, RoundedCornerShape(2.dp))
            .padding(horizontal = 14.dp, vertical = 8.dp).testTag(tag),
    )
}

