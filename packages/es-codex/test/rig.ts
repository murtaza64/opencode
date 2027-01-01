import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { homedir } from "node:os"
import path from "node:path"
import { spawn } from "node:child_process"
import { holders } from "../src/claude"
import { serve } from "../src/serve"
import type { Send } from "../src/mail"

// The real Codex and Claude Code programs against a stand-in model, a stand-in opencode and a stand-in mailbox. Nothing signs in and
// nothing leaves the machine.

export const CODEX = process.env.ES_CODEX_TEST_BIN ?? Bun.which("codex") ?? undefined

export const CLAUDE = process.env.ES_CLAUDE_TEST_BIN ?? Bun.which("claude") ?? undefined

type Item = Record<string, unknown>
export type Ask = { text: string; outputs: string[]; tools: { type: string; name?: string; tools?: { name: string }[] }[]; model?: string; effort?: unknown; /** Claude only: the whole conversation. */ raw?: string }
/** What the stand-in model says next, from the newest message and the tool results since. */
export type Script = (ask: Ask) => Item[] | Promise<Item[]>

export const say = (text: string): Item => ({ type: "message", role: "assistant", id: `m${Math.random()}`, content: [{ type: "output_text", text }] })
export const use = (name: string, input: unknown, namespace?: string): Item => ({
  type: "function_call",
  call_id: `c${Math.random().toString(36).slice(2)}`,
  name,
  ...(namespace ? { namespace } : {}),
  arguments: JSON.stringify(input),
})
export const patch = (input: string): Item => ({ type: "custom_tool_call", call_id: `c${Math.random().toString(36).slice(2)}`, name: "apply_patch", input, status: "completed" })

type ClaudeRequest = { model: string; messages: { role: string; content: string | { type: string; text?: string; content?: unknown }[] }[]; tools?: { name: string }[]; output_config?: unknown }
/** The same script, spoken as Claude: `say` and `use` become its content blocks. */
const claudeSays = async (script: Script, body: ClaudeRequest) => {
  const blocks = (content: ClaudeRequest["messages"][number]["content"]) => (typeof content === "string" ? [{ type: "text", text: content }] : content)
  const told = (block: { type: string; text?: string }) => (block.type === "text" && !block.text!.includes("<system-reminder>") ? [block.text!] : [])
  const all = body.messages.filter((message) => message.role === "user").flatMap((message) => blocks(message.content))
  const last = all.findLastIndex((block) => told(block).length)
  const said = {
    text: last < 0 ? "" : told(all[last]!)[0]!,
    outputs: all.slice(last + 1).flatMap((block) => (block.type === "tool_result" ? [JSON.stringify(block.content)] : [])),
    tools: (body.tools ?? []).map((tool) => ({ type: "function", name: tool.name })),
    model: body.model,
    effort: body.output_config,
    raw: JSON.stringify(body.messages),
  }
  if (said.text.includes("signed out")) return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }, { status: 401 })
  const items = await script(said)
  const event = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`
  const text = [
    event("message_start", { message: { id: `msg_${Math.random().toString(36).slice(2)}`, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 60, cache_read_input_tokens: 40, cache_creation_input_tokens: 0, output_tokens: 1 } } }),
    ...items.flatMap((item, index) => {
      const words = item.type === "message" ? (item.content as { text: string }[])[0]!.text : undefined
      const name = item.namespace ? `${item.namespace}__${item.name}` : item.name
      return [
        event("content_block_start", { index, content_block: words !== undefined ? { type: "text", text: "" } : { type: "tool_use", id: `toolu_${Math.random().toString(36).slice(2)}`, name, input: {} } }),
        event("content_block_delta", { index, delta: words !== undefined ? { type: "text_delta", text: words } : { type: "input_json_delta", partial_json: item.arguments } }),
        event("content_block_stop", { index }),
      ]
    }),
    event("message_delta", { delta: { stop_reason: items.some((item) => item.type !== "message") ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 20 } }),
    event("message_stop", {}),
  ].join("")
  return new Response(text, { headers: { "content-type": "text/event-stream" } })
}

type Event = { directory: string; payload: { type: string; properties: Record<string, any> } }

export const rig = async (script: Script, settings: { config?: string; env?: (place: { home: string; root: string }) => Record<string, string>; send?: (place: { home: string; root: string }) => (origin: () => string) => Send } = {}) => {
  // Codex refuses to keep helper programs under the system temporary directory.
  const base = path.join(homedir(), ".cache/es-codex-test")
  mkdirSync(base, { recursive: true })
  const root = mkdtempSync(`${base}/`)
  const home = path.join(root, "home")
  const work = path.join(root, "work")
  for (const directory of [home, work]) mkdirSync(directory)
  const sse = (type: string, value: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...value })}\n\n`

  const model = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname === "/v1/messages") return claudeSays(script, (await request.json()) as ClaudeRequest)
      if (!request.url.endsWith("/responses")) return new Response("{}", { status: 404 })
      const body = (await request.json()) as { input: { type: string; role?: string; content?: { text?: string }[]; output?: unknown }[]; tools: Ask["tools"] }
      const last = body.input.findLastIndex((item) => item.type === "message" && item.role === "user")
      const items = await script({
        text: (body.input[last]?.content ?? []).map((part) => part.text ?? "").join("\n"),
        outputs: body.input.slice(last + 1).flatMap((item) => (item.type.endsWith("_output") ? [JSON.stringify(item.output)] : [])),
        tools: body.tools ?? [],
      })
      const id = `r${Math.random()}`
      const text = [
        sse("response.created", { response: { id } }),
        ...items.flatMap((item, index) => [
          ...(item.type === "message" ? [sse("response.output_item.added", { output_index: index, item: { ...item, content: [] } }), sse("response.output_text.delta", { output_index: index, item_id: item.id, content_index: 0, delta: (item.content as { text: string }[])[0]!.text })] : []),
          sse("response.output_item.done", { output_index: index, item }),
        ]),
        sse("response.completed", { response: { id, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 40 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 5 }, total_tokens: 120 } } }),
      ].join("")
      return new Response(text, { headers: { "content-type": "text/event-stream" } })
    },
  })
  writeFileSync(
    path.join(home, "config.toml"),
    `model = "stand-in"\nmodel_provider = "stand-in"\n${settings.config ?? 'approval_policy = "on-request"\nsandbox_mode = "danger-full-access"'}\n[model_providers.stand-in]\nname = "stand-in"\nbase_url = "http://127.0.0.1:${model.port}/v1"\nwire_api = "responses"\n[projects."${work}"]\ntrust_level = "trusted"\n`,
  )

  // opencode, as far as a client of this server can tell.
  const core = { sessions: [] as Record<string, unknown>[], requests: [] as string[], messages: {} as Record<string, unknown[]>, push: (_: unknown) => {} }
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      core.requests.push(`${request.method} ${url.pathname}`)
      if (url.pathname === "/global/event" || url.pathname === "/event")
        return new Response(
          new ReadableStream({
            start: (controller) => {
              const send = (value: unknown) => controller.enqueue(new TextEncoder().encode(typeof value === "string" ? value : `event: message\ndata: ${JSON.stringify(value)}\n\n`))
              core.push = send
              send({ payload: { id: "evt_1", type: "server.connected", properties: {} } })
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        )
      if (url.pathname === "/project/current") return Response.json({ id: "project-1", worktree: work, time: {}, sandboxes: [] })
      if (url.pathname === "/session/status") return Response.json({ ses_core: { type: "busy" } })
      if (url.pathname === "/global/runtime") return Response.json({ instances: [{ directory: work, ready: false }] })
      if (url.pathname === "/config/providers") return Response.json({ providers: [{ id: "openrouter", models: {} }], default: { openrouter: "x" } })
      if (["/permission", "/question"].includes(url.pathname)) return Response.json([])
      if (["/session", "/experimental/session", "/umbrella/session"].includes(url.pathname) && request.method === "GET") return Response.json(core.sessions)
      if (url.pathname === "/session" && request.method === "POST") return Response.json({ id: "ses_made", body: await request.json() })
      const session = /^\/session\/(\w+)(\/message)?$/.exec(url.pathname)
      const found = core.sessions.find((item) => item.id === session?.[1])
      if (session?.[2]) return Response.json(core.messages[session[1]!] ?? [])
      if (found) return Response.json(found)
      return Response.json({ echo: url.pathname, body: await request.text() }, { status: session ? 404 : 200 })
    },
  })

  const sent: { args: string[]; text: string; session: string }[] = []
  const socket = path.join(root, "s")
  const children: ReturnType<typeof spawn>[] = []
  const start = () =>
    serve({
      port: 0,
      upstream: `http://127.0.0.1:${upstream.port}`,
      database: path.join(root, "state/sessions.db"),
      claude: {
        state: path.join(root, "c"),
        hold: holders({
          claude: CLAUDE ?? "claude",
          self: [process.execPath, path.join(import.meta.dir, "../src/main.ts")],
          env: {
            PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, "claude"), NO_PROXY: "127.0.0.1", ANTHROPIC_BASE_URL: `http://127.0.0.1:${model.port}`, ANTHROPIC_API_KEY: "stand-in",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_RETRIES: "0", ...settings.env?.({ home, root }),
          },
        }),
      },
      codex: { socket, launch: () => {
        rmSync(socket, { force: true })
        children.push(spawn(CODEX!, ["app-server", "--listen", `unix://${socket}`], { env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home, NO_PROXY: "127.0.0.1", ...settings.env?.({ home, root }) }, stdio: process.env.RIG_DEBUG ? "inherit" : "ignore", detached: true }))
      } },
      send: settings.send?.({ home, root }) ?? (() => async (row, args, text) => {
        if (args.includes("gone#1")) throw new Error("no message gone#1")
        sent.push({ args, text, session: row.info.id })
      }),
      desk: "opencode",
      log: () => {},
    })
  const now = { running: start() }
  const events: Event[] = []
  const listen = async () => {
    const response = await fetch(`${now.running.origin}/global/event`)
    const ready = Promise.withResolvers<void>()
    void (async () => {
      let text = ""
      for await (const chunk of response.body!.pipeThrough(new TextDecoderStream() as any) as any) {
        text += chunk
        const parts = text.split("\n\n")
        text = parts.pop()!
        for (const part of parts) events.push(JSON.parse(part.slice(part.indexOf("data: ") + 6)) as Event)
        ready.resolve()
      }
    })().catch(() => {})
    await ready.promise
  }
  await listen()

  const until = async <T>(check: () => T | undefined | false | Promise<T | undefined | false>, what = "it", ms = 15_000): Promise<T> => {
    for (let waited = 0; waited < ms; waited += 25) {
      const value = await check()
      if (value) return value
      await Bun.sleep(25)
    }
    throw new Error(`Timed out waiting for ${what}`)
  }
  const api = async <T = any>(method: string, route: string, body?: unknown) => {
    const response = await fetch(`${now.running.origin}${route}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }) })
    const text = await response.text()
    return { status: response.status, headers: response.headers, body: (text ? JSON.parse(text) : undefined) as T }
  }
  const at = `directory=${encodeURIComponent(work)}`
  const create = async (body: object = {}) => (await api("POST", `/session?${at}`, { model: { providerID: "codex", id: "default" }, ...body })).body
  const idle = (id: string, turns = 1) =>
    until(() => events.filter((event) => event.payload.type === "session.idle" && event.payload.properties.sessionID === id).length >= turns, `turn ${turns} of ${id} to end`)
  return {
    root, work, home, core, sent, events, api, until, at, create, idle, socket,
    url: () => now.running.origin,
    driver: () => now.running.driver,
    prompt: (id: string, text: string, more: object = {}) => api("POST", `/session/${id}/prompt_async?${at}`, { parts: [{ type: "text", text }], ...more }),
    messages: async (id: string) => (await api<{ info: any; parts: any[] }[]>("GET", `/session/${id}/message?${at}`)).body,
    restart: async (meanwhile?: () => void) => {
      await now.running.stop()
      meanwhile?.()
      if (meanwhile) await Bun.sleep(200)
      now.running = start()
      await listen()
    },
    killCodex: () => children.splice(0).forEach((child) => child.pid && process.kill(-child.pid, "SIGKILL")),
    stop: async () => {
      await now.running.stop()
      for (const child of children) if (child.pid) try { process.kill(-child.pid, "SIGKILL") } catch {}
      await Promise.all([model.stop(true), upstream.stop(true)])
      for (const file of existsSync(path.join(root, "c")) ? readdirSync(path.join(root, "c")).filter((name) => name.endsWith(".sock")) : []) connect(path.join(root, "c", file)).on("error", () => {}).end('{"end":true}\n')
      await Bun.sleep(300)
      rmSync(root, { recursive: true, force: true })
    },
  }
}
