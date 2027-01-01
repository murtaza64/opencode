package ai.opencode.desk

import android.content.Intent
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.ui.unit.dp
import androidx.compose.runtime.Composable
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.ExperimentalComposeUiApi
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.testTagsAsResourceId
import androidx.compose.ui.platform.LocalContext
import ai.opencode.desk.ui.AgentScreen
import ai.opencode.desk.ui.ChatScreen
import ai.opencode.desk.ui.ConnectScreen
import ai.opencode.desk.ui.DeskTheme
import ai.opencode.desk.ui.HomeScreen
import ai.opencode.desk.ui.Ink
import ai.opencode.desk.ui.LocalReducedMotion
import androidx.compose.runtime.CompositionLocalProvider
import ai.opencode.desk.ui.SurfaceScreen

class MainActivity : ComponentActivity() {
    override fun onResume() {
        super.onResume()
        DeskApp.store(this).refreshProfiles()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleDeepLink(intent)
    }

    // Notification tap: ids + revision only; the record itself is refetched over the pairing.
    private fun handleDeepLink(intent: Intent?) {
        // sheep-pair's QR code, scanned with the Camera: pair with that Mac, no address to type.
        if (intent?.action == Intent.ACTION_VIEW && intent.data?.scheme == "sheep") {
            DeskApp.store(this).pendingLink = intent.data.toString()
            return
        }
        if (intent?.action != Notifier.ACTION_OPEN) return
        val target = Reconciler.Target(intent.getStringExtra("desk.origin").orEmpty(), intent.getStringExtra("desk.editspace").orEmpty(), intent.getStringExtra("desk.kind").orEmpty(), intent.getStringExtra("desk.id").orEmpty())
        val store = DeskApp.store(this)
        if (!store.openDeepLink(target, intent.getIntExtra("desk.revision", 0)))
            android.widget.Toast.makeText(this, "That decision belongs to the other profile's Desk", android.widget.Toast.LENGTH_LONG).show()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        handleDeepLink(intent)
        val reduced = android.provider.Settings.Global.getFloat(contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        // Debug-only capture aids (ignored in release): force RTL and a narrow column, open a given agent.
        val debug = (applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
        val rtl = debug && intent.getBooleanExtra("desk.rtl", false)
        val width = if (debug) intent.getIntExtra("desk.width", 0) else 0
        val openAgent = if (debug) intent.getStringExtra("desk.agent") else null
        setContent {
            CompositionLocalProvider(LocalReducedMotion provides reduced, androidx.compose.ui.platform.LocalLayoutDirection provides if (rtl) androidx.compose.ui.unit.LayoutDirection.Rtl else androidx.compose.ui.unit.LayoutDirection.Ltr) {
                DeskTheme {
                    if (width > 0) Box(Modifier.fillMaxSize().background(Ink.Black), contentAlignment = androidx.compose.ui.Alignment.TopCenter) { Box(Modifier.width(width.dp).fillMaxSize()) { App(openAgent) } }
                    else App(openAgent)
                }
            }
        }
    }
}

@OptIn(ExperimentalComposeUiApi::class)
@Composable
private fun App(openAgent: String? = null) {
    val store: DeskStore = DeskApp.store(LocalContext.current)
    val nav = remember { Nav() }
    // The debug deep link opens its agent once, as soon as the row exists; never again on later list changes.
    val opened = remember(openAgent) { mutableStateOf(false) }
    androidx.compose.runtime.LaunchedEffect(openAgent, store.agents.size) {
        if (opened.value || openAgent == null || nav.current != Route.Home || store.agents.none { it.key == openAgent }) return@LaunchedEffect
        opened.value = true
        nav.push(Route.Agent(openAgent))
    }
    BackHandler(enabled = nav.stack.size > 1) { nav.pop() }
    // A sheep://pair link (Camera scan of sheep-pair's QR code) pairs from any screen.
    val context = LocalContext.current
    // Collected, not keyed on the link: clearing it must not cancel the pairing it started.
    androidx.compose.runtime.LaunchedEffect(Unit) {
        androidx.compose.runtime.snapshotFlow { store.pendingLink }.collect { link ->
            if (link == null) return@collect
            store.pendingLink = null
            val error = store.pairLink(link)
            android.widget.Toast.makeText(context, error ?: "Paired with ${store.hostLabel(store.gateway.origin)}", android.widget.Toast.LENGTH_LONG).show()
        }
    }
    // testTags surface as resource-ids so headless uiautomator checks can find Compose nodes.
    Box(Modifier.fillMaxSize().background(Ink.Black).semantics { testTagsAsResourceId = true }) {
        if (store.link == Link.Unpaired) {
            ConnectScreen(store)
            return@Box
        }
        AnimatedContent(
            targetState = nav.current,
            transitionSpec = {
                val forward = nav.forward
                val enter = slideInHorizontally { if (forward) it / 3 else -it / 3 } + fadeIn()
                val exit = slideOutHorizontally { if (forward) -it / 3 else it / 3 } + fadeOut()
                enter togetherWith exit
            },
            label = "route",
        ) { route ->
            when (route) {
                Route.Home -> HomeScreen(store, nav)
                is Route.Agent -> AgentScreen(store, nav, route.key)
                Route.Chat -> ChatScreen(store, nav)
                Route.Settings -> ai.opencode.desk.ui.SettingsScreen(store, nav)
                Route.AddHost -> ConnectScreen(store, add = true, onDone = { nav.pop() })
                is Route.Surface -> SurfaceScreen(store, nav, route.key)
                Route.Reports -> ai.opencode.desk.ui.ReportsScreen(store, nav)
            }
        }
    }
}
