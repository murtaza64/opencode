/* Unified navigation (dotfiles#240): one sidebar list instead of four tabs. All is the default and
 * blends agents, Surfaces and closed decisions under one Needs you section; the chips narrow that
 * list by kind. Each kind keeps the reads and row renderers it had (the desk queue, this host's and
 * other Work hosts' Surfaces, the dashboard's closed decisions), and opening a decision or Surface
 * still goes to the Front desk with it selected. PRs are not part of this list. */
import { createEffect, createMemo, createResource, createSignal, For, onCleanup, Show, untrack, type JSX } from "solid-js"
import type { AttentionRecord } from "../attention"
import { ago, sessionHref } from "../state"
import { clockTime, shortDateTime } from "../local-time"
import { host } from "../host"
import { arrange, changedSinceOpened, FILTERS, markSidebarOpened, newcomers, openedAt, ORDER_LABEL, ORDER_MODES,
  readDensity, readOrder, recentOrder, writeDensity, writeOrder, type Density, type RecentItem, type RecentOrder, type SidebarFilter } from "../sidebar-recent"
import { useLocation } from "@solidjs/router"
import { useDeskQueue } from "../desk-queue"
import { useDashboard } from "../state"
import { surfaceKey, surfaceProblem, tryLine, type Surface } from "../surfaces"
import { changeCall, changeNoteLine, intentLabel } from "../surface-notes"
import { needsYou, staleArtifact, type LinkedItem } from "../needs-you"
import { workCountLabel, workSurfaces, type WorkEntry } from "../work-queue"
import { HostGlyph } from "./icons"
import { useRequestAgent } from "./attention-decision"
import { GrillSegments } from "./grilling"
import { grilling } from "../attention-series"
import { failureAge, failureLabel, OLD_FAILURE_MS } from "../session-failures"
import { SurfaceGlyph } from "./surface-glyph"
import { dateGroup, type DateGroup } from "../turn-order"
import { decisionSummary, type DecisionSummary } from "../decision-summary"
import { surfaceKindLabel, surfaceTags } from "../surface-tags"

export type NavTab = SidebarFilter
const TAB_KEY = "es-app:nav-tab"
const TABS = FILTERS
const BAND_LIMIT = 8
/** Recent rows shown above Active before "N more in Recent". */
const RECENT_WITH_ACTIVE = 8
const SURFACE_TYPES: [string, string][] = [["document", "Document"], ["dashboard", "Dashboard"], ["prototype", "Prototype"], ["interactive", "Interactive"], ["live", "Live"]]

const storedTab = (): NavTab => {
  try {
    const value = localStorage.getItem(TAB_KEY)
    return TABS.some(([id]) => id === value) ? value as NavTab : "all"
  } catch {
    return "all"
  }
}
const [tab, setTabState] = createSignal<NavTab>(storedTab())
export const navTab = tab
const setTab = (next: NavTab) => {
  setTabState(next)
  try { localStorage.setItem(TAB_KEY, next) } catch { /* kept for this page */ }
}

// The Decisions tab's two views: what needs you now, and what no longer does (read-only history).
const DECISION_VIEW_KEY = "es-app:decisions-view"
type DecisionView = "open" | "history" | "requests"
const [decisionView, setDecisionViewState] = createSignal<DecisionView>((() => { try { const value = sessionStorage.getItem(DECISION_VIEW_KEY); return value === "history" || value === "requests" ? value : "open" } catch { return "open" } })())
const setDecisionView = (next: DecisionView) => {
  setDecisionViewState(next)
  try { sessionStorage.setItem(DECISION_VIEW_KEY, next) } catch { /* kept for this page */ }
}
// A record's outcome as a word and a shape, so colour never carries it alone.
const HISTORY_STATUS: Record<string, [string, string]> = {
  answered: ["Answered", "✓"], decided: ["Not sent", "!"], snoozed: ["Snoozed", "◷"], resolved: ["Resolved", "✓"], withdrawn: ["Withdrawn", "–"],
}
// Past permission and question requests as this host's dashboard saw them (es-request-history/1): metadata only, no
// prompt text. An older dashboard without the route hides the segment.
type PastRequest = { request_id: string; kind: "permission" | "question"; session: string; editspace?: string; host?: string; asked_at: number; resolved_at?: number | null; resolution?: string | null }
const RESOLUTION: Record<string, string> = { once: "Allowed once", always: "Always allowed", reject: "Denied", replied: "Answered", rejected: "Dismissed", vanished: "Gone, no answer seen" }
const readRequests = async (): Promise<PastRequest[] | undefined> => {
  const response = await fetch(`/es/api/decisions/requests?since=${Date.now() - 14 * 86_400_000}`, { credentials: "include" }).catch(() => undefined)
  if (!response?.ok) return undefined
  const body = await response.json().catch(() => undefined) as { schema?: string; requests?: PastRequest[] } | undefined
  return body?.schema === "es-request-history/1" && Array.isArray(body.requests) ? body.requests : undefined
}
const historyStatus = (record: AttentionRecord) => record.status === "answered" && record.delivery_state === "blocked" ? ["Blocked", "!"] as const : HISTORY_STATUS[record.status]

const itemHref = (key: string) => `/?item=${encodeURIComponent(key)}`
const matches = (text: string, needle: string) => text.toLocaleLowerCase().includes(needle.trim().toLocaleLowerCase())

// Plain links (the router still handles them): its <A> marks every "/?item=" link current; only the open item is.
const useOpenItem = () => {
  const location = useLocation()
  return (key: string) => location.pathname === "/" && new URLSearchParams(location.search).get("item") === key
}
// Every entry opens in this window; another Work host's detail and actions go through that host (work-remote.tsx).
export const DecisionRow = (props: { entry: WorkEntry }) => {
  const open = useOpenItem()
  const series = () => props.entry.item?.series
  const session = createMemo(() => { const value = series(); return value && grilling(value.members) })
  const glyph = () => props.entry.kind === "permission" ? "!" : props.entry.kind === "failure" ? "×" : props.entry.kind === "review" ? "Try" : "?"
  // Read out as what it asks: a review is something ready to try.
  const spoken = () => props.entry.kind === "review" ? "ready to try" : props.entry.kind
  const agentFor = useRequestAgent()
  // A failure older than the recent window is dimmed, as it was in the desk queue.
  const old = () => !!props.entry.item?.failure && Date.now() - props.entry.item.failure.time >= OLD_FAILURE_MS
  return <Show when={props.entry.host} fallback={
    <a href={props.entry.href} classList={{ active: open(props.entry.key), "nav-old": old(), "nav-grill": !!series() }} aria-current={open(props.entry.key) ? "page" : undefined} class="nav-item nav-decision" data-kind={props.entry.kind} data-nav-item={props.entry.key}>
      <span class="nav-kind" aria-hidden="true">{glyph()}</span>
      <span class="nav-title" dir="auto">{series() ? `Grilling · ${series()!.title}` : props.entry.title}</span>
      {/* A grilling session is one entry: how far it got, and how many questions came from the answers so far. */}
      <Show when={session()}>{value => <span class="nav-grill-line">
        <span class="nav-grill-progress"><Show when={props.entry.item?.record}>{record => <bdi dir="auto" class="desk-item-agent">{agentFor(record()).label}</bdi>}</Show> · <bdi dir="ltr">{value().answered} of {value().live} answered<Show when={value().followUps}> · {value().followUps} follow-up{value().followUps === 1 ? "" : "s"}</Show></bdi></span>
        <GrillSegments session={value()} current={value().next?.index} />
      </span>}</Show>
      <span class="sr-only">, {spoken()}</span>
      {/* Who asks, so agents sharing a project are told apart; the project stays secondary. */}
      {/* A failed step says when it failed, so an old one reads as old; its error label is the tooltip. */}
      <Show when={props.entry.item?.failure}>{failure => <span class="session-project" title={failureLabel(failure())}>{failureAge(failure().time, Date.now())}</span>}</Show>
      <Show when={!props.entry.item?.failure && !series() && props.entry.item?.record} fallback={<Show when={!props.entry.item?.failure && !series() && props.entry.project}><span class="session-project">{props.entry.project}</span></Show>}>{record => {
        const agent = () => agentFor(record()!)
        return <span class="session-project"><bdi dir="auto" class="desk-item-agent" data-named={agent().named ? "true" : undefined} title={agent().session}>{agent().label}</bdi>
          <Show when={props.entry.project}> · <bdi dir="auto">{props.entry.project}</bdi></Show></span>
      }}</Show>
    </a>}>
    <a href={props.entry.href} class="nav-item nav-decision host-decision" classList={{ stale: props.entry.stale, active: open(props.entry.key) }} aria-current={open(props.entry.key) ? "page" : undefined} data-kind={props.entry.kind} data-nav-item={props.entry.key}
      aria-label={`${props.entry.title}, ${spoken()}, on ${props.entry.hostLabel}${props.entry.stale ? ", last known" : ""}`}
      title={props.entry.stale ? `${props.entry.hostLabel} not current; last-known decision` : `${props.entry.title} — on ${props.entry.hostLabel}`}>
      <span class="nav-kind" aria-hidden="true">{glyph()}</span>
      <HostGlyph host={props.entry.host!} />
      <span class="nav-title" dir="auto">{props.entry.title}</span>
      <span class="session-project">{props.entry.hostLabel}</span>
    </a>
  </Show>
}
// Another Work host's Surface, opened in this window and framed through that host; a link Surface says it is served there only.
export const HostSurfaceRow = (props: { entry: WorkEntry }) => {
  const open = useOpenItem()
  const ownOnly = () => props.entry.remote?.kind === "surface" && props.entry.remote.frame === "own-host-only"
  // An unseen requested update on that host carries its call to action as line 2 until opened (FYI included).
  const unseenCall = () => {
    const surface = props.entry.remote?.kind === "surface" ? props.entry.remote.surface : undefined
    return surface && surface.purpose === "deliverable" && surface.seen === false ? [...changeCall(surface), changeNoteLine(surface)].filter(Boolean).join(" · ") : ""
  }
  return <a href={props.entry.href} class="nav-item nav-surface host-surface" classList={{ stale: props.entry.stale, active: open(props.entry.key) }}
    aria-current={open(props.entry.key) ? "page" : undefined} data-nav-item={props.entry.key}
    aria-label={`${props.entry.title}, ${props.entry.remote?.kind === "surface" ? surfaceKindLabel(props.entry.remote.surface) : "surface"}, on ${props.entry.hostLabel}${props.entry.stale ? ", last known" : ""}${ownOnly() ? ", opens on that computer only" : ""}`}
    title={props.entry.stale ? `${props.entry.hostLabel} not current; last-known surface` : `${props.entry.title} — on ${props.entry.hostLabel}`}>
    {/* One glyph per row (the type); the host is the trailing text and part of the name. */}
    <Show when={props.entry.remote?.kind === "surface" ? props.entry.remote.surface : undefined} fallback={<SurfaceGlyph surface={{}} />}>{surface => <SurfaceGlyph surface={surface()} />}</Show>
    <span class="nav-title" dir="auto">{props.entry.title}</span>
    <span class="session-project">{props.entry.hostLabel}</span>
    <span class="row-secondary">{[props.entry.remote?.kind === "surface" ? props.entry.remote.surface.owner : undefined, props.entry.remote?.kind === "surface" ? `rev ${props.entry.remote.surface.revision}` : undefined, props.entry.remote?.kind === "surface" ? props.entry.remote.surface.whats_new : undefined].filter(Boolean).join(" · ")}</span>
    <Show when={unseenCall()}>{text => <span class="nav-change" dir="auto">{text()}</span>}</Show>
    <span class="row-trailing" aria-hidden="true"><span class="host-tile" title={props.entry.hostLabel}>{[...(props.entry.hostLabel ?? "?")][0]}</span>
      <Show when={props.entry.updated && props.entry.updated > 1e12}><time>{ago(props.entry.updated)}</time></Show></span>
  </a>
}
// A requested deliverable waiting in Needs you: one deterministic line (Try · title · maintainer · revision, plus any
// health problem); the summary, conversation link and Done live in the reader it opens.
// Another Work host's (`entry`) opens in this window and its Done goes to that host; its line names the host.
export const TryRow = (props: { surface: Surface; entry?: WorkEntry; outcome?: AttentionRecord }) => {
  const open = useOpenItem()
  const key = () => props.entry?.key ?? surfaceKey(props.surface.id)
  // A decision about it that has ended: its outcome rides on the Try until the Surface is viewed.
  const ended = () => {
    const outcome = props.outcome
    if (!outcome) return
    const chose = outcome.options.find(option => option.id === outcome.answer?.choice_id)?.label
    return chose ? `you chose ${chose}` : `decision ${outcome.status}`
  }
  // A row leads with what the update asks (Review, Decision, Respond); line 2 says where to look, or the question.
  const ask = () => props.surface.change?.respond ? "Respond" : intentLabel(props.surface.change?.intent)
  const note = () => props.surface.change?.respond ? props.surface.change.respond
    : [...changeCall(props.surface).filter(part => part.startsWith("Look at") || part.startsWith("Since")), changeNoteLine(props.surface)].filter(Boolean).join(" · ")
  const line = () => [ask(), props.entry ? `${tryLine(props.surface)} · on ${props.entry.hostLabel}${props.entry.stale ? " · last known" : ""}` : tryLine(props.surface), ended(), note()].filter(Boolean).join(" · ")
  return <a href={props.entry?.href ?? itemHref(key())} classList={{ active: open(key()), stale: !!props.entry?.stale }} aria-current={open(key()) ? "page" : undefined} class="nav-item nav-decision nav-try" data-kind="try" data-nav-item={key()}
    data-revision={props.surface.revision} title={line()} aria-label={line()}>
    <span class="nav-try-shape" aria-hidden="true"><SurfaceGlyph surface={props.surface} /></span>
    <Show when={props.entry?.host}>{host => <HostGlyph host={host()} />}</Show>
    <Show when={ask()} fallback={<span class="kind-badge">new</span>}><span class="kind-badge">{ask()}</span></Show>
    <span class="nav-title" dir="auto">{props.surface.title}</span>
    <span class="session-project" classList={{ "home-blocked": !!surfaceProblem(props.surface.health) }}><bdi dir="auto">{surfaceProblem(props.surface.health) ?? props.surface.owner}</bdi> · rev {props.surface.revision}<Show when={ended()}>{text => <> · <bdi dir="auto">{text()}</bdi></>}</Show></span>
    <Show when={note()}>{text => <span class="nav-change" dir="auto">{text()}</span>}</Show>

  </a>
}
// A Surface and the open decisions pointing at it (DD artifact-try-decision-unification): one row that opens the Surface
// reader, where the decisions are answered inline. Its line says how many decisions wait and which revision they are about.
export const LinkedRow = (props: { item: LinkedItem }) => {
  const open = useOpenItem()
  const location = useLocation()
  const active = () => open(props.item.key) || (!props.item.host && new URLSearchParams(location.search).get("surface") === props.item.surface.id)
  const stale = () => props.item.decisions.map(record => staleArtifact(record, props.item.surface)).find(Boolean)
  const what = () => props.item.decisions.length === 1 ? "decision" : `${props.item.decisions.length} decisions`
  const note = () => [...changeCall(props.item.surface), changeNoteLine(props.item.surface)].filter(Boolean).join(" · ")
  const line = () => [`Try ${props.item.surface.title} · rev ${props.item.surface.revision} · ${what()}`, stale(), props.item.host ? `on ${props.item.hostLabel}${props.item.stale ? " · last known" : ""}` : undefined, note() && `What's new: ${note()}`].filter(Boolean).join(" · ")
  return <a href={props.item.href} classList={{ active: active(), stale: props.item.stale }} aria-current={active() ? "page" : undefined} class="nav-item nav-decision nav-try nav-linked" data-kind="try-decision"
    data-nav-item={props.item.key} data-revision={props.item.surface.revision} title={line()} aria-label={line()}>
    <span class="nav-try-shape" aria-hidden="true"><SurfaceGlyph surface={props.item.surface} /></span>
    <Show when={props.item.host}>{host => <HostGlyph host={host()} />}</Show>
    <Show when={props.item.fresh}><span class="kind-badge">new</span></Show>
    <span class="nav-title" dir="auto">{props.item.surface.title}</span>
    <span class="session-project"><span class="nav-linked-decision">{what()}</span> · <Show when={stale()} fallback={<>rev {props.item.surface.revision}</>}>{text => <span class="home-blocked">{text()}</span>}</Show></span>
    <Show when={note()}>{text => <span class="nav-change" dir="auto">{text()}</span>}</Show>

  </a>
}
export const SurfaceRow = (props: { surface: Surface; fresh?: boolean }) => {
  const open = useOpenItem()
  // An unseen update (FYI included, which never enters Needs you) carries its call to action as line 2 until opened.
  const call = () => props.fresh ? [...changeCall(props.surface), changeNoteLine(props.surface)].filter(Boolean).join(" · ") : ""
  return <a href={itemHref(surfaceKey(props.surface.id))} classList={{ active: open(surfaceKey(props.surface.id)), fresh: !!props.fresh }} aria-current={open(surfaceKey(props.surface.id)) ? "page" : undefined} class="nav-item nav-surface" data-nav-item={surfaceKey(props.surface.id)}
    title={`${props.surface.title} — ${surfaceKindLabel(props.surface)}`}>
    <SurfaceGlyph surface={props.surface} />
    <span class="nav-title" dir="auto">{props.surface.title}</span>
    <span class="sr-only">, {surfaceKindLabel(props.surface)}</span>
    <Show when={props.fresh}><span class="sr-only">, new delivery</span></Show>
    <span class="session-project">{surfaceProblem(props.surface.health) ?? props.surface.owner}</span>
    <span class="row-secondary">{[surfaceProblem(props.surface.health) ?? props.surface.owner, `rev ${props.surface.revision}`, props.surface.whats_new].filter(Boolean).join(" · ")}</span>
    <Show when={call()}>{text => <span class="nav-change" dir="auto">{text()}</span>}</Show>
    <span class="row-trailing" aria-hidden="true"><Show when={props.surface.updated_at > 1e12}><time>{ago(props.surface.updated_at)}</time></Show></span>
  </a>
}

/** New decisions, permissions, failures and fresh requested deliverables, newest work first, bounded. */
const useWork = () => {
  const queue = useDeskQueue()
  const { work } = useDashboard()
  return createMemo(() => needsYou({ items: queue.items(), feeds: work.feeds(), fresh: queue.surfaces.deliverables().fresh, local: queue.surfaces.list(),
    closed: (queue.attention.snapshot()?.value.records ?? []).filter(record => record.status !== "open") }))
}
export const NeedsYouBand = () => {
  const all = useWork()
  const shown = () => all().entries.slice(0, BAND_LIMIT)
  const more = () => Math.max(0, all().entries.length - BAND_LIMIT)
  // "N+" with the hosts behind named, never a falsely complete count.
  // A host that is not current keeps the band (as "0+"), so an empty list never reads as "nothing needs you".
  return <Show when={all().entries.length || all().linked.length || all().fresh.length || all().tries.length || all().partial}>
    <section class="needs-you-band" aria-label="Needs you">
      <div class="nav-heading">Needs you <span class="nav-heading-count" dir="ltr" title={all().label.title}>{all().partial ? "" : all().count ? String(all().count) : ""}</span></div>
      <For each={shown()}>{entry => <DecisionRow entry={entry} />}</For>
      <For each={all().linked}>{item => <LinkedRow item={item} />}</For>
      <For each={all().fresh}>{surface => <TryRow surface={surface} outcome={all().outcomes.get(surfaceKey(surface.id))} />}</For>
      <For each={all().tries}>{entry => <Show when={entry.remote?.kind === "surface" ? entry.remote.surface : undefined}>{surface => <TryRow surface={surface()} entry={entry} />}</Show>}</For>
      <Show when={more()}><button type="button" class="link-button nav-more" onClick={() => setTab("decisions")}>{more()} more in Decisions</button></Show>
    </section>
  </Show>
}

export type Preview = { kind: string; title: string; agent?: string; owner?: string; host?: string; meta?: string; whatsNew?: string }

/** An agent row already rendered by the sidebar, with the data the blended list needs. */
export type RecentAgent = { key: string; title: string; updated?: number; host?: string; node: JSX.Element; preview: Preview
  /** Running now (busy, streaming, or waiting on a permission or question): listed under Active, not Recent. */
  active?: boolean }

type RecentNode = RecentItem & { node: JSX.Element; preview: Preview }

const previewAttrs = (row: { key: string; preview: Preview }): Record<string, string> => {
  const data = row.preview
  return {
    "data-nav-key": row.key,
    "data-preview-kind": data.kind,
    "data-preview-title": data.title,
    ...(data.agent ? { "data-preview-agent": data.agent } : {}),
    ...(data.owner ? { "data-preview-owner": data.owner } : {}),
    ...(data.host ? { "data-preview-host": data.host } : {}),
    ...(data.meta ? { "data-preview-meta": data.meta } : {}),
    ...(data.whatsNew ? { "data-preview-whats-new": data.whatsNew } : {}),
  }
}

// The same day headings as the Agents view, from each row's own last-change time.
const GROUP_LABEL: Record<DateGroup, string> = { today: "Today", yesterday: "Yesterday", week: "This week", older: "Older", undated: "Undated" }
const GROUP_RANK: Record<DateGroup, number> = { today: 0, yesterday: 1, week: 2, older: 3, undated: 4 }

const KIND_LABEL: Record<string, string> = { agent: "Agent", surface: "Surface", decision: "Decision", permission: "Permission", question: "Question", failure: "Failure" }

/** One sidebar list: Needs you on top, then Recent (blended agents, Surfaces and closed decisions).
 * The chips narrow by kind; each kind keeps the fuller list it had where that list has its own
 * filters (Agents, Surfaces, Decisions). PRs are intentionally absent. */
export const UnifiedSidebar = (props: { toolbar: JSX.Element; agents: JSX.Element; agentsCount?: { text: string; title: string }
  recentAgents: RecentAgent[]; searching?: boolean; statuses?: JSX.Element }) => {
  const queue = useDeskQueue()
  const dashboard = useDashboard()
  const all = useWork()
  // Each kind keeps its own filter; switching chips never changes another view's filter.
  const [filters, setFilters] = createSignal<Record<"surfaces" | "decisions", string>>({ surfaces: "", decisions: "" })
  const filter = (id: "surfaces" | "decisions") => filters()[id]
  const setFilter = (id: "surfaces" | "decisions", value: string) => setFilters(previous => ({ ...previous, [id]: value }))
  const decisions = createMemo(() => all().entries.filter(entry => matches(`${entry.title} ${entry.hostLabel ?? ""}`, filter("decisions"))))
  const linkedDecisions = createMemo(() => all().linked.filter(item => matches(`${item.surface.title} ${item.decisions.map(record => record.title).join(" ")} ${item.hostLabel ?? ""}`, filter("decisions"))))
  // History: this host's attention records that no longer need you, newest change first, and ignored failures.
  // Reading only; opening a row shows the record in its own reader and writes nothing.
  const history = createMemo(() => {
    const records = (queue.attention.snapshot()?.value.records ?? [])
      .filter(record => record.status !== "open" && HISTORY_STATUS[record.status])
      .map(record => ({ kind: "record" as const, key: `attention:${record.editspace}:${record.id}`, record, at: record.answer?.answered_at ?? record.updated_at, text: `${record.title} ${record.lane ?? ""} ${record.editspace}` }))
    const ignored = queue.failures().filter(failure => queue.ignores.ignored(failure))
      .map(failure => ({ kind: "ignored" as const, key: `failure:${failure.messageID}`, failure, at: failure.time, text: `${dashboard.activity.session(failure.sessionID)?.title ?? failure.sessionID} ${failureLabel(failure)}` }))
    return [...records, ...ignored].filter(row => matches(row.text, filter("decisions"))).sort((a, b) => b.at - a.at || a.key.localeCompare(b.key))
  })
  const open = useOpenItem()
  // Read when Decisions is shown, again each time Requests is chosen; never polled.
  const [requests, { refetch: refetchRequests }] = createResource(() => tab() === "decisions" || undefined, readRequests)
  const pastRequests = createMemo(() => (requests() ?? [])
    .map(request => ({ request, title: dashboard.activity.session(request.session)?.title ?? request.session, at: request.resolved_at ?? request.asked_at }))
    .filter(row => matches(`${row.title} ${row.request.kind} ${row.request.editspace ?? ""}`, filter("decisions")))
    .sort((a, b) => b.at - a.at))
  const views = () => [["open", "Open"], ["history", "History"], ...(requests() ? [["requests", "Requests"]] as const : [])] as const
  // Other Work hosts' Surfaces; a host not current makes the count "N+".
  const hostSurfaces = createMemo(() => workSurfaces([], dashboard.work.feeds()))
  // One list (NAV-03): this host's and other Work hosts' Surfaces interleaved by when their owner last published them
  // (updated_at, newest first; seen marks do not change it). Rows without a date go last under "Date unknown"; ties
  // by title, then key. A type chip (the author's form or accent, NAV-19) narrows the list with the text filter.
  const [surfaceType, setSurfaceType] = createSignal<string>()
  const freshSurfaces = createMemo(() => new Set(queue.surfaces.deliverables().fresh.map(surface => surface.id)))
  const allSurfaces = createMemo(() => [
    ...queue.surfaces.list().map(surface => ({ key: surfaceKey(surface.id), surface, fresh: freshSurfaces().has(surface.id), entry: undefined as WorkEntry | undefined, host: host()?.label ?? "Local" })),
    ...hostSurfaces().entries.flatMap(entry => entry.remote?.kind === "surface" ? [{ key: entry.key, surface: entry.remote.surface, fresh: false, entry, host: entry.hostLabel ?? "" }] : []),
  ])
  const surfaceRows = createMemo(() => {
    const dated = (row: { surface: Surface }) => row.surface.updated_at > 0 ? row.surface.updated_at : undefined
    return allSurfaces()
      .filter(row => matches(`${row.surface.title} ${row.host}`, filter("surfaces")))
      .filter(row => { const type = surfaceType(); const tags = surfaceTags(row.surface); return !type || tags.form === type || (tags.accents as string[]).includes(type) })
      .sort((a, b) => {
        const x = dated(a)
        const y = dated(b)
        if (x !== y) return x === undefined ? 1 : y === undefined ? -1 : y - x
        return a.surface.title.localeCompare(b.surface.title) || a.key.localeCompare(b.key)
      })
  })
  // Only the types present get a chip.
  const surfaceTypes = createMemo(() => {
    const present = new Set(allSurfaces().flatMap((row): string[] => { const tags = surfaceTags(row.surface); return [...(tags.form ? [tags.form] : []), ...tags.accents] }))
    return SURFACE_TYPES.filter(([id]) => present.has(id))
  })
  const tabId = (id: NavTab) => `nav-tab-${id}`
  const FilterBox = (p: { id: "surfaces" | "decisions"; label: string }) =>
    <div class="search-box"><input class="search-input" type="search" placeholder={`filter ${p.label.toLowerCase()}…`} aria-label={`Filter ${p.label}`}
      value={filter(p.id)} onInput={event => setFilter(p.id, event.currentTarget.value)} onKeyDown={event => event.key === "Escape" && setFilter(p.id, "")} /></div>

  // Recent order is this device's choice; Open was read once at mount.
  const [order, setOrderState] = createSignal<RecentOrder>(readOrder())
  const setOrder = (value: RecentOrder) => { setOrderState(value); writeOrder(value) }
  const [density, setDensityState] = createSignal<Density>(readDensity())
  const setDensity = (value: Density) => { setDensityState(value); writeDensity(value) }
  const recent = createMemo(() => {
    const localHost = host()?.label ?? "Local"
    const closedRows: RecentNode[] = (queue.attention.snapshot()?.value.records ?? [])
      .filter(record => record.status !== "open" && HISTORY_STATUS[record.status])
      .map(record => {
        const key = `attention:${record.editspace}:${record.id}`
        const [, glyph] = historyStatus(record)
        return {
          kind: "decision" as const, key, title: record.title, updated: record.answer?.answered_at ?? record.updated_at, opened: openedAt(key),
          node: <a href={itemHref(key)} class="nav-item nav-decision nav-history-row" classList={{ active: open(key) }} aria-current={open(key) ? "page" : undefined}
            data-status={record.status} data-nav-item={key}>
            <span class="nav-kind" aria-hidden="true">{glyph}</span>
            <span class="nav-title" dir="auto">{record.title}</span>
            <span class="nav-history-meta"><span class="nav-history-status">{historyStatus(record)[0]}</span>
              {" · "}<bdi dir="auto">{record.lane ?? record.editspace}</bdi></span>
            <span class="row-secondary">{[historyStatus(record)[0], record.lane ?? record.editspace].filter(Boolean).join(" · ")}</span>
            <span class="row-trailing" aria-hidden="true"><time>{ago(record.answer?.answered_at ?? record.updated_at)}</time></span>
          </a>,
          preview: { kind: KIND_LABEL.decision!, title: record.title, owner: record.lane ?? record.editspace, host: localHost,
            meta: `${historyStatus(record)[0]} · ${ago(record.answer?.answered_at ?? record.updated_at)}` },
        }
      })
    const surfaceRows: RecentNode[] = allSurfaces().map(row => ({
      kind: "surface" as const, key: row.key, title: row.surface.title, updated: row.surface.updated_at || undefined, opened: openedAt(row.key),
      node: row.entry ? <HostSurfaceRow entry={row.entry} /> : <SurfaceRow surface={row.surface} fresh={row.fresh} />,
      preview: { kind: KIND_LABEL.surface!, title: row.surface.title, agent: row.surface.owner, owner: row.surface.lane ?? row.surface.editspace,
        host: row.host, meta: `rev ${row.surface.revision}${row.surface.updated_at ? ` · ${clockTime(row.surface.updated_at)}` : ""}`,
        whatsNew: [...changeCall(row.surface), changeNoteLine(row.surface)].filter(Boolean).join(" · ") || undefined },
    }))
    const agents: RecentNode[] = props.recentAgents.filter(row => !row.active).map(row => ({
      kind: "agent" as const, key: row.key, title: row.title, updated: row.updated, opened: openedAt(row.key), node: row.node, preview: row.preview,
    }))
    // Blended and Updated split by day like the Agents view (the mode orders within a day); Opened is plain MRU.
    const now = Date.now()
    const ordered = recentOrder([...agents, ...surfaceRows, ...closedRows], order())
    const grouped = order() === "opened" ? ordered : ordered.toSorted((a, b) => GROUP_RANK[dateGroup(a.updated, now)] - GROUP_RANK[dateGroup(b.updated, now)])
    return { agents, surfaces: surfaceRows, closed: closedRows, all: grouped, now }
  })
  const groupOf = (row: RecentNode | undefined) => order() === "opened" || !row ? undefined : dateGroup(row.updated, recent().now)

  // Active: running agents, newest turn first; their keys are out of Recent (recent() drops them).
  const active = createMemo(() => props.recentAgents.filter(row => row.active).toSorted((a, b) => (b.updated ?? 0) - (a.updated ?? 0) || a.key.localeCompare(b.key)))
  // With agents running, a long Recent shows its first rows and a "more" link so Active stays in view.
  const [recentExpanded, setRecentExpanded] = createSignal(false)
  const visibleRecent = () => active().length && !recentExpanded() ? shown().slice(0, RECENT_WITH_ACTIVE) : shown()
  const hiddenRecent = () => shown().length - visibleRecent().length
  const byKey = createMemo(() => new Map(recent().all.map(row => [row.key, row])))
  // Stable order: a refetch never reorders what is shown within a day; new rows appear in place.
  const [shownKeys, setShownKeys] = createSignal<string[]>([])
  const [frozen, setFrozen] = createSignal<string[] | null>(null)
  // Until the reader has been in the list once (or a short settle), everything that arrives is part
  // of the first paint; only later arrivals queue behind the "N new" pill.
  const [settled, setSettled] = createSignal(false)
  const settleTimer = setTimeout(() => setSettled(true), 8000)
  onCleanup(() => clearTimeout(settleTimer))
  createEffect(() => {
    const keys = recent().all.map(row => row.key)
    const current = untrack(shownKeys)
    if (!keys.length) { setShownKeys([]); return }
    if (!current.length || !untrack(settled)) { setShownKeys(keys); return }
    // Every row shows at once: shown rows keep their order within their day, new rows take their sorted place
    // (they used to wait at the end of the list, where a new agent looked missing). With focus in the list the
    // frozen order holds and the pill offers the new rows.
    const rows = untrack(byKey)
    setShownKeys(arrange(current, keys, key => untrack(() => groupOf(rows.get(key))) ?? ""))
  })
  // A frozen list (focus inside) holds its order; rows that arrive meanwhile (a new agent, one that just left Active)
  // follow it at the end rather than vanishing, and the pill offers their sorted place.
  const shown = () => { const held = frozen(); return (held ? [...held, ...newcomers(held, shownKeys())] : shownKeys()).flatMap(key => { const row = byKey().get(key); return row ? [row] : [] }) }
  const applyNew = () => { setShownKeys(recent().all.map(row => row.key)); setFrozen(null) }
  // Only a frozen list (focus inside it) hides new rows; the pill counts them and shows them.
  const pending = () => { const held = frozen(); return held ? newcomers(held, shownKeys()) : [] }

  // Hover / focus / long-press preview. It reads only the row's own data: it never marks anything seen,
  // answers nothing and starts nothing.
  let listEl: HTMLDivElement | undefined
  let rootEl: HTMLDivElement | undefined
  let pressTimer: ReturnType<typeof setTimeout> | undefined
  const [preview, setPreview] = createSignal<{ data: Preview; decision?: DecisionSummary; top: number; left?: number; right?: number } | null>(null)
  // This host's decisions (open in Needs you, closed in Recent) also show what was offered and what came of it.
  const recordFor = (key: string | undefined) => key?.startsWith("attention:")
    ? (queue.attention.snapshot()?.value.records ?? []).find(record => `attention:${record.editspace}:${record.id}` === key) : undefined
  const showRow = (target: EventTarget | null) => {
    const row = target instanceof Element ? target.closest<HTMLElement>("[data-preview-title], .nav-decision[data-nav-item^='attention:']") : null
    if (!row || !rootEl?.contains(row)) { setPreview(null); return }
    const record = recordFor(row.dataset.navKey ?? row.dataset.navItem ?? row.querySelector<HTMLElement>("[data-nav-item]")?.dataset.navItem)
    if (!row.dataset.previewTitle && !record) { setPreview(null); return }
    const box = row.getBoundingClientRect()
    const rtl = getComputedStyle(row).direction === "rtl"
    setPreview({
      data: { kind: row.dataset.previewKind ?? KIND_LABEL.decision!, title: row.dataset.previewTitle ?? record!.title, agent: row.dataset.previewAgent,
        owner: row.dataset.previewOwner ?? record?.lane ?? record?.editspace, host: row.dataset.previewHost, meta: row.dataset.previewMeta, whatsNew: row.dataset.previewWhatsNew },
      ...(record ? { decision: decisionSummary(record) } : {}),
      top: Math.min(Math.max(8, box.top), Math.max(8, window.innerHeight - 240)),
      ...(rtl ? { right: window.innerWidth - box.left + 10 } : { left: box.right + 10 }),
    })
  }
  const clearPreview = () => setPreview(null)
  const cancelPress = () => { clearTimeout(pressTimer); pressTimer = undefined }
  const startPress = (event: PointerEvent) => {
    setSettled(true)
    if (event.pointerType === "mouse") return
    const target = event.target
    cancelPress()
    pressTimer = setTimeout(() => showRow(target), 500)
  }
  const focusIn = (event: FocusEvent) => showRow(event.target)
  const focusOut = (event: FocusEvent) => {
    if (event.relatedTarget instanceof Node && rootEl?.contains(event.relatedTarget)) return
    clearPreview()
  }
  const rowLinks = () => [...(listEl?.querySelectorAll<HTMLElement>("a.nav-item") ?? [])].filter(link => link.getClientRects().length > 0)
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.target instanceof Element && event.target.closest("input, textarea, select")) return
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return
    const links = rowLinks()
    if (!links.length) return
    event.preventDefault()
    const index = links.indexOf(document.activeElement as HTMLElement)
    const next = index < 0 ? (event.key === "ArrowDown" ? 0 : links.length - 1) : Math.min(links.length - 1, Math.max(0, index + (event.key === "ArrowDown" ? 1 : -1)))
    links[next]?.focus()
  }
  const freezekey = () => { if (!frozen()) setFrozen(untrack(shownKeys)) }
  const unfreeze = () => { if (!(document.activeElement instanceof Node && listEl?.contains(document.activeElement))) setFrozen(null) }
  const markRow = (event: MouseEvent) => {
    const row = event.target instanceof Element ? event.target.closest<HTMLElement>("[data-nav-key]") : null
    if (row?.dataset.navKey) markSidebarOpened(row.dataset.navKey)
    clearPreview()
  }
  onCleanup(cancelPress)

  return <div ref={rootEl} class="unified-sidebar" data-density={density()} data-filter={tab()}
    onClick={markRow} onKeyDown={onKeyDown} onPointerDown={startPress} onPointerUp={cancelPress} onPointerCancel={cancelPress}
    onPointerOver={(event) => showRow(event.target)} onPointerLeave={() => { cancelPress(); clearPreview(); unfreeze() }}
    onFocusIn={(event) => { freezekey(); focusIn(event) }} onFocusOut={focusOut}>
    <Show when={tab() === "all" || tab() === "agents"}>
      <div class="unified-toolbar">{props.toolbar}
        <button type="button" class="density-toggle" aria-pressed={density() === "expanded"} aria-label={`Row density: ${density()}`}
          title={`Row density: ${density() === "compact" ? "compact one-line rows; switch to expanded" : "expanded two-line rows; switch to compact"}`}
          onClick={() => setDensity(density() === "compact" ? "expanded" : "compact")}>{density() === "compact" ? "☰" : "▤"}</button>
      </div>
    </Show>
    <div class="nav-tabs" role="tablist" aria-label="Browse">
      <For each={TABS}>{([id, label]) =>
        <button type="button" role="tab" id={tabId(id)} aria-selected={tab() === id} aria-controls={`${tabId(id)}-panel`} tabindex={tab() === id ? 0 : -1}
          onClick={() => { setTab(id); setFrozen(null); clearPreview() }}
          onKeyDown={event => {
            // Arrow keys move between chips in reading order (mirrored in RTL by the browser's layout direction).
            const rtl = event.currentTarget.matches(":dir(rtl)")
            const step = event.key === "ArrowRight" ? (rtl ? -1 : 1) : event.key === "ArrowLeft" ? (rtl ? 1 : -1) : 0
            if (!step) return
            event.preventDefault()
            const index = (TABS.findIndex(([value]) => value === tab()) + step + TABS.length) % TABS.length
            setTab(TABS[index][0])
            document.getElementById(tabId(TABS[index][0]))?.focus()
          }}>
          <span class="nav-tab-label">{label}</span>
        </button>}</For>
    </div>
    {/* Explicit requests only: attention records, permissions, questions, delivered requests. A finished or
      * idle agent is activity: its row and status say it, never a Needs you row. */}
    <NeedsYouBand />
    <div role="tabpanel" ref={listEl} id={`${tabId(tab())}-panel`} aria-labelledby={tabId(tab())} class="nav-tab-panel">
      <Show when={tab() === "agents"}>{props.agents}</Show>
      <Show when={tab() === "all"}>
        <Show when={props.searching} fallback={
          <>
            {/* Agents running now: a turn in progress or waiting on a permission or question. Listed above Recent, same rows (the
              * avatar's spinner is the live cue, the time column is how long the turn has run); hidden when none. */}
            <Show when={active().length}>
              <section class="active-section" aria-label={`Active, ${active().length}`}>
                <div class="nav-heading">Active <span class="nav-heading-count" dir="ltr">{active().length}</span></div>
                <div class="recent-list active-list">
                  <For each={active()}>{row => row.node}</For>
                </div>
              </section>
            </Show>
            <div class="recent-heading">
              <span class="nav-heading">Recent</span>
              <details class="recent-order">
                <summary title="How Recent is ordered">{[ORDER_LABEL[order()], "▾"].join(" ")}</summary>
                <div role="group" aria-label="Recent order">
                  <For each={ORDER_MODES}>{mode => <button type="button" aria-pressed={order() === mode} onClick={() => setOrder(mode)}>{ORDER_LABEL[mode]}</button>}</For>
                </div>
              </details>
            </div>
            <Show when={pending().length}>
              <button type="button" class="new-items" onClick={applyNew}>{pending().length} new ↑</button>
            </Show>
            {props.statuses}
            <div class="recent-list">
              <For each={visibleRecent()}>{(row, index) => {
                const group = () => groupOf(row)
                // A heading marks each change of day; a list that is all undated needs none.
                const heading = () => group() !== undefined && (index() === 0 ? group() !== "undated" : group() !== groupOf(shown()[index() - 1]))
                return <>
                  <Show when={heading()}><div class="nav-heading nav-day">{GROUP_LABEL[group()!]}</div></Show>
                  <Show when={row.kind === "agent"} fallback={<div class="recent-row" {...previewAttrs(row)}>{row.node}</div>}>{row.node}</Show>
                </>
              }}</For>
            </div>
            <Show when={hiddenRecent()}>
              <button type="button" class="link-button nav-more recent-more" aria-expanded="false" onClick={() => setRecentExpanded(true)}>{hiddenRecent()} more in Recent</button>
            </Show>
            <Show when={!shown().length && !active().length}><div class="dim nav-empty">{queue.surfaces.error() ?? "Nothing recent yet."}</div></Show>
          </>
        }>{props.agents}</Show>
      </Show>
      <Show when={tab() === "decisions"}>
        <div class="decision-views" role="radiogroup" aria-label="Decisions view">
          <For each={views()}>{([id, label]) =>
            <button type="button" role="radio" class="decision-view" aria-checked={decisionView() === id} tabindex={decisionView() === id ? 0 : -1} data-view={id}
              aria-label={id === "requests" ? "Permissions and questions" : undefined} title={id === "requests" ? "Past permission and question requests" : undefined}
              onClick={() => { setDecisionView(id); if (id === "requests") void refetchRequests() }}
              onKeyDown={event => {
                if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return
                event.preventDefault()
                const ids = views().map(([value]) => value)
                const rtl = event.currentTarget.matches(":dir(rtl)")
                const forward = event.key === "ArrowDown" || event.key === (rtl ? "ArrowLeft" : "ArrowRight")
                const next = ids[(ids.indexOf(decisionView()) + (forward ? 1 : ids.length - 1)) % ids.length]
                setDecisionView(next)
                if (next === "requests") void refetchRequests()
                event.currentTarget.parentElement?.querySelector<HTMLElement>(`[data-view=${next}]`)?.focus()
              }}>
              {label}<Show when={id === "open" && decisions().length + linkedDecisions().length}><span class="decision-view-count" dir="ltr">{decisions().length + linkedDecisions().length}</span></Show>
            </button>}</For>
        </div>
        <FilterBox id="decisions" label="Decisions" />
        <Show when={decisionView() === "open"}>
          <For each={decisions()} fallback={<Show when={!linkedDecisions().length}><div class="dim nav-empty">{filter("decisions") ? "no matches" : "Nothing needs you."}</div></Show>}>{entry => <DecisionRow entry={entry} />}</For>
          <For each={linkedDecisions()}>{item => <LinkedRow item={item} />}</For>
        </Show>
        <Show when={decisionView() === "requests" && requests()}>
          <ul class="nav-history" aria-label="Past permission and question requests">
            <For each={pastRequests()} fallback={<li class="dim nav-empty">{filter("decisions") ? "no matches" : "No past requests seen on this host."}</li>}>{row =>
              <li><a href={sessionHref(row.request.session, dashboard.activity.session(row.request.session)?.directory)} class="nav-item nav-decision nav-history-row" data-kind={row.request.kind}
                data-status={row.request.resolution ?? "open"}>
                <span class="nav-kind" aria-hidden="true">{row.request.kind === "permission" ? "!" : "?"}</span>
                <span class="nav-title" dir="auto">{row.title}</span>
                <span class="nav-history-meta"><span class="nav-history-status">{row.request.resolution ? RESOLUTION[row.request.resolution] ?? row.request.resolution : "Waiting"}</span>
                  {" · "}{row.request.kind}<Show when={row.request.editspace}>{name => <> · <bdi dir="auto">{name()}</bdi></>}</Show> · <time dateTime={new Date(row.at).toISOString()}>{ago(row.at)}</time></span>
              </a></li>}</For>
          </ul>
        </Show>
        <Show when={decisionView() === "history" || (decisionView() === "requests" && requests.state === "ready" && !requests())}>
          <ul class="nav-history" aria-label="Decision history">
            <For each={history()} fallback={<li class="dim nav-empty">{filter("decisions") ? "no matches" : "No earlier decisions on this host."}</li>}>{row => row.kind === "record"
              ? (() => {
                const [word, glyph] = historyStatus(row.record)
                const choice = () => row.record.options.find(option => option.id === row.record.answer?.choice_id)?.label
                return <li><a href={itemHref(row.key)} class="nav-item nav-decision nav-history-row" classList={{ active: open(row.key) }} aria-current={open(row.key) ? "page" : undefined}
                  data-status={word === "Blocked" ? "blocked" : row.record.status} data-nav-item={row.key}>
                  <span class="nav-kind" aria-hidden="true">{glyph}</span>
                  <span class="nav-title" dir="auto">{row.record.title}</span>
                  <span class="nav-history-meta"><span class="nav-history-status">{word}</span><Show when={choice()}>{label => <> · <bdi dir="auto">{label()}</bdi></>}</Show>
                    {" · "}<bdi dir="auto">{row.record.lane ?? row.record.editspace}</bdi> · <time dateTime={new Date(row.at).toISOString()}>{ago(row.at)}</time></span>
                </a></li>
              })()
              : <li><a href={sessionHref(row.failure.sessionID, row.failure.directory)} class="nav-item nav-decision nav-history-row" data-status="ignored" title={failureLabel(row.failure)}>
                <span class="nav-kind" aria-hidden="true">×</span>
                <span class="nav-title" dir="auto">{dashboard.activity.session(row.failure.sessionID)?.title ?? row.failure.sessionID}</span>
                <span class="nav-history-meta"><span class="nav-history-status">Ignored failure</span> · {failureAge(row.failure.time, Date.now())}</span>
              </a></li>}</For>
          </ul>
        </Show>
      </Show>
      <Show when={tab() === "surfaces"}>
        <FilterBox id="surfaces" label="Surfaces" />
        <Show when={surfaceTypes().length}>
          <div class="surface-types" role="group" aria-label="Surface type">
            <For each={surfaceTypes()}>{([id, label]) =>
              <button type="button" class="agent-filter" aria-pressed={surfaceType() === id} onClick={() => setSurfaceType(surfaceType() === id ? undefined : id)}>{label}</button>}</For>
          </div>
        </Show>
        <For each={surfaceRows()} fallback={<div class="dim nav-empty">{filter("surfaces") || surfaceType() ? "no matches" : queue.surfaces.error() ?? "No surfaces."}</div>}>{(row, index) => <>
          <Show when={!(row.surface.updated_at > 0) && (index() === 0 || surfaceRows()[index() - 1].surface.updated_at > 0)}><div class="nav-heading nav-day">Date unknown</div></Show>
          <Show when={row.entry} fallback={<SurfaceRow surface={row.surface} fresh={row.fresh} />}>{entry => <HostSurfaceRow entry={entry()} />}</Show>
        </>}</For>
      </Show>
    </div>
    <Show when={preview()}>{value => <div class="sidebar-preview" style={{ top: `${value().top}px`, ...(value().left !== undefined ? { left: `${value().left}px` } : { right: `${value().right}px` }) }}>
      <Show when={value().data.kind}><div class="sidebar-preview-kind">{value().data.kind}</div></Show>
      <div class="sidebar-preview-title" dir="auto">{value().data.title}</div>
      <Show when={value().data.agent}><div class="sidebar-preview-line"><span class="sidebar-preview-agent">{value().data.agent}</span> published{value().data.owner ? <> · for <bdi dir="auto">{value().data.owner}</bdi></> : null}</div></Show>
      <Show when={!value().data.agent && value().data.owner}><div class="sidebar-preview-line"><bdi dir="auto">{value().data.owner}</bdi></div></Show>
      <Show when={value().data.host || value().data.meta}><div class="sidebar-preview-line">{[value().data.host, value().data.meta].filter(Boolean).join(" · ")}</div></Show>
      <Show when={value().data.whatsNew}><div class="sidebar-preview-line sidebar-preview-new" dir="auto">{value().data.whatsNew}</div></Show>
      <Show when={value().decision}>{decision => <div class="sidebar-preview-decision">
        <div class="sidebar-preview-line">{decision().pending ? "Options offered · none chosen yet"
          : decision().options.some(option => option.chosen) ? `Chosen${decision().answeredAt ? ` ${shortDateTime(decision().answeredAt!)}` : ""}`
          : decision().text ? `Answered in words${decision().answeredAt ? ` ${shortDateTime(decision().answeredAt!)}` : ""}` : "No option recorded as chosen"}</div>
        <ul class="sidebar-preview-options">
          <For each={decision().options}>{option => <li data-chosen={option.chosen ? "" : undefined}>
            <span class="sidebar-preview-mark" aria-hidden="true">{option.chosen ? "✓" : "·"}</span>
            <bdi dir="auto">{option.label}</bdi>
            <Show when={option.chosen}><span class="sr-only"> (chosen)</span></Show>
            <Show when={option.recommended}><span class="sidebar-preview-recommended"> · recommended</span></Show>
          </li>}</For>
        </ul>
        <Show when={decision().unknownChoice}>{choice => <div class="sidebar-preview-line">Chosen: <bdi dir="auto">{choice()}</bdi> (not among the options)</div>}</Show>
        <Show when={decision().text}>{text => <div class="sidebar-preview-line sidebar-preview-answer" dir="auto">“{text()}”</div>}</Show>
      </div>}</Show>
      <div class="sidebar-preview-foot">preview only · nothing marked seen</div>
    </div>}</Show>
  </div>
}
