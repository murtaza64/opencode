package ai.opencode.desk.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import ai.opencode.desk.DeskPointers
import ai.opencode.desk.DeskStore
import ai.opencode.desk.Fleet
import ai.opencode.desk.Nav
import ai.opencode.desk.Route

// Every report from every paired Work host (#259). Read-only: opening never marks seen. A host
// that did not answer is named under the list instead of silently shrinking it.
@Composable
fun ReportsScreen(store: DeskStore, nav: Nav) {
    val reports = store.fleetSurfaces.filter { store.filter.isEmpty() || it.editspace in store.filter }
    val silent = store.fleet.filter { it.reach != Fleet.Reach.Ok && it.reach != Fleet.Reach.Unknown }
    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        TopBar("Reports", onBack = { nav.pop() }) { Label("${reports.size} across ${store.fleet.size} host${if (store.fleet.size == 1) "" else "s"}") }
        LazyColumn(Modifier.fillMaxSize().testTag("reports"), contentPadding = PaddingValues(bottom = 24.dp)) {
            val byHost = reports.groupBy { DeskPointers.normalize(it.origin) }
            if (byHost.size > 1) byHost.forEach { (origin, list) ->
                item(key = "h-$origin") { SectionHeader(store.hostLabel(origin), "${list.size}") }
                items(list, key = { it.key }) { SurfaceRow(it, store.now, { nav.push(Route.Surface(it.key)) }, store) }
            } else items(reports, key = { it.key }) { SurfaceRow(it, store.now, { nav.push(Route.Surface(it.key)) }, store) }
            if (reports.isEmpty()) item {
                Text(store.surfacesError?.let { "Reports are not available from this host: $it" } ?: "No reports published yet.", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(20.dp).testTag("reports-empty"))
            }
            if (silent.isNotEmpty()) item {
                Label("not answering: ${silent.joinToString { "${it.label} (${it.reach.label})" }}; their reports are missing here", color = Ink.Amber, modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp).testTag("reports-silent"))
            }
        }
    }
}
