package ai.opencode.desk.ui

import android.annotation.SuppressLint
import android.content.Intent
import android.net.Uri
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import ai.opencode.desk.DeskStore
import ai.opencode.desk.Nav
import ai.opencode.desk.SurfacePolicy
import java.io.ByteArrayInputStream
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.launch

// A published surface in a sandboxed WebView: scripts on (surfaces need them), no file or
// content access, no JS interface, no downloads. Navigation stays inside the surface's own
// capability prefix; other http(s) links open in the system browser only after confirmation.
// On a Cloudflare Access host the WebView cannot carry the service token itself, so GET/HEAD
// subresources are fetched through the authenticated gateway client; other methods fail visibly.
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun SurfaceScreen(store: DeskStore, nav: Nav, key: String) {
    // Host-qualified (#259): every read and subresource goes to the host that published it.
    val (origin, id) = remember(key) { ai.opencode.desk.Reports.parse(key, store.gateway.origin) }
    val host = store.gateway.at(origin)
    val hostName = store.hostLabel(origin)
    val surface = store.surface(key)
    var title by remember { mutableStateOf<String?>(null) }
    var pdf by remember { mutableStateOf<String?>(null) }
    var attempt by remember { mutableStateOf(0) }
    var scope by remember { mutableStateOf<SurfacePolicy.Scope?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var external by remember { mutableStateOf<String?>(null) }
    var canGoBack by remember { mutableStateOf(false) }
    var webView by remember { mutableStateOf<WebView?>(null) }
    val context = LocalContext.current

    LaunchedEffect(key, attempt) {
        error = null
        runCatching { store.apiFor(origin).surfaceAddress(id) }.fold(
            onSuccess = { address ->
                val resolved = SurfacePolicy.scope(host.origin, address.src)
                if (resolved == null) error = "The host returned an unexpected report address"
                else {
                    // A report whose entry is itself a PDF: the sandboxed WebView cannot download it, so ask first.
                    val entry = SurfacePolicy.entry(resolved)
                    val type = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { runCatching { host.fetch("HEAD", entry, emptyMap()).use { it.header("Content-Type") } }.getOrNull() }
                    if (ai.opencode.desk.Reports.isPdf(resolved, entry, type) && type != null) pdf = entry
                    scope = resolved
                }
            },
            onFailure = { error = ai.opencode.desk.Reports.failure(it, hostName).message },
        )
    }
    // Back closes the PDF, then walks the surface's own history (slides, fragments), then the screen.
    BackHandler { when { pdf != null -> pdf = null; canGoBack -> webView?.goBack(); else -> nav.pop() } }

    Column(Modifier.fillMaxSize().statusBarsPadding()) {
        TopBar(surface?.title ?: title ?: id, onBack = { nav.pop() }, trailing = {
            Label("reload", color = Ink.Blue, modifier = Modifier.clickable { if (scope == null || error != null) attempt++ else webView?.reload() }.padding(8.dp).testTag("surface-reload"))
        }) {
            Label(listOfNotNull(hostName, title?.takeIf { it != surface?.title }, surface?.owner, surface?.purpose, surface?.health?.state?.takeIf { it != "ok" }, surface?.let { "rev ${it.revision}" }).joinToString(" · "))
        }
        surface?.health?.takeIf { it.state == "error" || it.state == "unreachable" }?.let { h ->
            Text("The host reports this report as ${h.state}${h.detail?.let { ": $it" } ?: ""}. What it last served may still open.", color = Ink.Amber, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp).testTag("surface-health"))
        }
        notice?.let { Text(it, color = Ink.Amber, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 4.dp).testTag("surface-notice")) }
        when {
            error != null -> Text(error!!, color = Ink.Red, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(20.dp).testTag("surface-error"))
            scope == null -> Text("Opening…", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(20.dp))
            pdf != null -> PdfReader(host, pdf!!, onError = { notice = it; pdf = null })
            else -> Box(Modifier.fillMaxSize().testTag("surface")) {
                val current = scope!!
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        WebView(ctx).apply {
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            settings.allowFileAccess = false
                            settings.allowContentAccess = false
                            settings.setSupportMultipleWindows(false)
                            settings.javaScriptCanOpenWindowsAutomatically = false
                            settings.setGeolocationEnabled(false)
                            settings.useWideViewPort = true
                            settings.loadWithOverviewMode = true
                            settings.builtInZoomControls = true
                            settings.displayZoomControls = false
                            settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_NEVER_ALLOW
                            setBackgroundColor(android.graphics.Color.BLACK)
                            // PDFs inside the report's own prefix render in-app (#259); anything else is said plainly.
                            setDownloadListener { url, _, _, mime, _ ->
                                if (ai.opencode.desk.Reports.isPdf(current, url, mime)) pdf = url
                                else notice = "This report links a ${mime?.substringBefore(';')?.ifBlank { null } ?: "file"} the phone cannot show"
                            }
                            webChromeClient = object : android.webkit.WebChromeClient() {
                                override fun onReceivedTitle(view: WebView, value: String?) { title = value?.takeIf { it.isNotBlank() && !it.startsWith("http") } }
                            }
                            webViewClient = object : WebViewClient() {
                                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
                                    when (val decision = SurfacePolicy.navigation(current, request.url.toString())) {
                                        // The gateway serves reports under CSP sandbox (no downloads): same-prefix PDFs open natively.
                                        SurfacePolicy.Nav.Allow -> if (ai.opencode.desk.Reports.isPdf(current, request.url.toString(), null)) { pdf = request.url.toString(); true } else false
                                        is SurfacePolicy.Nav.External -> { external = decision.url; true }
                                        SurfacePolicy.Nav.Block -> { notice = "Blocked: ${request.url.host ?: request.url}"; true }
                                    }

                                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                                    when (val plan = SurfacePolicy.intercept(current, request.method, request.url.toString(), host.hasAccessToken)) {
                                        SurfacePolicy.Intercept.PassThrough -> null
                                        is SurfacePolicy.Intercept.Refuse -> WebResourceResponse("text/plain", "utf-8", 405, "Refused", mapOf("X-Desk" to plan.reason), ByteArrayInputStream(plan.reason.toByteArray()))
                                        is SurfacePolicy.Intercept.Fetch -> runCatching {
                                            val response = host.fetch(request.method, plan.url, request.requestHeaders)
                                            val type = response.header("Content-Type") ?: "application/octet-stream"
                                            val mime = type.substringBefore(';').trim()
                                            val charset = type.substringAfter("charset=", "").substringBefore(';').trim().ifBlank { null }
                                            val headers = response.headers.names().filter { it.lowercase() !in setOf("content-encoding", "transfer-encoding", "set-cookie") }.associateWith { response.header(it).orEmpty() }
                                            val body = response.body?.bytes() ?: ByteArray(0)
                                            response.close()
                                            WebResourceResponse(mime, charset, response.code, response.message.ifBlank { "OK" }, headers, ByteArrayInputStream(body))
                                        }.getOrElse { WebResourceResponse("text/plain", "utf-8", 502, "Gateway", emptyMap(), ByteArrayInputStream("Surface unreachable: ${it.message}".toByteArray())) }
                                    }

                                override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) { canGoBack = view.canGoBack() }
                            }
                            loadUrl(SurfacePolicy.entry(current))
                            webView = this
                        }
                    },
                )
            }
        }
    }
    external?.let { url ->
        AlertDialog(
            onDismissRequest = { external = null },
            title = { Text("Open in browser?") },
            text = { Text(url, style = MaterialTheme.typography.bodyMedium) },
            confirmButton = { TextButton(onClick = { external = null; runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }.onFailure { notice = "No browser available" } }) { Text("Open") } },
            dismissButton = { TextButton(onClick = { external = null }) { Text("Stay") } },
            containerColor = Ink.Panel,
        )
    }
}

// A same-prefix PDF, fetched once through the host's authenticated client into app-private
// cache, rendered page by page with PdfRenderer, and deleted when the reader closes.
@Composable
private fun PdfReader(host: ai.opencode.desk.net.Gateway, url: String, onError: (String) -> Unit) {
    val context = LocalContext.current
    var renderer by remember { mutableStateOf<android.graphics.pdf.PdfRenderer?>(null) }
    androidx.compose.runtime.DisposableEffect(url) {
        val file = java.io.File(java.io.File(context.cacheDir, "reports").apply { mkdirs() }, java.util.UUID.randomUUID().toString() + ".pdf")
        var fd: android.os.ParcelFileDescriptor? = null
        val job = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.Dispatchers.IO).launchCatching({ onError("Could not open the PDF: ${it.message}") }) {
            file.writeBytes(host.bytes(url))
            fd = android.os.ParcelFileDescriptor.open(file, android.os.ParcelFileDescriptor.MODE_READ_ONLY)
            renderer = android.graphics.pdf.PdfRenderer(fd!!)
        }
        onDispose { job.cancel(); runCatching { renderer?.close() }; runCatching { fd?.close() }; file.delete() }
    }
    val doc = renderer
    if (doc == null) { Text("Opening PDF…", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(20.dp)); return }
    androidx.compose.foundation.layout.BoxWithConstraints(Modifier.fillMaxSize().testTag("surface-pdf")) {
        val widthPx = constraints.maxWidth
        androidx.compose.foundation.lazy.LazyColumn(Modifier.fillMaxSize()) {
            items(doc.pageCount) { index ->
                val bitmap = remember(index, widthPx) {
                    synchronized(doc) {
                        doc.openPage(index).use { page ->
                            val height = (widthPx.toFloat() * page.height / page.width).toInt().coerceAtLeast(1)
                            android.graphics.Bitmap.createBitmap(widthPx, height, android.graphics.Bitmap.Config.ARGB_8888).also {
                                it.eraseColor(android.graphics.Color.WHITE)
                                page.render(it, null, null, android.graphics.pdf.PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                            }
                        }
                    }
                }
                androidx.compose.foundation.Image(bitmap.asImageBitmap(), "Page ${index + 1} of ${doc.pageCount}", Modifier.fillMaxWidth().padding(bottom = 6.dp))
            }
        }
    }
}

private fun kotlinx.coroutines.CoroutineScope.launchCatching(onError: (Throwable) -> Unit, block: suspend () -> Unit) =
    launch { try { block() } catch (c: kotlinx.coroutines.CancellationException) { throw c } catch (t: Throwable) { kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Main) { onError(t) } } }
