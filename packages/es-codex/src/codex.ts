import { existsSync } from "node:fs"
import type { Todo } from "@opencode-ai/sdk/v2"
import { TOOLS, type Core, type Ended, type Input, type Runtime } from "./driver"
import { plainCommand, toPart } from "./map"
import type { CodexModel, Json, Notification, ServerRequest, Thread, ThreadItem, Turn, UserInput } from "./protocol"
import { connect, RpcError, type Rpc } from "./rpc"
import type { Row } from "./store"

// Codex sessions: one app server runs them all, and its threads and turns are ours.

const PROVIDER = "codex"

const started = (turn: Turn) => ({ id: turn.id, ...(turn.startedAt ? { started: turn.startedAt * 1000 } : {}) })
const ended = (turn: Turn): Ended => ({ id: turn.id, status: turn.status === "inProgress" ? "failed" : turn.status, ...(turn.error ? { message: turn.error.message } : {}) })

export const codexRuntime = (options: {
  socket: string
  /** Starts the Codex server when none answers on the socket. */
  launch: () => void
  /** Where a session reaches the Porter tools and the session API. */
  origin: () => string
}) => (core: Core): Runtime => {
  const { store, state } = core
  const attached = new Set<string>()
  /** Codex's own helper threads, to the session that owns them: their permission requests need an answer too. */
  const helpers = new Map<string, string>()
  /** Items still changing, as Codex last described them. */
  const items = new Map<string, ThreadItem>()
  const connection: { rpc?: Promise<Rpc>; models?: CodexModel[]; stopped?: boolean } = {}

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
    core.dropped((ask) => store.get(ask.session)?.info.model?.providerID === PROVIDER)
    if (connection.stopped) return
    const working = store.all().filter((row) => row.info.model?.providerID === PROVIDER && state(row.info.id).turn)
    if (!working.length) return
    setTimeout(() => void recover(working), 500)
  }
  // The server may have outlived this connection, turn and all, or died with it.
  const recover = async (rows: Row[]) => {
    for (const row of rows) {
      await core.inOrder(row.info.id, () => attach(row)).catch((error) => core.fail(row, error instanceof Error ? error.message : String(error)))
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
      core.touch(row, {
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
    if (!mine) core.begin(row, started(turn))
    for (const item of turn.items) upsert(row, item, turn.status !== "inProgress" || item.type !== "agentMessage")
    if (turn.status !== "inProgress") core.complete(row, ended(turn))
  }

  // --- what Codex says ----------------------------------------------------------------------------------------------

  const upsert = (row: Row, item: ThreadItem, done: boolean) => {
    if (item.type === "userMessage") {
      const known = item.clientId ? store.message(item.clientId) : store.item(row.info.id, item.id)
      if (item.clientId) core.present(row, item.clientId)
      if (known) return
      return core.typed(row, item.id, item.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n"))
    }
    if (done) items.delete(item.id)
    if (!done) items.set(item.id, item)
    core.put(row, item.id, (place) => toPart(item, place, done), done)
  }

  const outputs = new Map<string, Timer>()
  const output = (row: Row, itemId: string, text: string) => {
    const held = items.get(itemId)
    if (held?.type !== "commandExecution") return
    items.set(itemId, { ...held, aggregatedOutput: ((held.aggregatedOutput ?? "") + text).slice(-20_000) })
    if (outputs.has(itemId)) return
    outputs.set(
      itemId,
      setTimeout(() => {
        outputs.delete(itemId)
        const now = items.get(itemId)
        if (now) upsert(row, now, false)
      }, 200),
    )
  }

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
      const settled = event.params.requestId
      return core.dropped((ask) => ask.key === settled && store.get(ask.session)?.info.model?.providerID === PROVIDER)
    }
    if (!row) return
    switch (event.method) {
      case "turn/started":
        return core.begin(row, started(event.params.turn))
      case "turn/completed":
        return core.complete(row, ended(event.params.turn))
      case "item/started":
        return upsert(row, event.params.item, false)
      case "item/completed":
        return upsert(row, event.params.item, true)
      case "item/agentMessage/delta":
      case "item/reasoning/textDelta":
      case "item/reasoning/summaryTextDelta":
        return core.delta(row, event.params.itemId, event.params.delta)
      case "item/commandExecution/outputDelta":
        return output(row, event.params.itemId, event.params.delta)
      case "thread/tokenUsage/updated": {
        const usage = (value: typeof event.params.tokenUsage.last) => ({
          input: Math.max(0, value.inputTokens - value.cachedInputTokens - value.cacheWriteInputTokens),
          output: Math.max(0, value.outputTokens - value.reasoningOutputTokens),
          reasoning: value.reasoningOutputTokens,
          cache: { read: value.cachedInputTokens, write: value.cacheWriteInputTokens },
        })
        core.tokens(row, { total: event.params.tokenUsage.last.totalTokens, ...usage(event.params.tokenUsage.last) })
        row.info = { ...row.info, tokens: usage(event.params.tokenUsage.total) }
        return store.save(row)
      }
      case "turn/plan/updated": {
        const words = { pending: "pending", inProgress: "in_progress", completed: "completed" }
        row.todos = event.params.plan.map((step): Todo => ({ content: step.step, status: words[step.status], priority: "medium" }))
        store.save(row)
        return core.emit(row, { type: "todo.updated", properties: { sessionID: row.info.id, todos: row.todos } })
      }
      case "thread/name/updated": {
        const title = event.params.threadName ?? event.params.name
        return title ? core.touch(row, { title }) : undefined
      }
      case "error":
        if (event.params.willRetry) core.setStatus(row, { type: "retry", attempt: 1, message: event.params.error.message, next: Date.now() + 5_000 })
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
      core.ask(row, { kind: "permission", key: event.id, request: { permission: kind, patterns, metadata, always, ...tool }, reply: async (reply) => (await codex()).respond(event.id, approval(event, reply)) })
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
        const questions = event.params.questions
        return core.ask(row, {
          kind: "question",
          key: event.id,
          request: { questions: questions.map((item) => ({ question: item.question, header: item.header.slice(0, 30), options: item.options ?? [], custom: true })), ...tool },
          reply: async (answers) => (await codex()).respond(event.id, { answers: answers ? Object.fromEntries(questions.map((item, index) => [item.id, { answers: answers[index] ?? [] }])) : {} }),
        })
      }
    }
  }

  const words = (input: Input): UserInput[] => [
    { type: "text", text: input.text, text_elements: [] },
    ...(input.receipt.context ?? []).map((item): UserInput => ({ type: "text", text: item.text, text_elements: [] })),
    ...(input.receipt.images ?? []).map((image): UserInput => ({ type: "image", url: image.url })),
  ]

  return {
    provider: PROVIDER,
    label: "Codex",
    attach,
    start: async (row, input) => {
      const { rpc, thread } = await attach(row)
      const answer = await rpc.call<{ turn: Turn }>("turn/start", {
        threadId: thread,
        clientUserMessageId: input.id,
        input: words(input),
        ...(row.info.model && row.info.model.id !== "default" ? { model: row.info.model.id } : {}),
        ...(row.info.model?.variant ? { effort: row.info.model.variant } : {}),
      })
      if (!row.turns.includes(answer.turn.id)) core.begin(row, started(answer.turn))
      core.present(row, input.id)
    },
    steer: async (row, input) => {
      const { rpc, thread } = await attach(row)
      return rpc
        .call("turn/steer", { threadId: thread, expectedTurnId: state(row.info.id).turn, clientUserMessageId: input.id, input: words(input) })
        .then(() => true)
        .catch(() => false)
    },
    interrupt: async (row, turn) => {
      if (!row.thread) return
      await (await codex()).call("turn/interrupt", { threadId: row.thread, turnId: turn }).catch(() => undefined)
    },
    models: async () => {
      if (!connection.models) {
        const list = await (await codex()).call<{ data: CodexModel[] }>("model/list", { limit: 100 })
        connection.models = list.data.filter((model) => !model.hidden)
        setTimeout(() => (connection.models = undefined), 600_000).unref()
      }
      return connection.models.map((item) => ({
        id: item.model,
        name: item.displayName,
        image: item.inputModalities.includes("image"),
        efforts: item.supportedReasoningEfforts.map((effort) => effort.reasoningEffort),
        isDefault: !!item.isDefault,
      }))
    },
    forget: (row) => void attached.delete(row.info.id),
    resume: (unfinished) => void recover(unfinished.filter((row) => row.thread)),
    stop: async () => {
      connection.stopped = true
      ;(await connection.rpc?.catch(() => undefined))?.close()
    },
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
