package ai.opencode.desk

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

// Hand-rolled back stack: a list of routes, Back pops. Keeps navigation explicit and
// lets every screen own its Back behaviour (sheets close before the screen pops).
sealed interface Route {
    data object Home : Route
    data class Agent(val key: String) : Route
    data object Chat : Route
    data object Settings : Route
    data object AddHost : Route
    // Host-qualified report key "<origin>|<id>" (Reports.key).
    data class Surface(val key: String) : Route
    data object Reports : Route
}

object Tabs {
    const val WORK = 0
    const val AGENTS = 1
    const val DECISIONS = 2
    const val PRS = 3
    const val COUNT = 4
}

class Nav {
    val stack = mutableStateListOf<Route>(Route.Home)
    // Home's selected tab lives here so Back from a detail screen lands on the same tab (#260:
    // Work / Agents / Decisions / PRs). Per-tab view state lives here too, so it survives Back,
    // tab switches and rotation (the activity handles configuration changes itself).
    var tab by mutableStateOf(Tabs.WORK)
    var decisionsView by mutableStateOf(0)
    val lists = List(Tabs.COUNT) { androidx.compose.foundation.lazy.LazyListState() }
    // Direction of the last change, read by the screen transition. It cannot be derived from
    // the stack at animation time: after a pop the outgoing route is no longer in the stack.
    var forward by mutableStateOf(true)
        private set
    val current get() = stack.last()

    fun push(route: Route) {
        if (current == route) return
        stack.add(route)
        forward = true
    }

    fun pop(): Boolean {
        if (stack.size <= 1) return false
        stack.removeAt(stack.lastIndex)
        forward = false
        return true
    }
}
