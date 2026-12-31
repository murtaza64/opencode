package ai.opencode.desk

import kotlinx.serialization.Serializable
import java.util.UUID

// Shared pins (#268), contract: remote-host-client work-hosts-and-pins.md v0.2.x §3, served by
// dotfiles es_pins.py at /es/api/pins. One store per host and profile; the phone shows the union
// over the hosts it reaches and writes each pin only to its own host. Pure rules here.
object PinSync {
    @Serializable
    data class Entry(val ref: String, val pinnedAt: Long = 0, val order: Double? = null, val orderAt: Long? = null)

    @Serializable
    data class Tombstone(val ref: String, val at: Long = 0)

    @Serializable
    data class Listing(val rev: Long = 0, val reset: Boolean = false, val profile: String = "", val pins: List<Entry> = emptyList(), val tombstones: List<Tombstone> = emptyList())

    @Serializable
    data class Current(val state: String = "", val pinnedAt: Long? = null, val order: Double? = null, val at: Long? = null)

    @Serializable
    data class WriteResult(val rev: Long = 0, val applied: Boolean = false, val current: Current? = null)

    // What the phone holds for one host. `supported` is null until the first read answers; false
    // when the host has no pins route (older gateway): that host keeps phone-local pins.
    @Serializable
    data class Host(val supported: Boolean? = null, val rev: Long = 0, val pins: Map<String, Entry> = emptyMap(), val imported: Boolean = false, val readAt: Long = 0)

    private val laneRef = Regex("^lane:([A-Za-z0-9._-]{1,64})/([A-Za-z0-9._-]{1,64})$")
    private val sessionRef = Regex("^session:([A-Za-z0-9_-]{1,128})$")

    fun ref(pin: Pin): String? = when {
        pin.lane != null -> "lane:${pin.editspace}/${pin.lane}".takeIf { laneRef.matches(it) }
        pin.sessionID != null -> "session:${pin.sessionID}".takeIf { sessionRef.matches(it) }
        else -> null
    }

    // A ref back to a Pin. Session refs carry no editspace; it is filled from the host's own
    // session lists when known (blank otherwise, and Pins.resolve then searches every editspace).
    fun pin(ref: String, editspaceOf: (String) -> String?): Pin? {
        laneRef.matchEntire(ref)?.let { return Pin(it.groupValues[1], lane = it.groupValues[2]) }
        sessionRef.matchEntire(ref)?.let { val id = it.groupValues[1]; return Pin(editspaceOf(id).orEmpty(), sessionID = id) }
        return null
    }

    // Applies one listing (full or `?since=`) to what the phone holds. A reset or a first read
    // replaces; an incremental read adds pins and drops tombstoned refs.
    fun apply(host: Host, listing: Listing, since: Long?, now: Long): Host {
        val base = if (since == null || listing.reset) emptyMap() else host.pins
        val next = base - listing.tombstones.map { it.ref }.toSet() + listing.pins.associateBy { it.ref }
        return host.copy(supported = true, rev = listing.rev, pins = next, readAt = now)
    }

    // Display order: explicit order first (lower first), then oldest pin first, so a desktop
    // reorder shows on the phone and new pins land at the end.
    fun ordered(entries: Collection<Entry>): List<Entry> =
        entries.sortedWith(compareBy<Entry>({ it.order == null }, { it.order ?: 0.0 }, { it.pinnedAt }, { it.ref }))

    // One-time import of phone-local pins into a host that now has a store: every local pin the
    // host does not already hold, as a migration PUT. Local pins are kept until the host confirms.
    fun importPlan(local: List<Pin>, host: Host): List<String> =
        if (host.supported != true || host.imported) emptyList()
        else local.mapNotNull { ref(it) }.filter { it !in host.pins }.distinct()

    fun op(): String = UUID.randomUUID().toString()

    // A route the host does not serve means "no shared store here", not an error to surface.
    fun unsupported(code: Int) = code == 404 || code == 405 || code == 501
}
