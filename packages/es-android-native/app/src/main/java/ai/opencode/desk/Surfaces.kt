package ai.opencode.desk

import kotlinx.serialization.Serializable
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

// Published surfaces: agent-maintained boards and deliverables served through the gateway
// at /__surface/<id>/<capability>/ (dotfiles es_dashboard_surfaces.py, opencode
// packages/es-app/surface-proxy.ts). Read-only on the phone: list and open; no seen-marking.

@Serializable
data class SurfaceHealth(val state: String = "unknown", val status: Int? = null, val detail: String? = null, val checked_at: Long? = null, val since: Long? = null, val last_ok_at: Long? = null)

@Serializable
data class Surface(
    val id: String,
    val title: String = "",
    val summary: String? = null,
    val kind: String = "",
    val owner: String = "",
    val lane: String? = null,
    val editspace: String = "",
    val purpose: String = "board",
    val revision: Int = 0,
    val updated_at: Long = 0,
    val created_at: Long? = null,
    val health: SurfaceHealth = SurfaceHealth(),
    val requested_in: String? = null,
    val seen: Boolean? = null,
    val seen_at: Long? = null,
    // The saved origin this record was read from (not part of the wire shape). Every open of it goes there.
    @kotlinx.serialization.Transient val origin: String = "",
) {
    // Host-qualified identity (#259): the same id on two hosts is two reports.
    val key get() = Reports.key(origin, id)
    val deliverable get() = purpose == "deliverable"
    // Deliverables carry `seen`; a false value means this revision has not been opened on the operator UI.
    val unseen get() = deliverable && seen == false
}

@Serializable
data class SurfacesResponse(val surfaces: List<Surface> = emptyList())

@Serializable
data class SurfaceAddress(val src: String)

object SurfacePolicy {
    private val PREFIX = Regex("^/__surface/([a-z0-9][a-z0-9-]{0,39})/([0-9a-f]{32})/")

    // The surface's own prefix: origin + /__surface/<id>/<capability>/ as returned by the gateway.
    data class Scope(val origin: HttpUrl, val id: String, val prefix: String)

    fun scope(origin: String, src: String): Scope? {
        val base = origin.toHttpUrlOrNull() ?: return null
        val match = PREFIX.find(src) ?: return null
        if (!src.startsWith(match.value) || src != match.value) return null
        return Scope(base, match.groupValues[1], match.value)
    }

    fun entry(scope: Scope) = scope.origin.newBuilder().encodedPath(scope.prefix).build().toString()

    sealed interface Nav {
        data object Allow : Nav
        data class External(val url: String) : Nav
        data object Block : Nav
    }

    // In-place navigation only inside the surface's own prefix on the configured origin.
    // http(s) elsewhere may open in the system browser after confirmation; everything else
    // (other surfaces, /oc, /es, file:, javascript:, intent:, custom schemes) is blocked.
    fun navigation(scope: Scope, url: String): Nav {
        val target = url.toHttpUrlOrNull() ?: return Nav.Block
        val sameOrigin = target.scheme == scope.origin.scheme && target.host.equals(scope.origin.host, true) && target.port == scope.origin.port
        if (sameOrigin) return if (target.encodedPath.startsWith(scope.prefix)) Nav.Allow else Nav.Block
        // The gateway host on another scheme or port is never "external": it is a downgrade attempt.
        if (target.host.equals(scope.origin.host, true)) return Nav.Block
        if (target.scheme == "https" || target.scheme == "http") return Nav.External(url)
        return Nav.Block
    }

    // Subresource interception: only GET/HEAD to the configured origin carries the Access
    // token (via the gateway client); other methods on that origin fail visibly rather than
    // silently going out without the token. Foreign hosts are never intercepted.
    sealed interface Intercept {
        data object PassThrough : Intercept
        data class Fetch(val url: String) : Intercept
        data class Refuse(val reason: String) : Intercept
    }

    fun intercept(scope: Scope, method: String, url: String, hasToken: Boolean): Intercept {
        val target = url.toHttpUrlOrNull() ?: return Intercept.PassThrough
        val sameOrigin = target.scheme == scope.origin.scheme && target.host.equals(scope.origin.host, true) && target.port == scope.origin.port
        if (!sameOrigin) return Intercept.PassThrough
        if (!target.encodedPath.startsWith(scope.prefix)) return Intercept.Refuse("outside the surface")
        if (!hasToken) return Intercept.PassThrough
        return if (method == "GET" || method == "HEAD") Intercept.Fetch(url) else Intercept.Refuse("$method is not available through Cloudflare Access on the phone")
    }
}

// Reports across every paired Work host (#259 SURFACES-READ). Pure rules: identity, order, and
// what an open failure means to the reader. No network here.
object Reports {
    fun key(origin: String, id: String) = "${DeskPointers.normalize(origin)}|$id"

    // "<origin>|<id>" -> (origin, id). A bare id (pre-#259 route) belongs to the primary.
    fun parse(key: String, primary: String): Pair<String, String> {
        val cut = key.lastIndexOf('|')
        return if (cut <= 0) DeskPointers.normalize(primary) to key else key.substring(0, cut) to key.substring(cut + 1)
    }

    // One list over every host: unseen deliverables first, then most recently updated. Each
    // record carries its origin; a host that did not answer simply contributes nothing.
    fun merge(byOrigin: Map<String, List<Surface>>): List<Surface> =
        byOrigin.flatMap { (origin, list) -> list.map { it.copy(origin = origin) } }
            .distinctBy { it.key }
            .sortedWith(compareBy({ !it.unseen }, { -it.updated_at }))

    sealed interface Failure { val message: String
        data class Offline(val host: String) : Failure { override val message get() = "$host is not reachable right now. The report opens once it answers." }
        data class Auth(val host: String) : Failure { override val message get() = "This phone is not signed in to $host. Pair it again from Add a host." }
        data object Withdrawn : Failure { override val message get() = "This report was withdrawn: its host no longer publishes it." }
        data class Server(val host: String, val code: Int) : Failure { override val message get() = "$host could not open the report (HTTP $code)." }
    }

    fun failure(error: Throwable, host: String): Failure = when {
        error is ai.opencode.desk.net.AccessRequired || error is ai.opencode.desk.net.PairingRequired -> Failure.Auth(host)
        error is ai.opencode.desk.net.GatewayError && (error.code == 401 || error.code == 403) -> Failure.Auth(host)
        error is ai.opencode.desk.net.GatewayError && (error.code == 404 || error.code == 410) -> Failure.Withdrawn
        error is ai.opencode.desk.net.GatewayError -> Failure.Server(host, error.code)
        else -> Failure.Offline(host)
    }

    // A PDF the reader renders natively: same-prefix (never another surface or host), and either
    // served as application/pdf or named *.pdf. Anything else stays an explicit unsupported state.
    fun isPdf(scope: SurfacePolicy.Scope, url: String, mime: String?): Boolean {
        if (SurfacePolicy.navigation(scope, url) != SurfacePolicy.Nav.Allow) return false
        val type = mime?.substringBefore(';')?.trim()?.lowercase()
        return type == "application/pdf" || (type.isNullOrBlank() || type == "application/octet-stream") && url.substringBefore('?').lowercase().endsWith(".pdf")
    }
}
