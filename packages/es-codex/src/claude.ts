import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { connect, type Socket } from "node:net"
import path from "node:path"
import type { Part, Todo } from "@opencode-ai/sdk/v2"
import { calledBy, changed, EDITS, toolPart, words } from "./claude-map"
import { TOOLS, type Core, type Input, type Model, type Runtime } from "./driver"
import { splitLines } from "./hold"
import type { Row } from "./store"

// Claude Code sessions: one `claude` per open session, driven over the stream-json protocol its own SDK uses. Each
// runs under a small holder process (hold.ts), so a turn goes on while this service restarts.

const PROVIDER = "claude-code"
/** An unused session's process is closed after this; the next message resumes the conversation. */
const IDLE = 30 * 60_000

/** Starts a holder for `claude` with these arguments, answering on the socket. */
export type Hold = (place: { socket: string; args: string[]; cwd: string; env: Record<string, string> }) => void

type Usage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
type Block = { type: string; id?: string; name?: string; input?: Record<string, unknown>; text?: string; thinking?: string; tool_use_id?: string; content?: unknown; is_error?: boolean }
type Rule = { toolName: string; ruleContent?: string }
type Suggestion = { type: string; rules?: Rule[]; behavior?: string; destination?: string; mode?: string; directories?: string[] }
type Question = { question: string; header?: string; options?: { label: string; description?: string }[]; multiSelect?: boolean }
type ToolRequest = {
  subtype: "can_use_tool"
  tool_name: string
  input: Record<string, unknown>
  tool_use_id?: string
  description?: string
  decision_reason?: string
  blocked_path?: string
  permission_suggestions?: Suggestion[]
}
type Line = { uuid?: string; parent_tool_use_id?: string | null } & (
  | { type: "assistant"; message: { id: string; content: Block[] }; error?: string }
  | { type: "user"; message: { content: string | Block[] }; isReplay?: boolean; origin?: { kind?: string }; tool_use_result?: unknown }
  | { type: "stream_event"; event: { type: string; message?: { id: string; usage?: Usage }; index?: number; content_block?: Block; delta?: { type?: string; text?: string; thinking?: string }; usage?: Usage } }
  | { type: "result"; subtype: string; is_error?: boolean; result?: string; errors?: string[]; terminal_reason?: string; usage?: Usage; origin?: { kind?: string } }
  | {
      type: "system"
      subtype: string
      tasks?: { task_id: string; task_type?: string }[]
      tool_use_id?: string
      status?: string | null
      summary?: string
      attempt?: number
      retry_delay_ms?: number
      error?: string
      compact_metadata?: unknown
    }
  | { type: "control_request"; request_id: string; request: ToolRequest | { subtype: string } }
  | { type: "control_cancel_request"; request_id: string }
  | { type: "control_response"; response: { request_id: string; subtype: string; response?: unknown; error?: string } }
)
type Offered = { value: string; resolvedModel?: string; displayName: string; description?: string; supportsEffort?: boolean; supportedEffortLevels?: string[] }

type Link = {
  socket: Socket
  model?: string
  effort?: string
  /** Sent, and not yet taken into a turn. Without the message itself after this service restarted. */
  sent: Map<string, object | undefined>
  /** Claude no longer has this conversation. */
  missing?: boolean
  /** Helpers still working after the turn that started them: the result is not final until they are done. */
  helpers: number
  tasks: number
  /** Helpers that finished and whose result Claude has not been told yet. */
  news: number
  finishing?: Timer
  stopping?: boolean
  /** Names for the text blocks of the message arriving now. */
  message?: string
  blocks: Map<number, string>
  counts: Map<string, number>
  usage: Usage
  answers: Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>
  idle?: Timer
  ack?: Timer
  read: number
  over?: boolean
}

export const claudeRuntime = (options: {
  state: string
  hold: Hold
  /** Where a session reaches the Porter tools and the session API. */
  origin: () => string
}) => (core: Core): Runtime => {
  const { store, state } = core
  const links = new Map<string, Link>()
  const offers: { models?: Promise<Model[]>; at?: number; stopped?: boolean } = {}
  const at = (id: string) => path.join(options.state, `${id}.sock`)

  // --- the process ------------------------------------------------------------------------------------------------------

  const send = (link: Link, message: unknown) => void link.socket.write(`${JSON.stringify({ in: message })}\n`)
  const control = <T>(link: Link, request: { subtype: string; [key: string]: unknown }) =>
    new Promise<T>((resolve, reject) => {
      const id = crypto.randomUUID()
      const timer = setTimeout(() => settle(() => reject(new Error("Claude Code did not answer"))), 30_000)
      const settle = (done: () => void) => {
        clearTimeout(timer)
        link.answers.delete(id)
        done()
      }
      link.answers.set(id, { resolve: (value) => settle(() => resolve(value as T)), reject: (error) => settle(() => reject(error)) })
      send(link, { type: "control_request", request_id: id, request })
    })

  const open = (file: string) =>
    new Promise<Socket>((resolve, reject) => {
      const socket = connect(file)
      socket.once("connect", () => resolve(socket))
      socket.once("error", reject)
    })
  const join = (socket: Socket, each: (link: Link, line: Line) => void, over: (link: Link, reason: string) => void): Link => {
    const link: Link = { socket, sent: new Map(), helpers: 0, tasks: 0, news: 0, blocks: new Map(), counts: new Map(), usage: {}, answers: new Map(), read: 0 }
    const end = (reason: string) => {
      if (link.over) return
      link.over = true
      clearTimeout(link.idle)
      clearTimeout(link.ack)
      for (const answer of [...link.answers.values()]) answer.reject(new Error(reason))
      over(link, reason)
    }
    const acknowledge = () => {
      clearTimeout(link.ack)
      link.ack = undefined
      if (!link.over) socket.write(`{"ack":${link.read}}\n`)
    }
    socket.on(
      "data",
      splitLines((text) => {
        const message = JSON.parse(text) as { n?: number; line?: Line; exit?: string; error?: string }
        if (message.exit !== undefined) return end(message.error || (message.exit === "0" ? "Claude Code closed the session" : `Claude Code stopped (${message.exit})`))
        if (!message.line) return
        if (message.line.type === "control_response") {
          const answer = link.answers.get(message.line.response.request_id)
          if (message.line.response.subtype === "success") answer?.resolve(message.line.response.response)
          else answer?.reject(new Error(message.line.response.error ?? "Claude Code refused"))
        } else each(link, message.line)
        link.read = Math.max(link.read, message.n ?? 0)
        if (!link.ack) link.ack = setTimeout(acknowledge, 50)
      }),
    )
    socket.on("error", () => undefined)
    socket.on("close", () => end("The session's process went away"))
    return link
  }

  const launch = async (file: string, place: { args: string[]; cwd: string; env?: Record<string, string> }) => {
    mkdirSync(options.state, { recursive: true, mode: 0o700 })
    options.hold({ socket: file, args: [...BASE, ...place.args], cwd: place.cwd, env: place.env ?? {} })
    for (let waited = 0; waited < 10_000; waited += 20) {
      await Bun.sleep(20)
      const socket = existsSync(file) ? await open(file).catch(() => undefined) : undefined
      if (socket) return socket
    }
    throw new Error("Claude Code did not start. Check that `claude` is installed and runs in a terminal.")
  }

  const keep = (row: Row, link: Link) => {
    links.set(row.info.id, link)
    return link
  }
  const lost = (row: Row) => (link: Link, reason: string) => {
    if (links.get(row.info.id) === link) links.delete(row.info.id)
    if (offers.stopped || !store.get(row.info.id)) return
    core.dropped((ask) => ask.session === row.info.id)
    if (!link.missing) return state(row.info.id).turn ? core.fail(row, reason) : undefined
    // Cleared away by Claude Code, which keeps old conversations for a month: go on in a new one.
    row.begun = false
    row.thread = undefined
    void core
      .inOrder(row.info.id, async () => {
        const fresh = await attach(row)
        for (const [uuid, message] of link.sent) {
          fresh.sent.set(uuid, message)
          send(fresh, message)
        }
      })
      .catch((error) => core.fail(row, error instanceof Error ? error.message : String(error)))
  }

  /** The session's open process, started or resumed when there is none. */
  const attach = async (row: Row): Promise<Link> => {
    const held = links.get(row.info.id)
    if (held) return held
    row.thread ??= crypto.randomUUID()
    const file = at(row.info.id)
    const settings = path.join(options.state, `${row.info.id}.json`)
    mkdirSync(options.state, { recursive: true, mode: 0o700 })
    // In a file, because other programs can read a command line.
    writeFileSync(
      settings,
      JSON.stringify({ mcpServers: { [TOOLS]: { type: "http", url: `${options.origin()}/porter/mcp`, headers: { Authorization: `Bearer ${row.token}` }, alwaysLoad: true } } }),
      { mode: 0o600 },
    )
    const model = row.info.model && row.info.model.id !== "default" ? row.info.model.id : undefined
    const effort = row.info.model?.variant
    const socket = await launch(file, {
      cwd: row.info.directory,
      env: { EDITSPACE_AGENT_ID: `opencode:${row.info.id}`, OPENCODE_URL: options.origin() },
      args: [
        "--mcp-config", settings,
        // Only these tools: they write Electric Sheep mail and nothing else.
        "--allowedTools", `mcp__${TOOLS}`,
        ...(model ? ["--model", model] : []),
        ...(effort ? ["--effort", effort] : []),
        ...(row.begun ? ["--resume", row.thread] : ["--session-id", row.thread]),
      ],
    })
    const link = keep(row, join(socket, (link, line) => heard(row, link, line), lost(row)))
    Object.assign(link, { model, effort })
    const ready = await control(link, { subtype: "initialize" }).then(() => undefined, (error: Error) => error)
    if (ready) {
      socket.destroy()
      links.delete(row.info.id)
      if (link.missing) return attach(row)
      throw ready
    }
    core.touch(row, { metadata: { ...row.info.metadata, claude: { session: row.thread } } })
    return link
  }

  const release = (link: Link) =>
    new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, 5_000)
      link.socket.once("close", done)
      link.socket.write('{"end":true}\n')
    })
  const rest = (row: Row, link: Link) => {
    clearTimeout(link.idle)
    link.idle = setTimeout(() => {
      if (state(row.info.id).turn || link.sent.size || link.tasks) return rest(row, link)
      void release(link)
    }, IDLE)
    link.idle.unref()
  }

  // --- what Claude says -------------------------------------------------------------------------------------------------

  const working = (row: Row, link: Link, id?: string) => {
    clearTimeout(link.idle)
    clearTimeout(link.finishing)
    // Claude also starts by itself, when something it left running finishes.
    if (!state(row.info.id).turn) core.begin(row, { id: id ?? crypto.randomUUID() })
  }
  /** Streamed and finished blocks of one message come separately; counting them by kind pairs them up. */
  const next = (link: Link, message: string, kind: string, seen: "arriving" | "done") => {
    const counter = `${seen}:${message}:${kind}`
    const count = link.counts.get(counter) ?? 0
    link.counts.set(counter, count + 1)
    return `${message}:${kind}:${count}`
  }
  const prose = (row: Row, key: string, kind: "text" | "reasoning", text: string, done: boolean) =>
    core.put(
      row,
      key,
      (place): Part | undefined =>
        // The model may keep its reasoning to itself.
        done && !text.trim() ? undefined : { id: place.id, sessionID: place.sessionID, messageID: place.messageID, type: kind, text, time: { start: place.start, ...(done ? { end: Date.now() } : {}) } },
      done,
    )

  const arriving = (row: Row, link: Link, event: Extract<Line, { type: "stream_event" }>["event"]) => {
    if (event.type === "message_start" && event.message) {
      link.message = event.message.id
      link.blocks.clear()
      link.usage = event.message.usage ?? {}
      return
    }
    if (event.type === "message_delta") {
      const used = { ...link.usage, ...event.usage }
      return core.tokens(row, {
        input: used.input_tokens ?? 0,
        output: used.output_tokens ?? 0,
        reasoning: 0,
        cache: { read: used.cache_read_input_tokens ?? 0, write: used.cache_creation_input_tokens ?? 0 },
      })
    }
    if (!link.message || event.index === undefined) return
    if (event.type === "content_block_start" && (event.content_block?.type === "text" || event.content_block?.type === "thinking")) {
      const kind = event.content_block.type
      const key = next(link, link.message, kind, "arriving")
      link.blocks.set(event.index, key)
      return prose(row, key, kind === "text" ? "text" : "reasoning", "", false)
    }
    const key = link.blocks.get(event.index)
    const text = event.delta?.text ?? event.delta?.thinking
    if (event.type === "content_block_delta" && key && text) core.delta(row, key, text)
  }

  const finished = (row: Row, callID: string, block: Block, data: unknown) => {
    const seen = store.item(row.info.id, callID)
    const call = calledBy(seen ? store.part(seen.part) : undefined)
    if (!call) return
    const result = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined
    const output = result?.isAsync ? "" : words(block.content)
    core.put(row, callID, (place) => toolPart(place, callID, call.tool, call.input, { output, error: !!block.is_error, ...(result ? { data: result } : {}) }), true)
    if (call.tool === "TodoWrite" && Array.isArray(call.input.todos)) todos(row, (call.input.todos as { content: string; status: string }[]).map((item) => ({ content: item.content, status: item.status, priority: "medium" })))
    if (call.tool === "TaskCreate" && (result?.task as { id?: string } | undefined)?.id)
      todos(row, [...row.todos, { content: String(call.input.subject ?? ""), status: "pending", priority: "medium", id: (result!.task as { id: string }).id } as Todo])
    if (call.tool === "TaskUpdate" && !block.is_error)
      todos(
        row,
        row.todos.flatMap((item) => {
          if ((item as Todo & { id?: string }).id !== call.input.taskId) return [item]
          if (call.input.status === "deleted") return []
          return [{ ...item, ...(call.input.status ? { status: String(call.input.status) } : {}), ...(call.input.subject ? { content: String(call.input.subject) } : {}) }]
        }),
      )
  }
  const todos = (row: Row, list: Todo[]) => {
    row.todos = list
    store.save(row)
    core.emit(row, { type: "todo.updated", properties: { sessionID: row.info.id, todos: list } })
  }

  const ended = (row: Row, link: Link, line: Extract<Line, { type: "result" }>) => {
    if (row.begun && line.errors?.some((error) => /no conversation found/i.test(error))) return void (link.missing = true)
    const id = state(row.info.id).turn ?? line.uuid ?? crypto.randomUUID()
    const stopped = !!link.stopping || (line.terminal_reason ?? "").startsWith("aborted")
    link.stopping = false
    const failed = !stopped && (line.is_error || line.subtype !== "success")
    // Messages Claude has not read yet start its next turn without being sent again.
    if (line.origin?.kind === NEWS) link.news = 0
    const more = link.sent.size > 0 || ((link.helpers > 0 || link.news > 0) && !failed)
    const used = line.usage ?? {}
    const total = row.info.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
    row.info = {
      ...row.info,
      tokens: {
        input: total.input + (used.input_tokens ?? 0),
        output: total.output + (used.output_tokens ?? 0),
        reasoning: 0,
        cache: { read: total.cache.read + (used.cache_read_input_tokens ?? 0), write: total.cache.write + (used.cache_creation_input_tokens ?? 0) },
      },
    }
    link.counts.clear()
    core.complete(row, {
      id,
      status: stopped ? "interrupted" : failed ? "failed" : "completed",
      more,
      ...(failed ? { message: line.result || line.errors?.join("\n") || REASONS[line.subtype] || "Claude Code stopped without giving a reason" } : {}),
    })
    if (link.sent.size) core.begin(row, { id: crypto.randomUUID() })
    else if (more) finishing(row, link)
    rest(row, link)
  }
  /** Nothing promises the turn that brings a helper's result, so a report does not wait for it forever. */
  const finishing = (row: Row, link: Link) => {
    clearTimeout(link.finishing)
    if (link.helpers || link.over) return
    link.finishing = setTimeout(() => {
      link.news = 0
      core.finish(row)
    }, 15_000)
    link.finishing.unref()
  }

  const heard = (row: Row, link: Link, line: Line) => {
    // A helper's own conversation stays inside the call that started it.
    if (line.parent_tool_use_id) return
    switch (line.type) {
      case "stream_event":
        if (line.event.type === "message_start") working(row, link)
        return arriving(row, link, line.event)
      case "assistant": {
        // An error comes again, with its reason, as the turn's end.
        if (line.error) return
        working(row, link)
        for (const block of line.message.content) {
          if (block.type === "text") prose(row, next(link, line.message.id, "text", "done"), "text", block.text ?? "", true)
          if (block.type === "thinking") prose(row, next(link, line.message.id, "thinking", "done"), "reasoning", block.thinking ?? "", true)
          if (block.type === "tool_use" && block.id && block.name) {
            const { id, name, input } = block as { id: string; name: string; input?: Record<string, unknown> }
            core.put(row, id, (place) => toolPart(place, id, name, input ?? {}), false)
          }
        }
        return
      }
      case "user": {
        if (line.isReplay) {
          if (line.origin?.kind === NEWS) link.news = 0
          const message = store.inputs(row.info.id).findLast((item) => item.state === "promoted" && uuidOf(item.messageID) === line.uuid)
          if (message?.state !== "promoted") return
          link.sent.delete(line.uuid!)
          if (!row.begun) {
            row.begun = true
            store.save(row)
          }
          working(row, link)
          return core.present(row, message.messageID)
        }
        if (typeof line.message.content === "string") return
        for (const block of line.message.content) if (block.type === "tool_result" && block.tool_use_id) finished(row, block.tool_use_id, block, line.tool_use_result)
        return
      }
      case "result":
        return ended(row, link, line)
      case "system": {
        if (line.subtype === "background_tasks_changed") {
          link.tasks = line.tasks?.length ?? 0
          const helpers = line.tasks?.filter((task) => task.task_type === "local_agent").length ?? 0
          if (helpers < link.helpers) link.news++
          link.helpers = helpers
          if (!state(row.info.id).turn) finishing(row, link)
        }
        if (line.subtype === "task_notification" && line.tool_use_id && line.summary) helped(row, line.tool_use_id, line.summary)
        if (line.subtype === "api_retry") core.setStatus(row, { type: "retry", attempt: line.attempt ?? 1, message: line.error === "authentication_failed" ? "Claude did not accept the sign-in" : (line.error ?? "Claude is busy").replaceAll("_", " "), next: Date.now() + (line.retry_delay_ms ?? 5_000) })
        if (line.subtype === "compact_boundary")
          core.put(row, line.uuid ?? crypto.randomUUID(), (place) => ({ id: place.id, sessionID: place.sessionID, messageID: place.messageID, type: "compaction", auto: true }), true)
        return
      }
      case "control_request":
        if (line.request.subtype === "can_use_tool") return requested(row, link, line.request_id, line.request as ToolRequest)
        return send(link, { type: "control_response", response: { subtype: "error", request_id: line.request_id, error: "Not supported in Electric Sheep" } })
      case "control_cancel_request":
        return core.dropped((ask) => ask.key === line.request_id)
    }
  }
  /** A helper that worked in the background brings its result later than its call. */
  const helped = (row: Row, callID: string, summary: string) => {
    const seen = store.item(row.info.id, callID)
    const part = seen ? store.part(seen.part) : undefined
    if (part?.type !== "tool" || part.tool !== "claude_agent" || part.state.status !== "completed") return
    const state = { ...part.state, output: summary }
    core.put(row, callID, () => ({ ...part, state }), true)
  }

  const requested = (row: Row, link: Link, key: string, request: ToolRequest) => {
    const { tool_name: name, input } = request
    const answer = (response: object) => send(link, { type: "control_response", response: { subtype: "success", request_id: key, response } })
    const seen = request.tool_use_id ? store.item(row.info.id, request.tool_use_id) : null
    const tool = seen && request.tool_use_id ? { tool: { messageID: seen.message, callID: request.tool_use_id } } : {}
    if (name === "AskUserQuestion") {
      const questions = (input.questions ?? []) as Question[]
      return core.ask(row, {
        kind: "question",
        key,
        request: {
          questions: questions.map((item) => ({
            question: item.question,
            header: (item.header ?? "").slice(0, 30),
            options: (item.options ?? []).map((option) => ({ label: option.label, description: option.description ?? "" })),
            multiple: !!item.multiSelect,
            custom: true,
          })),
          ...tool,
        },
        reply: (answers) =>
          answer(
            answers
              ? { behavior: "allow", updatedInput: { ...input, answers: Object.fromEntries(questions.map((item, index) => [item.question, (answers[index] ?? []).join(", ")])) } }
              : { behavior: "deny", message: "The person closed the question without answering." },
          ),
      })
    }
    // "Always" lasts for this session, as it does for the others: nothing is written into the project's own settings.
    const rules = (request.permission_suggestions ?? []).filter((item) => item.type === "addRules")
    const wider = rules.length ? rules : (request.permission_suggestions ?? []).filter((item) => item.type === "setMode" || item.type === "addDirectories")
    const always = wider.flatMap((item) =>
      item.type === "setMode" ? ["*"] : item.type === "addDirectories" ? (item.directories ?? []) : (item.rules ?? []).map((rule) => rule.ruleContent ?? rule.toolName),
    )
    const file = EDITS.includes(name) ? changed(row.info.directory, name, input) : undefined
    const reason = request.decision_reason ?? (name === "Bash" && typeof input.description === "string" ? input.description : undefined)
    const command = String(input.command ?? "")
    const asked =
      file ? { permission: "edit", patterns: [file.relativePath], metadata: { filepath: file.relativePath, files: [file], diff: file.patch } }
      : name === "Bash" ? { permission: "bash", patterns: [command], metadata: { command } }
      : name === "WebFetch" ? { permission: "webfetch", patterns: [String(input.url ?? "")], metadata: { url: input.url } }
      : name === "ExitPlanMode" ? { permission: "plan", patterns: ["Carry out the plan"], metadata: { message: String(input.plan ?? request.description ?? "") } }
      : { permission: name, patterns: [request.blocked_path ?? request.description ?? name], metadata: { ...(request.description ? { message: request.description } : {}), input } }
    core.ask(row, {
      kind: "permission",
      key,
      request: { permission: asked.permission, patterns: asked.patterns, metadata: { ...asked.metadata, ...(reason ? { reason } : {}) }, always, ...tool },
      reply: (reply) =>
        answer(
          reply === "reject"
            ? { behavior: "deny", message: "The person said no to this." }
            : { behavior: "allow", updatedInput: input, ...(reply === "always" && wider.length ? { updatedPermissions: wider.map((item) => ({ ...item, destination: "session" })) } : {}) },
        ),
    })
  }

  // --- what we say --------------------------------------------------------------------------------------------------------

  const say = (row: Row, link: Link, input: Input) => {
    const uuid = uuidOf(input.id)
    const images = (input.receipt.images ?? []).flatMap((image) => {
      const found = /^data:([^;,]+);base64,(.*)$/s.exec(image.url)
      return found ? [{ type: "image", source: { type: "base64", media_type: found[1], data: found[2] } }] : []
    })
    const blocks = [{ type: "text", text: input.text }, ...(input.receipt.context ?? []).map((item) => ({ type: "text", text: item.text })), ...images]
    const message = { type: "user", uuid, message: { role: "user", content: blocks.length === 1 ? input.text : blocks } }
    link.sent.set(uuid, message)
    send(link, message)
  }

  const models = async () => {
    const file = path.join(options.state, "models.sock")
    const link = join(await launch(file, { cwd: options.state, args: ["--no-session-persistence", "--strict-mcp-config"] }), () => undefined, () => undefined)
    const { models: list } = await control<{ models: Offered[] }>(link, { subtype: "initialize" }).finally(() => void release(link))
    const usual = list.find((item) => item.value === "default")
    return list
      .filter((item) => item.value !== "default")
      .map((item): Model => {
        // "Opus 5.6 · For complex work": the description opens with the name people know.
        const name = item.description?.split(" · ")[0] ?? ""
        return {
          id: item.value,
          name: name.startsWith(item.displayName) ? name : item.displayName,
          image: true,
          efforts: item.supportsEffort ? (item.supportedEffortLevels ?? []) : [],
          isDefault: !!usual?.resolvedModel && item.resolvedModel === usual.resolvedModel,
        }
      })
  }

  return {
    provider: PROVIDER,
    label: "Claude Code",
    attach,
    start: async (row, input) => {
      const link = await attach(row)
      const model = row.info.model && row.info.model.id !== "default" ? row.info.model.id : undefined
      const effort = row.info.model?.variant
      if (model && model !== link.model) await control(link, { subtype: "set_model", model })
      if (effort && effort !== link.effort) await control(link, { subtype: "apply_flag_settings", settings: { effortLevel: effort } })
      Object.assign(link, { model: model ?? link.model, effort: effort ?? link.effort })
      working(row, link)
      say(row, link, input)
    },
    steer: async (row, input) => {
      say(row, await attach(row), input)
      return true
    },
    interrupt: async (row) => {
      const link = links.get(row.info.id)
      if (!link) return
      link.stopping = true
      await control(link, { subtype: "interrupt" }).catch(() => undefined)
    },
    models: () => {
      if (offers.models && Date.now() - offers.at! < 3_600_000) return offers.models
      const before = offers.models
      const list = models()
      offers.at = Date.now()
      offers.models = before ?? list
      // An hour later the old list still answers while a new one is fetched.
      list.then(
        () => (offers.models = list),
        () => (offers.models = before),
      )
      return offers.models
    },
    release: async (row) => {
      const link = links.get(row.info.id)
      if (link) await release(link)
    },
    forget: (row) => {
      const link = links.get(row.info.id)
      if (link) void release(link)
      rmSync(path.join(options.state, `${row.info.id}.json`), { force: true })
    },
    resume: (unfinished) => {
      const held = existsSync(options.state) ? readdirSync(options.state).filter((file) => /^ses_\w+\.sock$/.test(file)).map((file) => file.slice(0, -5)) : []
      for (const id of new Set([...held, ...unfinished.map((row) => row.info.id)])) {
        const row = store.get(id)
        void core.inOrder(id, async () => {
          const socket = await open(at(id)).catch(() => undefined)
          if (!row || !socket) {
            rmSync(at(id), { force: true })
            if (row && state(id).turn === undefined && unfinished.includes(row)) core.fail(row, "Claude Code stopped while Electric Sheep was restarting. Send a message to go on.")
            return socket?.write('{"end":true}\n')
          }
          const turn = row.info.time.turn
          if (turn?.started && !turn.ended) core.begin(row, { id: crypto.randomUUID(), started: turn.started })
          const link = keep(row, join(socket, (link, line) => heard(row, link, line), lost(row)))
          for (const item of store.inputs(id)) if (item.state === "promoted") link.sent.set(uuidOf(item.messageID), undefined)
          rest(row, link)
        })
      }
    },
    stop: async () => {
      offers.stopped = true
      for (const link of links.values()) {
        link.socket.write(`{"ack":${link.read}}\n`)
        link.socket.end()
      }
    },
  }
}

/** Claude names messages by uuid. Made from our own id, so a service that restarted still knows them. */
const uuidOf = (message: string) => {
  const hex = new Bun.CryptoHasher("sha256").update(message).digest("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

const BASE = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--replay-user-messages", "--permission-prompt-tool", "stdio"]
const REASONS: Record<string, string> = { error_max_turns: "Claude Code reached its limit of steps for one message", error_max_budget_usd: "Claude Code reached its spending limit" }

/** What Claude calls a message that a background task finished. */
const NEWS = "task-notification"

/** Runs holders as processes of their own, from the same program as this service. */
export const holders = (options: { claude: string; self: string[]; env?: NodeJS.ProcessEnv }): Hold => (place) => {
  const child = spawn(options.self[0]!, [...options.self.slice(1), "hold", place.socket, options.claude, ...place.args], {
    cwd: place.cwd,
    env: { ...clean(options.env ?? process.env), ...place.env },
    detached: true,
    stdio: "ignore",
  })
  child.on("error", (error) => console.error(`claude did not start: ${error.message}`))
  child.unref()
}
/** A Claude Code that started this service must not make its sessions think they run inside it. */
const clean = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([name]) => name !== "CLAUDECODE" && !/^CLAUDE_CODE_(SESSION|ENTRYPOINT|SSE|CHILD)/.test(name)))
