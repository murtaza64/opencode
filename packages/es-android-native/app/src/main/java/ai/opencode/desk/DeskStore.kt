package ai.opencode.desk

import android.app.Application
import android.content.Context
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import ai.opencode.desk.model.AttentionProject
import ai.opencode.desk.model.AttentionRecord
import ai.opencode.desk.model.CurrentWork
import ai.opencode.desk.model.DashSession
import ai.opencode.desk.model.InputReceipt
import ai.opencode.desk.model.LaneRecord
import ai.opencode.desk.model.MessageWithParts
import ai.opencode.desk.model.StateResponse
import ai.opencode.desk.model.Todo
import ai.opencode.desk.net.AccessRequired
import ai.opencode.desk.net.AccessToken
import ai.opencode.desk.net.Api
import ai.opencode.desk.net.Gateway
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.Json
import java.util.UUID
import ai.opencode.desk.net.GatewayError
import ai.opencode.desk.net.PairingRequired
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

enum class Link { Unpaired, Connecting, Online, Offline, Access }

// One lane (or lone session) as the phone presents it: a named agent with a live status.
data class Agent(
    val key: String,
    val editspace: String,
    val lane: String,
    val title: String,
    val description: String,
    val status: String,
    val activity: String,
    val activityAt: Long,
    val issue: String,
    val session: DashSession?,
    val sessions: List<DashSession>,
    val owner: String = "",
    // The saved origin this row came from; every read and send for it goes there, explicitly.
    val origin: String = "",
) {
    val busy get() = status == "busy"
    val directory get() = session?.directory.orEmpty()
    // Older sessions anchored in the lane (rollover history): openable, never the target.
    val history get() = sessions.filter { it.id != session?.id }
    // Secondary label so a lane is discoverable by its name when the display title differs.
    val laneLabel get() = lane.takeIf { it.isNotBlank() && !it.equals(title, ignoreCase = true) }
    // Pin identity: lane rows pin by lane name, lane-less rows by session id.
    val pin get() = if (lane.isNotBlank()) Pin(editspace, lane) else Pin(editspace, sessionID = session?.id)
}

data class AgentDetail(
    val messages: List<MessageWithParts> = emptyList(),
    val todos: List<Todo> = emptyList(),
    val receipts: List<InputReceipt> = emptyList(),
    // False when the receipt read failed this load (BUG06): the outbox must not reconcile against it.
    val receiptsFresh: Boolean = true,
    val work: CurrentWork? = null,
    val loadedAt: Long = 0,
    val error: String? = null,
    // Cursor for the page older than `messages`; null once the whole history is loaded.
    val cursor: String? = null,
    val loadingOlder: Boolean = false,
    // Wake evidence per mail id (from /es/api/mail deliveries) and wake markers for this session.
    val mail: List<MailMessage> = emptyList(),
    val wakeEvents: List<WakeEvent> = emptyList(),
)

// Newest page replaces the tail; pages the user already scrolled back through are kept in front.
fun mergeNewest(existing: List<MessageWithParts>, page: List<MessageWithParts>): List<MessageWithParts> {
    if (page.isEmpty()) return existing
    val ids = page.map { it.info.id }.toSet()
    val oldest = page.first().info.time.created
    return existing.filter { it.info.id !in ids && it.info.time.created < oldest } + page
}

class DeskStore(app: Application) : AndroidViewModel(app) {
    companion object {
        // Draft key for the Front Desk conversation: stable before the desk session exists.
        const val DESK_DRAFT = "desk"
    }
    val gateway = Gateway(app)
    val profiles = ProfileBridge(app)
    var profileSwitch by mutableStateOf(Profiles.decide(profiles.current, profiles.targets()))
        private set
    fun refreshProfiles() { profileSwitch = Profiles.decide(profiles.current, profiles.targets()) }
    val api = Api(gateway)
    private val apis = HashMap<String, Api>()
    // Reads and writes for a row go to the host it came from, never to "the current" origin.
    fun apiFor(origin: String): Api = if (origin.isBlank() || DeskPointers.normalize(origin) == DeskPointers.normalize(gateway.origin)) api else apis.getOrPut(DeskPointers.normalize(origin)) { Api(gateway.at(origin)) }
    fun originOf(sessionID: String): String = agents.firstOrNull { it.sessions.any { s -> s.id == sessionID } }?.origin?.ifBlank { null } ?: gateway.origin

    // ---- multi-host Work Desk (android-lead#68) ----
    // Every saved, paired origin of this profile besides the primary. Each is read on its own;
    // an unreachable one only changes its reach row.
    val secondaries: List<String> get() = gateway.savedOrigins.filter { DeskPointers.normalize(it) != DeskPointers.normalize(gateway.origin) && gateway.credentials.paired(it) }
    val reach = mutableStateMapOf<String, Fleet.Host>()
    val hostInfos = mutableStateMapOf<String, HostInfo>()
    val remoteStates = mutableStateMapOf<String, Map<String, StateResponse>>()
    val remoteOpen = mutableStateMapOf<String, List<AttentionRecord>>()
    val remoteSurfaces = mutableStateMapOf<String, List<Surface>>()
    // Every paired host's reports in one list, each record carrying its origin (#259).
    val fleetSurfaces: List<Surface> get() = Reports.merge(mapOf(gateway.origin to surfaces) + secondaries.associateWith { remoteSurfaces[DeskPointers.normalize(it)].orEmpty() })
    fun surface(key: String): Surface? = fleetSurfaces.firstOrNull { it.key == key } ?: Reports.parse(key, gateway.origin).let { (o, id) -> fleetSurfaces.firstOrNull { it.id == id && DeskPointers.normalize(it.origin) == o } }
    // Short human name of a saved host: verified id when known, else the origin's host part.
    fun hostLabel(origin: String): String = fleet.firstOrNull { DeskPointers.normalize(it.origin) == DeskPointers.normalize(origin) }?.label ?: Fleet.tag(origin)
    fun hostFor(origin: String): HostInfo? = if (origin.isBlank() || DeskPointers.normalize(origin) == DeskPointers.normalize(gateway.origin)) host else hostInfos[DeskPointers.normalize(origin)]
    val fleet: List<Fleet.Host> get() = listOf(gateway.origin).plus(secondaries).map { o -> reach[DeskPointers.normalize(o)] ?: Fleet.Host(o) }
    val workToday: Fleet.WorkToday get() = Fleet.workToday(
        mapOf(gateway.origin to states.values.flatMap { st -> st.threads.flatMap { it.sessions } + st.sessions }.distinctBy { it.id }) +
            remoteStates.mapValues { (_, m) -> m.values.flatMap { st -> st.threads.flatMap { it.sessions } + st.sessions }.distinctBy { it.id } },
        fleet, System.currentTimeMillis(),
    )

    private suspend fun refreshSecondary(origin: String) {
        val key = DeskPointers.normalize(origin)
        val remote = apiFor(origin)
        val before = reach[key] ?: Fleet.Host(origin)
        try {
            coroutineScope {
                val info = async { runCatching { remote.host() }.getOrNull() }
                val spaces = async { remote.editspaces() }
                val openList = async { runCatching { remote.attention("open") }.getOrNull() }
                // Reports are optional per host: a gateway without the route contributes none (#259).
                val boards = async { runCatching { remote.surfaces().surfaces }.getOrNull() }
                val names = spaces.await().editspaces.map { it.name }
                val loaded = names.map { name -> async { name to runCatching { remote.state(name) }.getOrNull() } }.awaitAll()
                remoteStates[key] = loaded.mapNotNull { (n, st) -> st?.let { n to it } }.toMap()
                openList.await()?.let { list -> remoteOpen[key] = list.records.map { it.copy(origin = origin) } }
                boards.await()?.let { remoteSurfaces[key] = it }
                syncPins(origin)
                info.await()?.let { hi ->
                    val self = prefs.getString("host.self:$key", null) ?: hi.self
                    hostInfos[key] = if (self != null) hi.copy(self = self) else hi
                }
                val now = System.currentTimeMillis()
                reach[key] = before.copy(reach = Fleet.Reach.Ok, id = hostInfos[key]?.let { it.self ?: it.id }, lastSeen = now, checkedAt = now, error = null)
            }
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            reach[key] = before.copy(reach = Fleet.classify(error), checkedAt = System.currentTimeMillis(), error = error.message)
        }
    }
    private val prefs = app.getSharedPreferences("desk", Context.MODE_PRIVATE)

    var link by mutableStateOf(if (gateway.paired) Link.Connecting else Link.Unpaired)
        private set
    var lastError by mutableStateOf<String?>(null)
        private set
    var updatedAt by mutableStateOf(0L)
        private set
    var now by mutableStateOf(System.currentTimeMillis())
        private set

    var editspaces by mutableStateOf<List<String>>(emptyList())
        private set
    var projects by mutableStateOf<List<AttentionProject>>(emptyList())
        private set
    val states = mutableStateMapOf<String, StateResponse>()
    var open by mutableStateOf<List<AttentionRecord>>(emptyList())
        private set
    var snoozed by mutableStateOf<List<AttentionRecord>>(emptyList())
        private set
    var history by mutableStateOf<List<AttentionRecord>>(emptyList())
        private set
    var agents by mutableStateOf<List<Agent>>(emptyList())
        private set
    var operator by mutableStateOf(false)
        private set
    var surfaces by mutableStateOf<List<Surface>>(emptyList())
        private set
    // Verified host identity of the current gateway (null until read, or when the route is absent).
    var host by mutableStateOf<HostInfo?>(null)
        private set
    // Verified machine id of the current gateway, learned from delivery/wake-event `host` fields
    // (the federation registry's `self`); persisted per origin.
    private var hostSelf: String?
        get() = prefs.getString("host.self:${DeskPointers.normalize(gateway.origin)}", null)
        set(value) { prefs.edit().putString("host.self:${DeskPointers.normalize(gateway.origin)}", value).apply() }
    private fun learnHost(id: String?) {
        if (id.isNullOrBlank() || Hosts.glyph(id) == null || hostSelf == id) return
        hostSelf = id
        host = host?.copy(self = id) ?: HostInfo(self = id)
    }
    // Notification reconciler state: the device ledger (tag → stamp) persisted per phone, and
    // a deep link waiting to be shown once the record is loaded.
    private val notifier = Notifier(app)
    private var ledger: Map<String, Int> = prefs.getString("notify.ledger", null)
        ?.let { runCatching { ai.opencode.desk.net.json.decodeFromString(MapSerializer(String.serializer(), Int.serializer()), it) }.getOrNull() }.orEmpty()
    var deepLink by mutableStateOf<Reconciler.Target?>(null)
    var deepLinkRevision by mutableStateOf<Int?>(null)
    var notificationsError by mutableStateOf<String?>(null)
        private set
    var surfacesError by mutableStateOf<String?>(null)
        private set

    // Project filter persists across launches; empty = all projects.
    var filter by mutableStateOf<Set<String>>(prefs.getStringSet("filter", emptySet())?.filterNotNull()?.toSet() ?: emptySet())
        private set

    val details = mutableStateMapOf<String, AgentDetail>()
    // Inputs this phone sent, by session, from tap to handled (see Outbox).
    val outbox = mutableStateMapOf<String, List<Pending>>()
    private val kv = object : KeyValueWithKeys {
        override fun get(key: String) = prefs.getString(key, null)
        override fun put(key: String, value: String?) { prefs.edit().apply { if (value == null) remove(key) else putString(key, value) }.apply() }
        override fun keys() = prefs.all.keys.toList()
    }
    // Message ids of this phone's own sends, persisted so "you" survives a restart.
    private val sent = SentLedger(kv)
    // Durable sends (text + normalised image bytes) so a kill mid-send can be retried verbatim.
    val blobs = FileBlobStore(app.filesDir)
    private val durable = OutboxStore(kv, blobs)
    private val pinStore = PinStore(kv)
    var pins by mutableStateOf(pinStore.adopt(gateway.origin))
        private set
    // Images picked for the next send, per session, already normalised and stored under a
    // reserved requestID so the send can be retried byte-for-byte.
    // Drafts are durable per (origin, session): text + attachments + reserved requestID
    // (DraftStore); this map mirrors the current origin's entries for Compose.
    private val draftStore = DraftStore(kv)
    val drafts = mutableStateMapOf<String, Draft>()
    private fun loadDrafts() { drafts.clear(); (listOf(gateway.origin) + secondaries).forEach { o -> draftStore.list(o).forEach { drafts[it.sessionID] = it } } }
    private fun saveDraft(draft: Draft) { if (draft.empty) drafts.remove(draft.sessionID) else drafts[draft.sessionID] = draft; draftStore.put(draft) }
    fun draftText(sessionID: String): String = drafts[sessionID]?.text.orEmpty()
    fun setDraftText(sessionID: String, text: String) {
        val current = drafts[sessionID] ?: Draft(if (sessionID == DESK_DRAFT) gateway.origin else originOf(sessionID), sessionID, UUID.randomUUID().toString())
        if (current.text == text) return
        saveDraft(current.copy(text = text, updatedAt = System.currentTimeMillis()))
    }
    val mine = mutableStateMapOf<String, Set<String>>()
    private fun remember(sessionID: String, items: List<Pending>) {
        items.filter { it.author == null && it.messageID != null }.forEach { sent.record(sessionID, it.messageID!!) }
        mine[sessionID] = sent.mine(sessionID)
    }
    val deskMessages = mutableStateMapOf<String, List<MessageWithParts>>()
    val deskReceipts = mutableStateMapOf<String, List<InputReceipt>>()

    val nudges = MutableSharedFlow<Unit>(extraBufferCapacity = 1)
    private var loop: Job? = null
    private var events: Job? = null

    init {
        loadDrafts()
        restoreOutbox()
        if (gateway.paired) connect()
        viewModelScope.launch { while (isActive) { now = System.currentTimeMillis(); delay(10_000) } }
    }

    fun filterProjects(value: Set<String>) {
        filter = value
        prefs.edit().putStringSet("filter", value).apply()
    }

    val filteredOpen get() = open.filter { filter.isEmpty() || it.editspace in filter }
    val filteredAgents get() = agents.filter { filter.isEmpty() || it.editspace in filter }
    // Findability (SPEC-0.1.19): query/sort/chips are a view over the list only; the open
    // conversation and drafts are untouched.
    var agentQuery by mutableStateOf("")
    var agentSort by mutableStateOf(Finder.Sort.Recent)
    var agentChips by mutableStateOf<Set<Finder.Chip>>(emptySet())
    private val stampSerializer = MapSerializer(String.serializer(), Long.serializer())
    private fun stamps(key: String): Map<String, Long> = prefs.getString(key, null)?.let { runCatching { ai.opencode.desk.net.json.decodeFromString(stampSerializer, it) }.getOrNull() }.orEmpty()
    // Session id -> ms of my last human message (from this device's sends); agent key -> ms last opened here.
    var lastSent by mutableStateOf(stamps("finder.lastSent"))
        private set
    var opened by mutableStateOf(stamps("finder.opened"))
        private set
    fun markOpened(key: String) {
        opened = (opened + (key to System.currentTimeMillis())).entries.sortedByDescending { it.value }.take(50).associate { it.key to it.value }
        prefs.edit().putString("finder.opened", ai.opencode.desk.net.json.encodeToString(stampSerializer, opened)).apply()
    }
    private fun markSent(sessionID: String) {
        lastSent = (lastSent + (sessionID to System.currentTimeMillis())).entries.sortedByDescending { it.value }.take(200).associate { it.key to it.value }
        prefs.edit().putString("finder.lastSent", ai.opencode.desk.net.json.encodeToString(stampSerializer, lastSent)).apply()
    }
    val signals: Finder.Signals get() = Finder.Signals(
        pinned = pins.mapNotNull { pin -> agents.firstOrNull { it.pin == pin || (PinSync.ref(pin) != null && PinSync.ref(it.pin) == PinSync.ref(pin) && it.origin.let { o -> o.isBlank() || DeskPointers.normalize(o) == DeskPointers.normalize(gateway.origin) }) }?.key }.toSet(),
        needsYou = open.mapNotNull { rec -> agents.firstOrNull { it.editspace == rec.editspace && it.lane == rec.lane }?.key }.toSet(),
        lastSent = lastSent,
        opened = opened,
    )
    val searchedAgents get() = Finder.apply(filteredAgents, agentQuery, agentSort, agentChips, signals)
    val conversations get() = Finder.conversations(filteredAgents, signals)
    // When the last refresh failed: the list is the last snapshot, shown with "offline since".
    var offlineSince by mutableStateOf(0L)
        private set

    // A row by key, or a synthetic row for an older session of a lane ("<es>#<sessionID>",
    // rollover history) so it is openable without being listed twice.
    fun agent(key: String): Agent? = agents.firstOrNull { it.key == key } ?: Agents.historyRow(agents, key)

    // Entries composed for this origin come back as Uncertain: the POST may or may not have
    // landed before the process died, and the same requestID makes the retry safe either way.
    private fun restoreOutbox() {
        (listOf(gateway.origin) + secondaries).flatMap { durable.list(it) }.forEach { entry ->
            val item = Pending(entry.requestID, entry.sessionID, entry.text, entry.delivery, SendState.Uncertain, error = "app restarted", createdAt = entry.createdAt, images = entry.images.size)
            outbox[entry.sessionID] = outbox[entry.sessionID].orEmpty().filter { it.requestID != entry.requestID } + item
        }
    }

    // ---- connection ----

    // The service token is stored before pairing so the pair request itself carries it.
    suspend fun pair(origin: String, code: String, access: AccessToken?): String? {
        gateway.origin = origin
        desk = pointers.get(origin)
        pins = pinStore.adopt(origin)
        outbox.clear(); loadDrafts()
        restoreOutbox()
        if (access != null) gateway.saveAccessToken(access)
        return runCatching { gateway.pair(code) }.fold(
            onSuccess = { ok -> if (ok) { connect(); null } else "That code was not accepted." },
            onFailure = {
                if (it is AccessRequired) "This server is behind Cloudflare Access. Add the Access service token (client ID and secret) and pair again."
                else it.message ?: "Could not reach the gateway."
            },
        )
    }

    // ---- pairing over the local network (LocalPairing.kt) ----

    /** A sheep://pair link the Camera (or another app) opened us with; ConnectScreen takes it. */
    var pendingLink by mutableStateOf<String?>(null)
    var localBusy by mutableStateOf<String?>(null)
        private set
    var localError by mutableStateOf<String?>(null)
    /** How long pairing keeps trying to reach the Mac before it gives up (the health probe only). */
    var reachFor = 20_000L

    val deviceID: String get() = prefs.getString("device.id", null) ?: java.util.UUID.randomUUID().toString().also { prefs.edit().putString("device.id", it).apply() }

    /** Pairs from a QR link (or the typed code for a Nearby Mac). Returns null when paired, else why not. */
    suspend fun pairLocal(lan: String, pin: String?, code: String, expectHost: String?, add: Boolean = false): String? {
        val origin = lan.trim().trimEnd('/')
        val view = gateway.at(origin)
        val before = gateway.credentials.pin(origin)
        val wasPaired = gateway.credentials.paired(origin)
        localBusy = expectHost?.ifBlank { null } ?: Fleet.tag(origin); localError = null
        // A pin stays once the Mac has handed over a pairing for it, whatever happens after.
        fun undo() { if (!wasPaired && !gateway.credentials.paired(origin)) gateway.credentials.savePin(origin, before) }
        try {
            val key = pin ?: kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) { ai.opencode.desk.net.LanTrust.learn(gateway.client, origin) }
            gateway.credentials.savePin(origin, key)
            // The health probe carries no proof, so retrying it spends none of the code's tries.
            val deadline = System.currentTimeMillis() + reachFor
            while (true) {
                val why = runCatching { if (view.health()) null else "it didn't answer as expected" }.getOrElse { reason(it) }
                if (why == null) break
                if (why.startsWith("untrusted")) { undo(); return "${Fleet.tag(origin)} answered with a different key than the QR code's. Nothing was sent." }
                if (System.currentTimeMillis() >= deadline) { undo(); return "Can't reach the Mac at ${Fleet.tag(origin)}: $why" }
                kotlinx.coroutines.delay(1500)
            }
            val (status, body) = view.devicePair(deviceID, android.os.Build.MODEL ?: "Android", LocalPairing.proof(code, key, deviceID))
            val answer = runCatching { ai.opencode.desk.net.json.parseToJsonElement(body) as? kotlinx.serialization.json.JsonObject }.getOrNull()
            fun field(name: String) = (answer?.get(name) as? kotlinx.serialization.json.JsonPrimitive)?.content
            LocalPairing.explain(status, field("error"))?.let { undo(); return it }
            val host = field("host") ?: ""
            if (!expectHost.isNullOrBlank() && host != expectHost) { gateway.credentials.forget(origin); return "That Mac says it is \"$host\", not \"$expectHost\". Nothing was kept." }
            if (!gateway.credentials.paired(origin)) { undo(); return "The Mac didn't hand over a pairing." }
            if (add) { gateway.credentials.touch(origin); nudges.tryEmit(Unit) } else switchOrigin(origin)
            return null
        } catch (e: kotlinx.coroutines.CancellationException) { undo(); throw e
        } catch (e: Exception) { undo(); return "Can't reach the Mac at ${Fleet.tag(origin)}: ${reason(e)}"
        } finally { localBusy = null }
    }

    suspend fun pairLink(link: String): String? {
        val parsed = LocalPairing.parse(link) ?: return "That isn't a Sheep pairing link."
        val code = parsed.code ?: return "That link has no code. Type the code sheep-pair shows."
        return pairLocal(parsed.lan, parsed.pin, code, parsed.host, add = false).also { localError = it }
    }

    private fun reason(e: Throwable): String {
        var t: Throwable? = e
        while (t != null) { if (t.message?.contains("untrusted key") == true) return "untrusted key"; t = t.cause }
        return when (e) {
            is java.net.UnknownHostException -> "this network doesn't know that name (${e.message})"
            is java.net.ConnectException -> "the connection was refused or has no route (${e.message})"
            is java.net.SocketTimeoutException -> "no answer in time"
            else -> e.message ?: e.javaClass.simpleName
        }
    }

    // Pair one more host for this profile without leaving the current one (multi-host Work Desk).
    suspend fun addHost(origin: String, code: String, access: AccessToken?): String? {
        val view = gateway.at(origin)
        if (access != null) view.saveAccessToken(access)
        return runCatching { view.pair(code) }.fold(
            onSuccess = { ok -> if (ok) { gateway.credentials.touch(origin); nudges.tryEmit(Unit); null } else "That code was not accepted." },
            onFailure = {
                if (it is AccessRequired) "This server is behind Cloudflare Access. Add the Access service token (client ID and secret) and pair again."
                else it.message ?: "Could not reach the gateway."
            },
        )
    }

    // Switch to another saved (already paired) origin without a code.
    fun switchOrigin(origin: String) {
        loop?.cancel(); events?.cancel()
        gateway.origin = origin
        gateway.credentials.touch(origin)
        states.clear(); open = emptyList(); agents = emptyList(); surfaces = emptyList(); host = null
        reach.clear(); hostInfos.clear(); remoteStates.clear(); remoteOpen.clear(); remoteSurfaces.clear(); remotePins.clear(); apis.clear(); operators.clear()
        desk = pointers.get(origin); deskBusy = false
        pins = pinStore.adopt(origin)
        outbox.clear(); loadDrafts()
        restoreOutbox()
        if (gateway.paired) connect() else link = Link.Unpaired
    }

    fun unpair() {
        loop?.cancel(); events?.cancel()
        gateway.forget()
        Settings.setStayConnected(getApplication(), false)
        StayConnectedService.sync(getApplication())
        states.clear(); open = emptyList(); agents = emptyList(); surfaces = emptyList(); host = null
        desk = null; deskBusy = false
        outbox.clear(); drafts.clear(); pins = emptyList()
        link = Link.Unpaired
    }

    val connected: Boolean get() = loop?.isActive == true

    fun connect() {
        link = Link.Connecting
        loop?.cancel()
        loop = viewModelScope.launch {
            while (isActive) {
                refresh()
                // Nudges from the dashboard event stream shorten the wait; otherwise poll.
                withTimeoutOrNull(if (link == Link.Online) 20_000 else 5_000) { nudges.first() }
            }
        }
        events?.cancel()
        events = viewModelScope.launch(Dispatchers.IO) {
            var backoff = 1_000L
            while (isActive) {
                runCatching {
                    gateway.stream("/es/api/notification-events") { data -> if (Push.refetchOn(data)) nudges.tryEmit(Unit) }
                }.onFailure {
                    if (it is PairingRequired) { link = Link.Unpaired; return@launch }
                    if (it is AccessRequired) link = Link.Access
                }
                delay(backoff)
                backoff = (backoff * 2).coerceAtMost(30_000)
            }
        }
    }

    // Session id -> "Codex" / "Claude Code". The dashboard doesn't say which program runs a
    // session, so each directory's OpenCode session list is read once (the label never changes).
    val harness = androidx.compose.runtime.mutableStateMapOf<String, String>()
    private val harnessLooked = HashMap<String, Long>()
    private fun learnHarness(rows: List<Agent>) {
        val now = System.currentTimeMillis()
        val wanted = rows.filter { a -> a.session != null && (a.sessions + listOfNotNull(a.session)).any { it.id !in harness } }
            .groupBy { it.origin to it.directory }.keys.filter { (o, d) -> d.isNotBlank() && now - (harnessLooked["$o|$d"] ?: 0L) > 300_000 }
        wanted.forEach { (o, d) ->
            harnessLooked["$o|$d"] = now
            viewModelScope.launch { runCatching { apiFor(o).sessions(d, 200) }.getOrNull()?.forEach { s -> Harness.of(s.version, s.agent)?.let { harness[s.id] = it } } }
        }
    }
    fun harnessOf(agent: Agent): String? = agent.session?.id?.let { harness[it] }

    suspend fun refresh() {
        val others = viewModelScope.launch { secondaries.forEach { o -> launch { refreshSecondary(o) } } }
        val primaryKey = DeskPointers.normalize(gateway.origin)
        try {
            coroutineScope {
                val spaces = async { api.editspaces() }
                val hostInfo = async { runCatching { api.host() }.getOrNull() }
                val openList = async { api.attention("open") }
                val snoozedList = async { api.attention("snoozed") }
                val historyList = async { api.attention("history", limit = 60) }
                val session = async { runCatching { api.operator() }.getOrNull() }
                // Surfaces are optional: an older gateway without the route leaves the section empty.
                val boards = async { runCatching { api.surfaces() } }
                hostInfo.await()?.let { info ->
                    // The gateway reports "local" for itself; the federation registry's own id rides on
                    // mail deliveries (`host`) and wake events. Learn it once per origin and keep it.
                    val learned = hostSelf ?: info.self
                    host = if (learned != null) info.copy(self = learned) else info
                }
                val names = spaces.await().editspaces.map { it.name }
                editspaces = names
                val loaded = names.map { name -> async { name to runCatching { api.state(name) }.getOrNull() } }.awaitAll()
                loaded.forEach { (name, state) -> if (state != null) states[name] = state }
                val attention = openList.await()
                open = attention.records.sortedWith(compareBy({ it.kind != "blocker" }, { -it.updated_at }))
                projects = attention.projects
                snoozed = snoozedList.await().records
                history = historyList.await().records.sortedByDescending { it.updated_at }
                operator = session.await()?.operator == true
                boards.await().fold({ surfaces = it.surfaces.sortedWith(compareBy({ !it.unseen }, { -it.updated_at })); surfacesError = null }, { surfacesError = it.message })
                // One reconcile per refresh, over this origin only; all sources (nudge, poll, resume) land here.
                val requests = runCatching { api.notifications().notifications }.onFailure { notificationsError = it.message }.getOrDefault(emptyList())
                reconcileNotifications(attention.records + snoozedList.await().records + historyList.await().records, requests)
                agents = deriveAgents()
                learnHarness(agents)
                syncPins(gateway.origin)
            }
            updatedAt = System.currentTimeMillis()
            lastError = null
            link = Link.Online
            reach[primaryKey] = (reach[primaryKey] ?: Fleet.Host(gateway.origin)).copy(reach = Fleet.Reach.Ok, id = host?.let { it.self ?: it.id }, lastSeen = updatedAt, checkedAt = updatedAt, error = null)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: PairingRequired) {
            link = Link.Unpaired
            reach[primaryKey] = (reach[primaryKey] ?: Fleet.Host(gateway.origin)).copy(reach = Fleet.Reach.Profile, checkedAt = System.currentTimeMillis(), error = error.message)
        } catch (error: AccessRequired) {
            lastError = error.message
            link = Link.Access
            reach[primaryKey] = (reach[primaryKey] ?: Fleet.Host(gateway.origin)).copy(reach = Fleet.Reach.Auth, checkedAt = System.currentTimeMillis(), error = error.message)
        } catch (error: Exception) {
            Log.w("Desk", "refresh failed: ${error.javaClass.simpleName}: ${error.message}")
            lastError = error.message
            if (link != Link.Offline) offlineSince = System.currentTimeMillis()
            link = Link.Offline
            reach[primaryKey] = (reach[primaryKey] ?: Fleet.Host(gateway.origin)).copy(reach = Fleet.classify(error), checkedAt = System.currentTimeMillis(), error = error.message)
        }
        others.join()
        agents = deriveAgents()
    }

    private var baselined = false

    private fun reconcileNotifications(records: List<AttentionRecord>, requests: List<ai.opencode.desk.model.Notification>) {
        val origin = DeskPointers.normalize(gateway.origin)
        // First read after process start is the baseline: the ledger catches up, nothing posts.
        val quiet = !baselined
        baselined = true
        val result = Reconciler.reconcile(
            origin,
            records.map { Reconciler.Record(it.editspace, it.id, it.revision, it.title, it.status, it.content_revision, it.delivery_state, it.answer?.answered_at) },
            requests.map { Reconciler.Request(it.kind, it.editspace, it.id, it.session, it.title) },
            ledger, System.currentTimeMillis(),
        )
        ledger = result.ledger
        prefs.edit().putString("notify.ledger", ai.opencode.desk.net.json.encodeToString(MapSerializer(String.serializer(), Int.serializer()), ledger)).apply()
        if (Push.shouldPost(quiet, Settings.notifications(getApplication()))) notifier.apply(result.actions)
    }

    // A notification tap. Refused when the tag's origin is not this instance's pairing
    // (the other profile owns it); otherwise the record is shown once loaded, and a moved
    // revision or a status that left open shows the current state rather than a stale prompt.
    fun openDeepLink(target: Reconciler.Target, revision: Int): Boolean {
        if (target.origin != DeskPointers.normalize(gateway.origin)) return false
        deepLink = target; deepLinkRevision = revision
        nudges.tryEmit(Unit)
        return true
    }

    private fun deriveAgents(): List<Agent> {
        val primary = states.flatMap { (es, state) -> Agents.derive(es, state).map { it.copy(origin = gateway.origin) } }
        val remote = secondaries.flatMap { o ->
            val prefix = Fleet.keyPrefix(o, gateway.origin)
            remoteStates[DeskPointers.normalize(o)].orEmpty().flatMap { (es, state) -> Agents.derive(es, state).map { it.copy(key = prefix + it.key, origin = o) } }
        }
        return (primary + remote).sortedWith(compareBy({ !it.busy }, { -it.activityAt }))
    }
    // Needs you across every reachable host; each record remembers its origin for actions.
    val fleetOpen: List<AttentionRecord> get() = (open.map { it.copy(origin = gateway.origin) } + secondaries.flatMap { remoteOpen[DeskPointers.normalize(it)].orEmpty() }).sortedWith(compareBy({ it.kind != "blocker" }, { -it.updated_at }))

    // ---- attention actions ----
    // Every write goes through the operator session; a 401 means the 8 h cookie lapsed.
    private val operators = HashSet<String>()
    private suspend fun <T> asOperator(origin: String = gateway.origin, block: suspend () -> T): T {
        val remote = apiFor(origin)
        val key = DeskPointers.normalize(origin)
        val have = if (key == DeskPointers.normalize(gateway.origin)) operator else key in operators
        if (!have) { remote.bootstrapOperator(); if (key == DeskPointers.normalize(gateway.origin)) operator = true else operators.add(key) }
        return try { block() } catch (error: GatewayError) {
            if (error.code != 401) throw error
            remote.bootstrapOperator(); if (key == DeskPointers.normalize(gateway.origin)) operator = true else operators.add(key)
            block()
        }
    }

    suspend fun act(record: AttentionRecord, action: suspend Api.(AttentionRecord) -> AttentionRecord): Result<AttentionRecord> =
        runCatching { asOperator(record.origin.ifBlank { gateway.origin }) { apiFor(record.origin).action(record) } }.onSuccess { updated ->
            open = open.map { if (it.id == updated.id) updated else it }.filter { it.status == "open" }
            val key = DeskPointers.normalize(record.origin)
            remoteOpen[key]?.let { list -> remoteOpen[key] = list.map { if (it.id == updated.id) updated.copy(origin = record.origin) else it }.filter { it.status == "open" } }
            nudges.tryEmit(Unit)
        }.onFailure { nudges.tryEmit(Unit) }

    // ---- agent detail ----
    fun load(agent: Agent) {
        val session = agent.session ?: return
        viewModelScope.launch {
            val previous = details[agent.key]
            val detail = runCatching {
                coroutineScope {
                    val remote = apiFor(agent.origin)
                    val page = async { remote.page(session.id, session.directory, 30, null) }
                    val todos = async { runCatching { remote.todos(session.id, session.directory) }.getOrDefault(emptyList()) }
                    val receipts = async { runCatching { remote.receipts(session.id, session.directory).items }.getOrNull() }
                    val work = async { runCatching { remote.currentWork(session.id, session.directory) }.getOrNull() }
                    val mail = async { runCatching { remote.mail(agent.editspace, agent.lane, session.id).messages }.getOrDefault(emptyList()) }
                    val wakes = async { runCatching { remote.wakeEvents(agent.editspace, session.id).events }.getOrDefault(emptyList()) }
                    val newest = page.await()
                    val older = previous?.messages.orEmpty()
                    AgentDetail(
                        messages = mergeNewest(older, newest.items),
                        todos = todos.await(), receipts = receipts.await() ?: previous?.receipts.orEmpty(), receiptsFresh = receipts.await() != null, work = work.await(), loadedAt = System.currentTimeMillis(),
                        // Keep the deeper cursor when older pages are already loaded.
                        cursor = if (previous != null && older.size > newest.items.size) previous.cursor else newest.cursor,
                        mail = mail.await(), wakeEvents = wakes.await(),
                    ).also { d ->
                        learnHost(d.mail.flatMap { m -> m.deliveries }.firstNotNullOfOrNull { it.host } ?: d.wakeEvents.firstNotNullOfOrNull { it.host })
                    }
                }
            }.getOrElse { AgentDetail(error = it.message, loadedAt = System.currentTimeMillis(), messages = previous?.messages.orEmpty(), cursor = previous?.cursor) }
            details[agent.key] = detail
            outbox[session.id] = Outbox.reconcile(outbox[session.id].orEmpty(), detail.receipts.takeIf { detail.receiptsFresh }, detail.messages.map { it.info.id }.toSet())
            remember(session.id, outbox[session.id].orEmpty())
            release(outbox[session.id].orEmpty())
            confirmDrafts(session.id)
        }
    }

    fun loadOlder(agent: Agent) {
        val session = agent.session ?: return
        val detail = details[agent.key] ?: return
        val cursor = detail.cursor ?: return
        if (detail.loadingOlder) return
        details[agent.key] = detail.copy(loadingOlder = true)
        viewModelScope.launch {
            val page = runCatching { apiFor(agent.origin).page(session.id, session.directory, 40, cursor) }.getOrNull()
            val current = details[agent.key] ?: return@launch
            details[agent.key] = if (page == null) current.copy(loadingOlder = false)
            else current.copy(messages = page.items + current.messages.filter { m -> page.items.none { it.info.id == m.info.id } }, cursor = page.cursor, loadingOlder = false)
        }
    }

    // Local echo first, then the durable POST. The requestID is fixed at tap time so a retry
    // after a timeout cannot double-admit: Core returns the original receipt for the same ID.
    private suspend fun send(sessionID: String, directory: String, text: String, delivery: String, requestID: String = UUID.randomUUID().toString(), origin: String = originOf(sessionID), after: () -> Unit = {}): Pending {
        // The durable entry is written before the first attempt and reused verbatim by retries.
        val entry = durable.get(origin, requestID) ?: OutboxEntry(
            requestID, origin, sessionID, directory, text, delivery,
            images = drafts[sessionID]?.takeIf { it.requestID == requestID }?.images.orEmpty(), createdAt = System.currentTimeMillis(),
        ).also { durable.put(it) }
        val existing = outbox[sessionID].orEmpty().firstOrNull { it.requestID == requestID }
        val item = existing?.copy(state = SendState.Sending, error = null, attempts = existing.attempts + 1)
            ?: Pending(requestID, sessionID, entry.text, entry.delivery, SendState.Sending, createdAt = entry.createdAt, images = entry.images.size)
        outbox[sessionID] = outbox[sessionID].orEmpty().filter { it.requestID != requestID } + item
        val result = runCatching {
            val images = withContext(Dispatchers.IO) { durable.payload(entry) }
            apiFor(origin).input(sessionID, entry.directory, entry.text, entry.delivery, requestID = requestID, images = images)
        }
        val settled = result.fold(
            onSuccess = { item.copy(state = Outbox.fromReceipt(it), messageID = it.messageID) },
            onFailure = { error ->
                when {
                    error is GatewayError && error.code in 400..499 -> item.copy(state = SendState.Failed, error = AttentionInput.ledgerError(error.body, error.message ?: "rejected"))
                    // Timeouts, resets and 5xx: the server may or may not have admitted it. Same ID retries safely.
                    else -> item.copy(state = SendState.Uncertain, error = error.message)
                }
            },
        )
        outbox[sessionID] = outbox[sessionID].orEmpty().map { if (it.requestID == requestID) settled else it }
        remember(sessionID, listOf(settled))
        // The draft survives a failed or unconfirmed send; only a confirmed accept clears it.
        if (settled.state == SendState.Accepted || settled.state == SendState.Presented || settled.state == SendState.Handled) {
            markSent(sessionID)
            draftStore.clear(origin, sessionID, requestID)
            drafts[sessionID]?.takeIf { it.requestID == requestID }?.let { drafts.remove(sessionID) }
        }
        after()
        return settled
    }

    suspend fun steer(agent: Agent, text: String, delivery: String): Result<Pending> {
        val session = agent.session ?: return Result.failure(IllegalStateException("This lane has no session yet"))
        return Result.success(send(session.id, session.directory, text, delivery, requestID(session.id)) { load(agent) })
    }

    suspend fun retry(item: Pending): Pending {
        // Retry only what was composed for this gateway; an entry from another host is never replayed here.
        val origin = originOf(item.sessionID)
        val entry = durable.get(origin, item.requestID)
        val directory = entry?.directory ?: agents.firstOrNull { it.session?.id == item.sessionID }?.session?.directory ?: desk?.takeIf { it.id == item.sessionID }?.directory
            ?: return item.copy(state = SendState.Failed, error = "session not found")
        // Reconcile by requestID before any second POST: a receipt means the first one landed.
        val receipts = runCatching { apiFor(origin).receipts(item.sessionID, directory).items }.getOrNull()
        if (receipts != null) when (val plan = Outbox.retryPlan(item, receipts)) {
            is Outbox.Plan.Confirm -> {
                val confirmed = item.copy(state = Outbox.fromReceipt(plan.receipt), messageID = plan.receipt.messageID, error = null)
                outbox[item.sessionID] = outbox[item.sessionID].orEmpty().map { if (it.requestID == item.requestID) confirmed else it }
                remember(item.sessionID, listOf(confirmed))
                markSent(item.sessionID)
                draftStore.clear(origin, item.sessionID, item.requestID)
                drafts[item.sessionID]?.takeIf { it.requestID == item.requestID }?.let { drafts.remove(item.sessionID) }
                agents.firstOrNull { it.session?.id == item.sessionID }?.let(::load) ?: loadDesk()
                return confirmed
            }
            is Outbox.Plan.Resend -> Unit
        }
        return send(item.sessionID, directory, item.text, item.delivery, item.requestID, origin) {
            agents.firstOrNull { it.session?.id == item.sessionID }?.let(::load) ?: loadDesk()
        }
    }

    fun dismiss(item: Pending) {
        outbox[item.sessionID] = outbox[item.sessionID].orEmpty().filter { it.requestID != item.requestID }
        durable.remove(gateway.origin, item.requestID)
    }

    private fun confirmDrafts(sessionID: String) {
        val draft = drafts[sessionID] ?: return
        val proven = outbox[sessionID].orEmpty().firstOrNull { it.requestID == draft.requestID && it.state != SendState.Sending && !it.retryable }
        if (proven != null) { draftStore.clear(gateway.origin, sessionID, draft.requestID); drafts.remove(sessionID) }
    }

    // Stored bytes are released as soon as the server has handled the input.
    private fun release(items: List<Pending>) {
        items.filter { it.done || (it.author == null && it.state == SendState.Presented) }.forEach { durable.remove(gateway.origin, it.requestID) }
    }

    // ---- image drafts ----
    // Normalises off the main thread once at pick time and stores the bytes under the send's
    // reserved requestID, so the later POST (and any retry) reads identical bytes.
    suspend fun attach(sessionID: String, uris: List<android.net.Uri>): String? {
        val draft = drafts[sessionID] ?: Draft(gateway.origin, sessionID, UUID.randomUUID().toString())
        if (draft.images.size + uris.size > ImagePolicy.MAX_COUNT) return "At most ${ImagePolicy.MAX_COUNT} images are supported"
        val added = mutableListOf<StoredImage>()
        for ((offset, uri) in uris.withIndex()) {
            val normalized = withContext(Dispatchers.Default) { ImageIO.normalize(getApplication(), uri) }.getOrElse { return it.message ?: "Could not read image" }
            val index = draft.images.size + offset
            val path = withContext(Dispatchers.IO) { durable.store(draft.requestID, index, normalized.mime, normalized.bytes) }
            added += StoredImage(path, normalized.mime, normalized.bytes.size.toLong(), normalized.width, normalized.height)
        }
        val next = draft.copy(images = draft.images + added, updatedAt = System.currentTimeMillis())
        ImagePolicy.issue(next.images)?.let { issue -> added.forEach { blobs.delete(it.path) }; return issue }
        saveDraft(next)
        return null
    }

    fun detach(sessionID: String, image: StoredImage) {
        val draft = drafts[sessionID] ?: return
        blobs.delete(image.path)
        val next = draft.copy(images = draft.images - image, updatedAt = System.currentTimeMillis())
        if (next.empty) blobs.deleteAll("outbox/${draft.requestID}/")
        saveDraft(next)
    }

    fun requestID(sessionID: String) = drafts[sessionID]?.requestID ?: UUID.randomUUID().toString()
    // Dimensions learned from the first decode of a transcript image on this device, by part id,
    // so a later mount reserves the exact box (CHAT-PARTS §3 interim).
    val imageDims = mutableStateMapOf<String, Pair<Int, Int>>()
    fun storedImages(requestID: String): List<StoredImage> = durable.get(gateway.origin, requestID)?.images.orEmpty()
    // Stored images for a transcript message this phone sent (by its message id), while the outbox record exists.
    fun storedImagesForMessage(sessionID: String, messageID: String): List<StoredImage> =
        outbox[sessionID].orEmpty().firstOrNull { it.messageID == messageID }?.let { storedImages(it.requestID) }.orEmpty()

    // ---- pins ----
    // A host with a shared pin store (#268) owns its pins: reads are its listing, writes go to it
    // only. A host without the route keeps the phone-local list, as before.
    private val pinHosts = HashMap<String, PinSync.Host>()
    private fun pinHost(key: String): PinSync.Host = pinHosts.getOrPut(key) {
        prefs.getString("pinsync:$key", null)?.let { runCatching { ai.opencode.desk.net.json.decodeFromString(PinSync.Host.serializer(), it) }.getOrNull() } ?: PinSync.Host()
    }
    private fun savePinHost(key: String, host: PinSync.Host) {
        pinHosts[key] = host
        prefs.edit().putString("pinsync:$key", ai.opencode.desk.net.json.encodeToString(PinSync.Host.serializer(), host)).apply()
    }
    fun pinsShared(origin: String): Boolean = pinHost(DeskPointers.normalize(origin)).supported == true

    private fun editspaceOf(origin: String, sessionID: String): String? {
        val key = DeskPointers.normalize(origin)
        val byEs = if (key == DeskPointers.normalize(gateway.origin)) states.toMap() else remoteStates[key].orEmpty()
        return byEs.entries.firstOrNull { (_, st) -> st.sessions.any { it.id == sessionID } || st.threads.any { t -> t.sessions.any { it.id == sessionID } } }?.key
    }

    // Shows one host's pins: its shared listing when it has one (last read kept while offline), else local.
    private fun publishPins(origin: String) {
        val key = DeskPointers.normalize(origin)
        val host = pinHost(key)
        val list = if (host.supported == true) PinSync.ordered(host.pins.values).mapNotNull { PinSync.pin(it.ref) { id -> editspaceOf(origin, id) } } else pinStore.list(origin)
        if (key == DeskPointers.normalize(gateway.origin)) pins = list else remotePins[key] = list
    }

    suspend fun syncPins(origin: String) {
        val key = DeskPointers.normalize(origin)
        val remote = apiFor(origin)
        val before = pinHost(key)
        val since = before.rev.takeIf { before.supported == true }
        var host = try {
            PinSync.apply(before, remote.pins(since), since, System.currentTimeMillis())
        } catch (cancelled: CancellationException) { throw cancelled
        } catch (error: GatewayError) {
            if (PinSync.unsupported(error.code)) { savePinHost(key, before.copy(supported = false)); publishPins(origin) }
            return
        } catch (error: Exception) { publishPins(origin); return }
        // One-time import of this host's phone-local pins; local copies stay as the fallback.
        val plan = PinSync.importPlan(pinStore.list(origin), host)
        if (host.supported == true && !host.imported) {
            val ok = runCatching { if (plan.isNotEmpty()) asOperator(origin) { plan.forEach { ref -> remote.pinWrite("pin", ref, PinSync.op(), System.currentTimeMillis(), migrate = true) } } }.isSuccess
            if (ok) host = runCatching { PinSync.apply(host, remote.pins(host.rev), host.rev, System.currentTimeMillis()) }.getOrDefault(host).copy(imported = true)
        }
        savePinHost(key, host)
        publishPins(origin)
    }

    fun togglePin(pin: Pin, origin: String = gateway.origin) {
        val key = DeskPointers.normalize(origin)
        val ref = PinSync.ref(pin)
        val host = pinHost(key)
        if (host.supported != true || ref == null) {
            if (key == DeskPointers.normalize(gateway.origin)) pins = pinStore.toggle(origin, pin) else remotePins[key] = pinStore.toggle(origin, pin)
            return
        }
        // Optimistic: show it now, write to the owning host, re-read on any failure.
        val now = System.currentTimeMillis()
        val pinning = ref !in host.pins
        savePinHost(key, host.copy(pins = if (pinning) host.pins + (ref to PinSync.Entry(ref, now)) else host.pins - ref))
        publishPins(origin)
        val op = PinSync.op()
        viewModelScope.launch {
            runCatching { asOperator(origin) { apiFor(origin).pinWrite(if (pinning) "pin" else "unpin", ref, op, now) } }
                .onFailure { Log.w("Desk", "pin write failed: ${it.message}") }
            syncPins(origin)
        }
    }
    fun pinned(pin: Pin, origin: String = gateway.origin): Boolean {
        val key = DeskPointers.normalize(origin)
        val list = if (key == DeskPointers.normalize(gateway.origin)) pins else remotePins[key] ?: pinStore.list(origin).also { remotePins[key] = it }
        val ref = PinSync.ref(pin)
        return list.any { it.key == pin.key || (ref != null && PinSync.ref(it) == ref) }
    }
    val remotePins = mutableStateMapOf<String, List<Pin>>()
    // Pinned rows of every saved host; each host's pins resolve against that host's rows only.
    val fleetPinViews: List<PinView> get() = pinViews + secondaries.flatMap { o ->
        val key = DeskPointers.normalize(o)
        val list = remotePins[key] ?: pinStore.list(o).also { remotePins[key] = it }
        Pins.resolve(list, agents.filter { it.origin == o }, remoteStates[key].orEmpty().mapValues { it.value.sessions }).map { it.copy(origin = o) }
    }
    val pinViews: List<PinView> get() = Pins.resolve(pins, agents, states.mapValues { it.value.sessions })
    // Every stored pin list on this phone, for Diagnostics: a pin that "vanished" is usually under another origin spelling.
    val storedPins: Map<String, List<Pin>> get() = pinStore.all()

    suspend fun stop(agent: Agent): Result<Boolean> {
        val session = agent.session ?: return Result.failure(IllegalStateException("No session"))
        return runCatching { apiFor(agent.origin).abort(session.id, session.directory) }.onSuccess { nudges.tryEmit(Unit) }
    }

    suspend fun cancel(agent: Agent, requestID: String): Result<Unit> {
        val session = agent.session ?: return Result.failure(IllegalStateException("No session"))
        return runCatching { apiFor(agent.origin).cancelInput(session.id, session.directory, requestID) }.onSuccess { durable.remove(agent.origin.ifBlank { gateway.origin }, requestID); load(agent) }
    }

    // ---- PRs (#260) ----
    private val statesByOrigin: Map<String, Map<String, StateResponse>> get() =
        mapOf(gateway.origin to states.toMap()) + secondaries.associateWith { remoteStates[DeskPointers.normalize(it)].orEmpty() }
    val pullRequests: List<PullRequests.Row> get() = PullRequests.rows(statesByOrigin).filter { filter.isEmpty() || it.editspace in filter }
    val pullRequestsUnavailable: String? get() = PullRequests.unavailable(statesByOrigin)

    // ---- New session (#260): explicit host and project, never "the current" one ----
    // Projects a host can start work in: editspaces whose state carries a root.
    fun projectsOn(origin: String): List<Pair<String, String>> =
        (statesByOrigin.entries.firstOrNull { DeskPointers.normalize(it.key) == DeskPointers.normalize(origin) }?.value.orEmpty())
            .mapNotNull { (es, st) -> st.root.takeIf { it.isNotBlank() }?.let { es to it } }.sortedBy { it.first }

    // Creates the session with a client-chosen id (a retry adopts it, never duplicates) and queues the
    // first message with a fixed requestID. Returns the session id.
    suspend fun newSession(origin: String, editspace: String, text: String, id: String = NewSession.id()): Result<String> = runCatching {
        val root = projectsOn(origin).firstOrNull { it.first == editspace }?.second ?: error("$editspace is not on ${hostLabel(origin)}")
        apiFor(origin).createSession(root, id, NewSession.title(text), null)
        id
    }.onSuccess { sid ->
        send(sid, projectsOn(origin).first { it.first == editspace }.second, text.trim(), "queue", origin = origin)
        nudges.tryEmit(Unit)
    }

    // ---- front desk ----
    // The desk is a plain Core session with agent `front-desk`, one per gateway, created
    // lazily with a client-chosen id so a lost response never duplicates it. The pointer
    // (id + pinned directory) is keyed by gateway origin; see DeskPointers.
    private val pointers = DeskPointers(object : KeyValue {
        override fun get(key: String) = prefs.getString(key, null)
        override fun put(key: String, value: String?) { prefs.edit().apply { if (value == null) remove(key) else putString(key, value) }.apply() }
    })
    var desk by mutableStateOf(pointers.get(gateway.origin))
        private set
    var deskBusy by mutableStateOf(false)
        private set
    val deskID: String get() = desk?.id ?: "none"
    val deskSpace: String get() = desk?.space.orEmpty()
    val deskReady: Boolean get() = desk?.ready == true

    // Preferred editspace for a new desk: "opencode" when the host has it, else the first one.
    private fun pickDeskRoot(): Pair<String, String>? {
        val space = editspaces.firstOrNull { it == "opencode" } ?: editspaces.firstOrNull() ?: return null
        val root = states[space]?.root ?: return null
        return space to root
    }

    suspend fun ensureDesk(): Result<DeskPointer> {
        val existing = pointers.get(gateway.origin)
        if (existing?.ready == true) { desk = existing; return Result.success(existing) }
        val pointer = existing ?: run {
            val (space, root) = pickDeskRoot() ?: return Result.failure(IllegalStateException("No editspace root yet"))
            pointers.create(gateway.origin, space, root)
        }
        desk = pointer
        return runCatching { api.createSession(pointer.directory, pointer.id, "Desk (phone)", "front-desk") }
            .map { pointers.markReady(gateway.origin)!!.also { desk = it } }
    }

    val deskCursors = mutableStateMapOf<String, String?>()
    private var deskLoadingOlder = false

    fun loadDesk() {
        val pointer = pointers.get(gateway.origin)?.takeIf { it.ready } ?: return
        desk = pointer
        viewModelScope.launch {
            runCatching { api.page(pointer.id, pointer.directory, 40, null) }.onSuccess { page ->
                val older = deskMessages[pointer.id].orEmpty()
                deskMessages[pointer.id] = mergeNewest(older, page.items)
                if (older.size <= page.items.size || !deskCursors.containsKey(pointer.id)) deskCursors[pointer.id] = page.cursor
            }
            runCatching { api.receipts(pointer.id, pointer.directory).items }.onSuccess { receipts ->
                deskReceipts[pointer.id] = receipts.filter { r -> r.state == "pending" || r.state == "promoted" }
                outbox[pointer.id] = Outbox.reconcile(outbox[pointer.id].orEmpty(), receipts, deskMessages[pointer.id].orEmpty().map { it.info.id }.toSet())
                remember(pointer.id, outbox[pointer.id].orEmpty())
                release(outbox[pointer.id].orEmpty())
                confirmDrafts(pointer.id)
            }
            // Core status, not the dashboard list: the desk session is not in any lane.
            runCatching { api.status(pointer.directory)[pointer.id]?.type == "busy" }.onSuccess { deskBusy = it }
        }
    }

    fun loadOlderDesk() {
        val pointer = desk?.takeIf { it.ready } ?: return
        val cursor = deskCursors[pointer.id] ?: return
        if (deskLoadingOlder) return
        deskLoadingOlder = true
        viewModelScope.launch {
            runCatching { api.page(pointer.id, pointer.directory, 40, cursor) }.onSuccess { page ->
                val current = deskMessages[pointer.id].orEmpty()
                deskMessages[pointer.id] = page.items + current.filter { m -> page.items.none { it.info.id == m.info.id } }
                deskCursors[pointer.id] = page.cursor
            }
            deskLoadingOlder = false
        }
    }

    suspend fun askDesk(text: String): Result<Pending> =
        ensureDesk().map { pointer ->
            // The desk draft is keyed by DESK_DRAFT; move its identity + images onto the real session id for the send.
            val draft = drafts[DESK_DRAFT]
            if (draft != null && drafts[pointer.id] == null) { saveDraft(draft.copy(sessionID = pointer.id)); saveDraft(draft.copy(text = "", images = emptyList())) }
            send(pointer.id, pointer.directory, text, "queue", requestID(pointer.id)) { loadDesk() }
        }
}

fun parseIso(value: String): Long? = runCatching { java.time.Instant.parse(value).toEpochMilli() }.getOrNull()
