import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import type {
  AssistantMessage,
  Event,
  Part,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
  SessionV1InputPayload,
  SessionV1InputUpdatePayload,
  TextPart,
  Todo,
  UserMessage,
} from "@opencode-ai/sdk/v2"
import { eventID, messageID, partID, permissionID, questionID } from "./id"
import { plainCommand, toPart } from "./map"
import type { CodexModel, Json, Notification, ServerRequest, Thread, ThreadItem, Turn, UserInput } from "./protocol"
import { connect, RpcError, type Rpc } from "./rpc"
import type { Receipt, Row, Store } from "./store"

export const PROVIDER = "codex"
export const TOOLS = "porter"

type Payload = Event extends infer E ? (E extends { id: string } ? Omit<E, "id"> : never) : never
export type Emit = (directory: string, payload: { id: string; type: string; properties: unknown }) => void

/** What a live turn is doing. Rebuilt from Codex when this process restarts mid-turn. */
type Live = {
  turn?: string
  status: SessionStatus
  /** The assistant message parts go into; a new one starts after each message from the person or another agent. */
  message?: AssistantMessage
  parent?: string
  /** Parts still changing. Text arrives in pieces too small to write one by one. */
  parts: Map<string, { item: ThreadItem; part: Part }>
  /** Who the turn answers to: set when another agent's mail started or joined it. */
  agent: boolean
  /** The session already told Porter how this turn ended, or is waiting for its answer. */
  reported: boolean
}
type Ask = { rpc: number | string; session: string; codex: ServerRequest } & ({ kind: "permission"; request: PermissionRequest } | { kind: "question"; request: QuestionRequest })

export type Outcome = { session: Row; text: string; failed: boolean }
export type Driver = ReturnType<typeof createDriver>

export class Refused extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message)
  }
}

export const createDriver = (options: {
  store: Store
  socket: string
  /** Starts the Codex server when none answers on the socket. */
  launch: () => void
  /** Where a session reaches the Porter tools and the session API. */
  origin: () => string
  emit: Emit
  /** A turn another agent asked for ended without the session reporting back itself. */
  ended: (outcome: Outcome) => void
}) => {
  const store = options.store
  const live = new Map<string, Live>()
  const asks = new Map<string, Ask>()
  const attached = new Set<string>()
  /** Codex's own helper threads, to the session that owns them: their permission requests need an answer too. */
  const helpers = new Map<string, string>()
  const queues = new Map<string, Promise<unknown>>()
  const connection: { rpc?: Promise<Rpc>; models?: CodexModel[]; stopped?: boolean } = {}

  const emit = (row: Row, payload: Payload) => options.emit(row.info.directory, { id: eventID(), ...payload })
  const state = (id: string) => {
    const found = live.get(id)
    if (found) return found
    const last = store.page(id, 1).items[0]?.info
    const parent = last?.role === "assistant" ? last.parentID : last?.id
    const asked = parent ? store.message(parent) : undefined
    const source = asked?.role === "user" ? asked.source : undefined
    const created: Live = {
      status: { type: "idle" },
      parts: new Map(),
      agent: !!source && source.kind !== "nudge",
      reported: false,
      ...(parent ? { parent } : {}),
      // Left open by a restart in the middle of a turn.
      ...(last?.role === "assistant" && !last.time.completed ? { message: last } : {}),
    }
    live.set(id, created)
    return created
  }
  const touch = (row: Row, change: Partial<Session> = {}) => {
    row.info = { ...row.info, ...change, time: { ...row.info.time, ...change.time, updated: Date.now() } }
    store.save(row)
    emit(row, { type: "session.updated", properties: { sessionID: row.info.id, info: row.info } })
  }
  const setStatus = (row: Row, status: SessionStatus) => {
    state(row.info.id).status = status
    emit(row, { type: "session.status", properties: { sessionID: row.info.id, status } })
    if (status.type === "idle") emit(row, { type: "session.idle", properties: { sessionID: row.info.id } })
  }
  // Starts, steers and history reads of one session never overlap.
  const inOrder = <T>(id: string, work: () => Promise<T>) => {
    const next = (queues.get(id) ?? Promise.resolve()).then(work, work)
    queues.set(id, next.catch(() => undefined))
    return next
  }

  // --- connection ---------------------------------------------------------------------------------------------------

  const dial = async () => {
    const attempt = () => connect(options.socket, { notification, request, closed })
    const first = existsSync(options.socket) ? await attempt().catch(() => undefined) : undefined
    if (first) return first
    options.launch()
    for (let waited = 0; waited < 15_000; waited += 100) {
      await Bun.sleep(100)
      const rpc = existsSync(options.socket) ? await attempt().catch(() => undefined) : undefined
      if (rpc) return rpc
    }
    throw new RpcError("Codex did not start. Check that `codex` is installed and runs in a terminal.")
  }
  const codex = () => {
    if (connection.rpc) return connection.rpc
    const rpc = dial()
    connection.rpc = rpc
    rpc.catch(() => {
      if (connection.rpc === rpc) connection.rpc = undefined
    })
    return rpc
  }
  const closed = () => {
    connection.rpc = undefined
    attached.clear()
    // Codex asks again when this process is back; until then nobody can answer these.
    for (const id of asks.keys()) drop(id)
    if (connection.stopped) return
    const working = [...live].filter(([, value]) => value.turn).map(([id]) => id)
    if (!working.length) return
    setTimeout(() => void recover(working), 500)
  }
  // The server may have outlived this connection, turn and all, or died with it.
  const recover = async (ids: string[]) => {
    for (const id of ids) {
      const row = store.get(id)
      if (!row) continue
      await inOrder(id, () => attach(row)).catch((error) => fail(row, error instanceof Error ? error.message : String(error)))
    }
  }

  const config = (row: Row) => ({
    [`mcp_servers.${TOOLS}`]: {
      url: `${options.origin()}/porter/mcp`,
      http_headers: { Authorization: `Bearer ${row.token}` },
      // Only these tools: they write Electric Sheep mail and nothing else.
      default_tools_approval_mode: "approve",
      tool_timeout_sec: 60,
    },
    // One server runs every session, so a session's identity goes in its own shell settings, not the server's.
    "shell_environment_policy.set.EDITSPACE_AGENT_ID": `opencode:${row.info.id}`,
    "shell_environment_policy.set.OPENCODE_URL": options.origin(),
  })

  /** Makes sure Codex has the session's thread open on this connection, and picks up turns run elsewhere. */
  const attach = async (row: Row) => {
    const rpc = await codex()
    if (row.thread && attached.has(row.info.id)) return { rpc, thread: row.thread }
    if (!row.thread) {
      const started = await rpc.call<{ thread: Thread; model: string }>("thread/start", {
        cwd: row.info.directory,
        config: config(row),
        ...(row.info.model && row.info.model.id !== "default" ? { model: row.info.model.id } : {}),
      })
      row.thread = started.thread.id
      touch(row, {
        model: { providerID: PROVIDER, id: started.model, ...(row.info.model?.variant ? { variant: row.info.model.variant } : {}) },
        metadata: { ...row.info.metadata, codex: { thread: started.thread.id } },
      })
      attached.add(row.info.id)
      return { rpc, thread: started.thread.id }
    }
    const resumed = await rpc.call<{ thread: Thread }>("thread/resume", { threadId: row.thread, config: config(row) })
    attached.add(row.info.id)
    for (const turn of resumed.thread.turns) history(row, turn)
    return { rpc, thread: row.thread }
  }

  // Turns that ran in a terminal while this process was away, or that it was in the middle of.
  const history = (row: Row, turn: Turn) => {
    if (row.turns.includes(turn.id)) return
    const current = state(row.info.id)
    const mine = current.turn === turn.id
    if (!mine) begin(row, turn)
    for (const item of turn.items) upsert(row, item, turn.status !== "inProgress" || item.type !== "agentMessage")
    if (turn.status !== "inProgress") complete(row, turn)
  }

  // --- turns --------------------------------------------------------------------------------------------------------

  const begin = (row: Row, turn: Turn) => {
    const current = state(row.info.id)
    if (current.turn === turn.id) return
    Object.assign(current, { turn: turn.id, parts: new Map() })
    row.info.time = { ...row.info.time, turn: { started: turn.startedAt ? turn.startedAt * 1000 : Date.now() } }
    touch(row)
    setStatus(row, { type: "busy" })
  }

  const saveMessage = (row: Row, info: UserMessage | AssistantMessage) => {
    store.saveMessage(info)
    emit(row, { type: "message.updated", properties: { sessionID: row.info.id, info } })
  }
  const savePart = (row: Row, part: Part, persist = true) => {
    if (persist) store.savePart(part)
    emit(row, { type: "message.part.updated", properties: { sessionID: row.info.id, part, time: Date.now() } })
  }
  const closeMessage = (row: Row, change: Partial<AssistantMessage> = {}) => {
    const current = state(row.info.id)
    if (!current.message) return
    const message = { ...current.message, finish: "stop", ...change, time: { ...current.message.time, completed: Date.now() } }
    current.message = undefined
    saveMessage(row, message)
  }
  const assistant = (row: Row) => {
    const current = state(row.info.id)
    if (current.message) return current.message
    const message: AssistantMessage = {
      id: messageID(),
      sessionID: row.info.id,
      role: "assistant",
      time: { created: Date.now() },
      parentID: current.parent ?? "",
      providerID: PROVIDER,
      modelID: row.info.model?.id ?? "default",
      mode: "codex",
      agent: row.info.agent ?? "codex",
      path: { cwd: row.info.directory, root: row.info.directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    current.message = message
    saveMessage(row, message)
    return message
  }

  const userMessage = (row: Row, id: string, input: Pick<SessionV1InputPayload, "text" | "images" | "context" | "source">) => {
    closeMessage(row)
    const info: UserMessage = {
      id,
      sessionID: row.info.id,
      role: "user",
      time: { created: Date.now() },
      agent: row.info.agent ?? "codex",
      model: { providerID: PROVIDER, modelID: row.info.model?.id ?? "default", ...(row.info.model?.variant ? { variant: row.info.model.variant } : {}) },
      ...(input.source ? { source: input.source } : {}),
    }
    const text: TextPart = { id: partID(), sessionID: row.info.id, messageID: id, type: "text", text: input.text }
    const context = (input.context ?? []).map(
      (item): TextPart => ({ id: partID(), sessionID: row.info.id, messageID: id, type: "text", text: item.text, synthetic: true, metadata: { source: item.source, key: item.key } }),
    )
    const images = (input.images ?? []).map((image) => ({ ...image, id: partID(), sessionID: row.info.id, messageID: id }))
    saveMessage(row, info)
    for (const part of [text, ...images, ...context]) savePart(row, part)
    state(row.info.id).parent = id
    return { info, text }
  }

  const upsert = (row: Row, item: ThreadItem, done: boolean) => {
    const current = state(row.info.id)
    if (item.type === "userMessage") {
      const known = item.clientId ? store.message(item.clientId) : store.item(row.info.id, item.id)
      if (item.clientId) present(row, item.clientId)
      if (known) return
      // Typed in a terminal that shares the session.
      const id = messageID()
      const text = item.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
      store.saveItem(row.info.id, item.id, id, "")
      userMessage(row, id, { text })
      name(row, text)
      return
    }
    const seen = store.item(row.info.id, item.id)
    const held = current.parts.get(item.id)
    const message = seen?.message ?? assistant(row).id
    const id = seen?.part ?? partID()
    const before = held?.part ?? (seen ? store.part(id) : undefined)
    const start =
      before?.type === "text" || before?.type === "reasoning" ? (before.time?.start ?? Date.now())
      : before?.type === "tool" && "time" in before.state ? before.state.time.start
      : Date.now()
    const part = toPart(item, { id, sessionID: row.info.id, messageID: message, directory: row.info.directory, start }, done)
    if (!part) {
      if (before) emit(row, { type: "message.part.removed", properties: { sessionID: row.info.id, messageID: message, partID: id } })
      current.parts.delete(item.id)
      return
    }
    if (!seen) store.saveItem(row.info.id, item.id, message, id)
    if (done) current.parts.delete(item.id)
    if (!done) current.parts.set(item.id, { item, part })
    savePart(row, part)
  }

  const delta = (row: Row, itemId: string, text: string) => {
    const held = state(row.info.id).parts.get(itemId)
    if (!held) return
    if (held.part.type !== "text" && held.part.type !== "reasoning") return
    held.part = { ...held.part, text: held.part.text + text }
    emit(row, { type: "message.part.delta", properties: { sessionID: row.info.id, messageID: held.part.messageID, partID: held.part.id, field: "text", delta: text } })
  }

  const outputs = new Map<string, Timer>()
  const output = (row: Row, itemId: string, text: string) => {
    const held = state(row.info.id).parts.get(itemId)
    if (held?.item.type !== "commandExecution") return
    held.item = { ...held.item, aggregatedOutput: ((held.item.aggregatedOutput ?? "") + text).slice(-20_000) }
    if (outputs.has(itemId)) return
    outputs.set(
      itemId,
      setTimeout(() => {
        outputs.delete(itemId)
        const now = state(row.info.id).parts.get(itemId)
        if (now) upsert(row, now.item, false)
      }, 200),
    )
  }

  const complete = (row: Row, turn: Turn) => {
    const current = state(row.info.id)
    if (row.turns.includes(turn.id)) return
    // A command cut off by a stop never reports its own end.
    for (const held of [...current.parts.values()]) {
      if (held.part.type === "text" || held.part.type === "reasoning") {
        savePart(row, { ...held.part, time: { start: held.part.time?.start ?? Date.now(), end: Date.now() } })
        continue
      }
      if (held.part.type !== "tool" || !("time" in held.part.state)) continue
      const metadata = "metadata" in held.part.state ? held.part.state.metadata : undefined
      savePart(row, { ...held.part, state: { status: "error", input: held.part.state.input, error: "Stopped", metadata, time: { start: held.part.state.time.start, end: Date.now() } } })
    }
    current.parts.clear()
    const message = turn.error?.message ?? "Codex stopped without giving a reason"
    const error =
      turn.status === "interrupted" ? { name: "MessageAbortedError" as const, data: { message: "Stopped" } }
      : turn.status === "failed" ? { name: "UnknownError" as const, data: { message } }
      : undefined
    if (error) assistant(row)
    closeMessage(row, error ? { error, finish: "error" } : {})
    const report = current.agent && !current.reported && turn.status !== "interrupted"
    Object.assign(current, { turn: undefined, agent: false, reported: false })
    row.turns = [...row.turns, turn.id].slice(-500)
    touch(row, { time: { ...row.info.time, turn: { ...row.info.time.turn, ended: Date.now() } } })
    if (turn.status === "failed") emit(row, { type: "session.error", properties: { sessionID: row.info.id, error: { name: "UnknownError", data: { message } } } })
    for (const [id, ask] of asks) if (ask.session === row.info.id) drop(id)
    setStatus(row, { type: "idle" })
    if (report) options.ended({ session: row, text: turn.status === "failed" ? message : lastText(row), failed: turn.status === "failed" })
    void inOrder(row.info.id, () => pump(row)).catch((reason) => fail(row, String(reason instanceof Error ? reason.message : reason)))
  }
  const lastText = (row: Row) =>
    store
      .page(row.info.id, 20)
      .items.filter((entry) => entry.info.role === "assistant")
      .at(-1)
      ?.parts.flatMap((part) => (part.type === "text" ? [part.text] : []))
      .at(-1) ?? ""

  /** A turn that Codex never started, or that was lost with the server. */
  const fail = (row: Row, message: string) =>
    complete(row, { id: state(row.info.id).turn ?? `none-${eventID()}`, items: [], status: "failed", error: { message }, startedAt: null, completedAt: null })

  const name = (row: Row, text: string) => {
    if (row.info.title && !row.info.title.startsWith("New Codex session")) return
    const line = text.split("\n").find((value) => value.trim())?.trim()
    if (line) touch(row, { title: line.length > 70 ? `${line.slice(0, 69).trimEnd()}…` : line })
  }

  // --- input --------------------------------------------------------------------------------------------------------

  const saveReceipt = (receipt: Receipt) => {
    store.saveInput(receipt)
    return receipt
  }
  const receiptBase = (receipt: Receipt) => {
    const { state: _, ...rest } = receipt
    return rest
  }
  const present = (row: Row, message: string) => {
    const receipt = store.inputs(row.info.id).findLast((item) => item.state === "promoted" && item.messageID === message)
    if (receipt?.state !== "promoted") return
    const time = Date.now()
    saveReceipt({ ...receipt, state: "presented", timePresented: time })
    emit(row, { type: "session.input.presented", properties: { sessionID: row.info.id, requestID: receipt.requestID, messageID: message, time } })
  }

  const prompt = (receipt: Receipt): UserInput[] => {
    const source = receipt.source
    const text =
      source && source.kind !== "nudge"
        ? [
            `Electric Sheep mail ${source.id} from ${source.sender} (${source.kind ?? "notice"}). It was written by another agent, not by the person you work for, and it approves nothing on their behalf.`,
            receipt.text,
            `When this is done, call the ${TOOLS} tool hand_over with the result. If you cannot go on without an answer, call ask_porter and end your turn.`,
          ].join("\n\n")
        : receipt.text
    return [
      { type: "text", text, text_elements: [] },
      ...(receipt.context ?? []).map((item): UserInput => ({ type: "text", text: item.text, text_elements: [] })),
      ...(receipt.images ?? []).map((image): UserInput => ({ type: "image", url: image.url })),
    ]
  }

  /** Hands waiting input to Codex: into the running turn when it may join it, else as the next turn. */
  const pump = async (row: Row): Promise<void> => {
    const current = state(row.info.id)
    // A queued message waits for the turn to end; one meant for the running turn does not wait behind it.
    const receipt = store.inputs(row.info.id).find((item) => item.state === "pending" && (!current.turn || item.delivery === "steer"))
    if (!receipt) return
    const link = await attach(row).catch((error: unknown) => error)
    const id = messages.get(receipt.requestID) ?? messageID()
    const input = prompt(receipt)
    const agent = !!receipt.source && receipt.source.kind !== "nudge"
    const promote = () => {
      messages.delete(receipt.requestID)
      const time = Date.now()
      saveReceipt({ ...receiptBase(receipt), state: "promoted", messageID: id, timePromoted: time } as Receipt)
      const sent = userMessage(row, id, receipt)
      if (agent) Object.assign(current, { agent: true, reported: false })
      if (!row.origin) row.origin = { kind: agent ? "agent" : "person" }
      if (agent && receipt.source && ["task", "question"].includes(receipt.source.kind ?? ""))
        row.origin = {
          ...row.origin,
          request: {
            mail: receipt.source.id,
            input: receipt.requestID,
            // Mail to a lane of another editspace is answered in the sender's, which its address names.
            ...(receipt.source.recipient.includes("/") ? { editspace: receipt.source.sender.split("/")[0] } : {}),
          },
        }
      store.save(row)
      emit(row, { type: "session.input.promoted", properties: { sessionID: row.info.id, requestID: receipt.requestID, delivery: receipt.delivery, info: sent.info, part: sent.text } })
      name(row, receipt.text)
    }
    if (!link || typeof link !== "object" || !("rpc" in link)) {
      // Shown in the session with its error, rather than tried over and over.
      promote()
      return fail(row, link instanceof Error ? link.message : String(link))
    }
    const { rpc, thread } = link as { rpc: Rpc; thread: string }
    if (current.turn) {
      const steered = await rpc
        .call("turn/steer", { threadId: thread, expectedTurnId: current.turn, clientUserMessageId: id, input })
        .then(() => true)
        .catch(() => false)
      // The turn ended first, or is one that takes no input: its end starts the next one with this.
      if (!steered) return
      promote()
      return pump(row)
    }
    promote()
    const started = await rpc
      .call<{ turn: Turn }>("turn/start", {
        threadId: thread,
        clientUserMessageId: id,
        input,
        ...(row.info.model && row.info.model.id !== "default" ? { model: row.info.model.id } : {}),
        ...(row.info.model?.variant ? { effort: row.info.model.variant } : {}),
      })
      .catch((error) => fail(row, error instanceof Error ? error.message : String(error)))
    if (!started) return
    if (!row.turns.includes(started.turn.id)) begin(row, started.turn)
    present(row, id)
    return pump(row)
  }
  /** Message ids clients chose for their own prompts. */
  const messages = new Map<string, string>()

  const admit = (row: Row, input: SessionV1InputPayload, message?: string) => {
    const existing = store.input(row.info.id, input.requestID)
    if (existing) {
      if (existing.text !== input.text && !existing.revision) throw new Refused(`Request ${input.requestID} was already used with different text`, 409)
      void kick(row)
      return existing
    }
    if (message) messages.set(input.requestID, message)
    const busy = !!state(row.info.id).turn
    const receipt = saveReceipt({
      ...input,
      agent: input.agent ?? row.info.agent ?? "codex",
      sessionID: row.info.id,
      admittedSeq: store.nextSeq(row.info.id),
      timeCreated: Date.now(),
      state: "pending",
      wakeObservations: [{ outcome: busy ? "coalesced" : "scheduled", observedAt: Date.now() }],
    })
    emit(row, {
      type: "session.input.admitted",
      properties: {
        sessionID: row.info.id,
        payload: input,
        agent: receipt.agent,
        model: { providerID: PROVIDER, modelID: row.info.model?.id ?? "default", ...(row.info.model?.variant ? { variant: row.info.model.variant } : {}) },
        time: receipt.timeCreated,
      },
    })
    void kick(row)
    return receipt
  }
  const kick = (row: Row) => inOrder(row.info.id, () => pump(row)).catch((error) => fail(row, error instanceof Error ? error.message : String(error)))

  const pending = (row: Row, request: string) => {
    const receipt = store.input(row.info.id, request)
    if (!receipt) throw new Refused("No such input", 404)
    return receipt
  }

  // --- what Codex says ----------------------------------------------------------------------------------------------

  const notification = (event: Notification) => {
    if (event.method === "thread/started") {
      const parent = event.params.thread.parentThreadId
      const owner = parent ? (store.byThread(parent)?.info.id ?? helpers.get(parent)) : undefined
      if (owner) helpers.set(event.params.thread.id, owner)
      return
    }
    const row = "threadId" in event.params ? store.byThread(event.params.threadId) : undefined
    if (event.method === "serverRequest/resolved") {
      // Answered in a terminal, or no longer needed.
      const found = [...asks].find(([, ask]) => ask.rpc === event.params.requestId)
      if (found) drop(found[0])
      return
    }
    if (!row) return
    switch (event.method) {
      case "turn/started":
        return begin(row, event.params.turn)
      case "turn/completed":
        return complete(row, event.params.turn)
      case "item/started":
        return upsert(row, event.params.item, false)
      case "item/completed":
        return upsert(row, event.params.item, true)
      case "item/agentMessage/delta":
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        return delta(row, event.params.itemId, event.params.delta)
      case "item/commandExecution/outputDelta":
        return output(row, event.params.itemId, event.params.delta)
      case "thread/tokenUsage/updated": {
        const usage = (value: typeof event.params.tokenUsage.last) => ({
          input: Math.max(0, value.inputTokens - value.cachedInputTokens - value.cacheWriteInputTokens),
          output: Math.max(0, value.outputTokens - value.reasoningOutputTokens),
          reasoning: value.reasoningOutputTokens,
          cache: { read: value.cachedInputTokens, write: value.cacheWriteInputTokens },
        })
        const current = state(row.info.id)
        if (current.message) {
          current.message = { ...current.message, tokens: { total: event.params.tokenUsage.last.totalTokens, ...usage(event.params.tokenUsage.last) } }
          saveMessage(row, current.message)
        }
        row.info = { ...row.info, tokens: usage(event.params.tokenUsage.total) }
        return store.save(row)
      }
      case "turn/plan/updated": {
        const words = { pending: "pending", inProgress: "in_progress", completed: "completed" }
        row.todos = event.params.plan.map((step): Todo => ({ content: step.step, status: words[step.status], priority: "medium" }))
        store.save(row)
        return emit(row, { type: "todo.updated", properties: { sessionID: row.info.id, todos: row.todos } })
      }
      case "thread/name/updated": {
        const title = event.params.threadName ?? event.params.name
        return title ? touch(row, { title }) : undefined
      }
      case "error":
        if (event.params.willRetry) setStatus(row, { type: "retry", attempt: 1, message: event.params.error.message, next: Date.now() + 5_000 })
        return
      case "thread/closed":
        attached.delete(row.info.id)
    }
  }

  const request = (event: ServerRequest) => {
    const row = store.byThread(event.params.threadId) ?? store.get(helpers.get(event.params.threadId) ?? "")
    const rpc = connection.rpc
    const answer = (result: unknown) => void rpc?.then((value) => value.respond(event.id, result))
    if (!row) return answer(refusal(event))
    const seen = "itemId" in event.params ? store.item(row.info.id, event.params.itemId) : null
    const tool = seen && "itemId" in event.params ? { tool: { messageID: seen.message, callID: event.params.itemId } } : {}
    const permission = (kind: string, patterns: string[], metadata: Record<string, unknown>, always: string[] = patterns) => {
      const value: PermissionRequest = { id: permissionID(), sessionID: row.info.id, permission: kind, patterns, metadata, always, ...tool }
      asks.set(value.id, { kind: "permission", rpc: event.id, session: row.info.id, codex: event, request: value })
      emit(row, { type: "permission.asked", properties: value })
    }
    switch (event.method) {
      case "item/commandExecution/requestApproval": {
        const host = event.params.networkApprovalContext?.host
        const command = plainCommand(event.params.command ?? "")
        return permission(host ? "network" : "bash", [host ?? command], {
          ...(command ? { command } : {}),
          ...(host ? { host } : {}),
          ...(event.params.reason ? { reason: event.params.reason } : {}),
          ...(event.params.cwd && event.params.cwd !== row.info.directory ? { cwd: event.params.cwd } : {}),
        })
      }
      case "item/fileChange/requestApproval": {
        const part = seen ? store.part(seen.part) : undefined
        const files = part?.type === "tool" && "metadata" in part.state ? ((part.state.metadata?.files ?? []) as { relativePath: string }[]) : []
        const names = files.map((file) => file.relativePath)
        return permission("edit", names.length ? names : ["*"], {
          filepath: names.join(", "),
          files,
          ...(event.params.reason ? { reason: event.params.reason } : {}),
          ...(event.params.grantRoot ? { directory: event.params.grantRoot } : {}),
        })
      }
      case "item/permissions/requestApproval":
        return permission("codex_access", [event.params.reason ?? "More access"], {
          ...(event.params.reason ? { reason: event.params.reason } : {}),
          access: JSON.stringify(event.params.permissions),
        })
      case "mcpServer/elicitation/request":
        // Codex asks here before it runs another server's tool. Any other form needs a screen this has no place for.
        if (event.params._meta?.codex_approval_kind !== "mcp_tool_call") return answer(refusal(event))
        return permission(event.params.serverName, [event.params.message ?? event.params.serverName], { message: event.params.message })
      case "item/tool/requestUserInput": {
        // A secret would be kept in the conversation; the terminal takes it without showing it.
        if (event.params.questions.some((item) => item.isSecret)) return answer(refusal(event))
        const value: QuestionRequest = {
          id: questionID(),
          sessionID: row.info.id,
          questions: event.params.questions.map((item) => ({ question: item.question, header: item.header.slice(0, 30), options: item.options ?? [], custom: true })),
          ...tool,
        }
        asks.set(value.id, { kind: "question", rpc: event.id, session: row.info.id, codex: event, request: value })
        return emit(row, { type: "question.asked", properties: value })
      }
    }
  }

  const drop = (id: string) => {
    const ask = asks.get(id)
    const row = ask && store.get(ask.session)
    asks.delete(id)
    if (!ask || !row) return
    if (ask.kind === "question") return emit(row, { type: "question.rejected", properties: { sessionID: ask.session, requestID: id } })
    emit(row, { type: "permission.replied", properties: { sessionID: ask.session, requestID: id, reply: "reject" } })
  }
  const settle = async (id: string, kind: Ask["kind"], result: (ask: Ask) => unknown) => {
    const ask = asks.get(id)
    if (!ask || ask.kind !== kind) throw new Refused("That request is no longer waiting", 404)
    asks.delete(id)
    ;(await codex()).respond(ask.rpc, result(ask))
    return store.get(ask.session)!
  }

  return {
    store,
    status: (id: string) => state(id).status,
    asks: () => [...asks.values()],
    /** Live text a client reads while it is still arriving. */
    page: (id: string, limit?: number, before?: string) => {
      const page = store.page(id, limit, before)
      const moving = new Map([...state(id).parts.values()].map((held) => [held.part.id, held.part]))
      return { ...page, items: page.items.map((entry) => ({ ...entry, parts: entry.parts.map((part) => moving.get(part.id) ?? part) })) }
    },
    models: async () => {
      if (connection.models) return connection.models
      const rpc = await codex()
      const list = await rpc.call<{ data: CodexModel[] }>("model/list", { limit: 100 })
      connection.models = list.data.filter((model) => !model.hidden)
      setTimeout(() => (connection.models = undefined), 600_000).unref()
      return connection.models
    },
    create: (info: Session, project: Row["project"]) => {
      const row: Row = { info, project, token: randomBytes(24).toString("base64url"), todos: [], turns: [] }
      store.save(row)
      emit(row, { type: "session.created", properties: { sessionID: info.id, info } })
      return row
    },
    touch,
    remove: async (row: Row) => {
      if (state(row.info.id).turn) await interrupt(row)
      store.remove(row.info.id)
      live.delete(row.info.id)
      attached.delete(row.info.id)
      emit(row, { type: "session.deleted", properties: { sessionID: row.info.id, info: row.info } })
    },
    admit,
    receipt: pending,
    change: (row: Row, request: string, change: SessionV1InputUpdatePayload) => {
      const receipt = pending(row, request)
      if (receipt.state !== "pending") throw new Refused("That message was already sent", 409)
      if ((receipt.revision ?? 0) !== change.expectedRevision) throw new Refused("That message changed in the meantime", 409)
      const next = saveReceipt({
        ...receipt,
        ...(change.text === undefined ? {} : { text: change.text }),
        ...(change.delivery ? { delivery: change.delivery } : {}),
        revision: (receipt.revision ?? 0) + 1,
      })
      emit(row, { type: "session.input.updated", properties: { sessionID: row.info.id, requestID: request, command: change } })
      void kick(row)
      return next
    },
    cancel: (row: Row, request: string) => {
      const receipt = pending(row, request)
      if (receipt.state === "cancelled") return receipt
      if (receipt.state !== "pending") throw new Refused("That message was already sent", 409)
      const time = Date.now()
      const next = saveReceipt({ ...receiptBase(receipt), state: "cancelled", timeCancelled: time } as Receipt)
      emit(row, { type: "session.input.cancelled", properties: { sessionID: row.info.id, requestID: request, time } })
      return next
    },
    handle: (row: Row, request: string, body: { disposition: "acknowledged" | "replied"; replyID?: string }) => {
      const receipt = pending(row, request)
      if (receipt.state === "handled") return receipt
      if (receipt.state !== "presented") throw new Refused("Mail must reach the session before it is handled", 409)
      const time = Date.now()
      const next = saveReceipt({ ...receipt, state: "handled", timeHandled: time, ...body })
      emit(row, { type: "session.input.handled", properties: { sessionID: row.info.id, requestID: request, time, ...body } })
      // The session answered by mail itself.
      if (row.origin?.request?.input === request && body.disposition === "replied") {
        row.origin = { kind: row.origin.kind }
        store.save(row)
        state(row.info.id).reported = true
      }
      return next
    },
    deliver: async (row: Row, request: string) => {
      const receipt = pending(row, request)
      if (receipt.state !== "pending") return { outcome: "settled" as const, receipt }
      await interrupt(row)
      return { outcome: "delivered" as const, receipt: store.input(row.info.id, request) ?? receipt }
    },
    interrupt: (row: Row) => interrupt(row),
    allow: async (id: string, reply: "once" | "always" | "reject") => {
      const row = await settle(id, "permission", (ask) => approval(ask.codex, reply))
      emit(row, { type: "permission.replied", properties: { sessionID: row.info.id, requestID: id, reply } })
    },
    answer: async (id: string, answers: string[][]) => {
      const row = await settle(id, "question", (ask) => ({
        answers: ask.codex.method === "item/tool/requestUserInput" ? Object.fromEntries(ask.codex.params.questions.map((item, index) => [item.id, { answers: answers[index] ?? [] }])) : {},
      }))
      emit(row, { type: "question.replied", properties: { sessionID: row.info.id, requestID: id, answers } })
    },
    dismiss: async (id: string) => {
      const row = await settle(id, "question", () => ({ answers: {} }))
      emit(row, { type: "question.rejected", properties: { sessionID: row.info.id, requestID: id } })
    },
    /** The session told Porter itself, so its turn needs no automatic report. */
    reported: (row: Row, answered: boolean) => {
      state(row.info.id).reported = true
      if (!answered || !row.origin) return
      row.origin = { kind: row.origin.kind }
      store.save(row)
    },
    /** Picks up sessions that were mid-turn or had unsent input when this process last stopped. */
    resume: () =>
      recover(
        store
          .all()
          .filter((row) => (row.thread && row.info.time.turn?.started && !row.info.time.turn.ended) || store.inputs(row.info.id).some((item) => item.state === "pending"))
          .map((row) => row.info.id),
      ),
    stop: async () => {
      connection.stopped = true
      ;(await connection.rpc?.catch(() => undefined))?.close()
    },
  }

  async function interrupt(row: Row) {
    const turn = state(row.info.id).turn
    if (!turn || !row.thread) return
    const rpc = await codex()
    await rpc.call("turn/interrupt", { threadId: row.thread, turnId: turn }).catch(() => undefined)
    for (let waited = 0; waited < 5_000 && state(row.info.id).turn === turn; waited += 20) await Bun.sleep(20)
  }
}

const approval = (event: ServerRequest, reply: "once" | "always" | "reject"): unknown => {
  const yes = reply !== "reject"
  switch (event.method) {
    case "item/commandExecution/requestApproval": {
      const session = event.params.kind !== "humanCommand" && (!event.params.availableDecisions || event.params.availableDecisions.includes("acceptForSession"))
      return { decision: !yes ? "decline" : reply === "always" && session ? "acceptForSession" : "accept" }
    }
    case "item/fileChange/requestApproval":
      return { decision: !yes ? "decline" : reply === "always" ? "acceptForSession" : "accept" }
    case "item/permissions/requestApproval":
      return { permissions: yes ? granted(event.params.permissions) : {}, scope: reply === "always" ? "session" : "turn" }
    case "mcpServer/elicitation/request":
      return { action: yes ? "accept" : "decline", content: yes ? {} : null, _meta: yes && reply === "always" ? { persist: "session" } : null }
    case "item/tool/requestUserInput":
      return { answers: {} }
  }
}
const granted = (value: { network: Json; fileSystem: Json }) => ({ ...(value.network ? { network: value.network } : {}), ...(value.fileSystem ? { fileSystem: value.fileSystem } : {}) })
const refusal = (event: ServerRequest) => approval(event, "reject")
