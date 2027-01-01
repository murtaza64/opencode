import type { GlobalSession, Project, Provider, Session, SessionV1InputPayload, SessionV1InputUpdatePayload } from "@opencode-ai/sdk/v2"
import { PROVIDER, Refused, type Driver } from "./driver"
import { eventID, sessionID } from "./id"
import type { CodexModel } from "./protocol"
import type { Row } from "./store"

// The opencode session API with Codex sessions in it. A request about a Codex session is answered here, a list is
// answered by both, and everything else goes to opencode untouched, so a client needs only a different address.

type Model = { providerID: string; modelID?: string; id?: string; variant?: string }
type PromptBody = { messageID?: string; model?: Model; parts?: { type: string; text?: string; url?: string; mime?: string; filename?: string; synthetic?: boolean; metadata?: { source?: string; key?: string } }[]; agent?: string }
type CreateBody = { id?: string; title?: string; parentID?: string; agent?: string; model?: Model; metadata?: Session["metadata"]; permission?: Session["permission"] }
type Listener = (directory: string, payload: unknown) => void

const HOP = ["connection", "keep-alive", "transfer-encoding", "upgrade", "te", "trailer", "host"]
const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/
const json = (value: unknown, headers?: HeadersInit) => Response.json(value, { headers })
const problem = (status: number, message: string) =>
  Response.json({ name: status === 404 ? "NotFoundError" : status === 409 ? "ConflictError" : "BadRequest", _tag: status === 409 ? "ConflictError" : undefined, data: { message }, message }, { status })

export const createFront = (options: { upstream: string; driver: Driver; tools: (request: Request) => Promise<Response> }) => {
  const driver = options.driver
  const store = driver.store
  const listeners = new Set<Listener>()

  const forward = (request: Request, body?: BodyInit | null) => {
    const url = new URL(request.url)
    const headers = new Headers(request.headers)
    for (const name of HOP) headers.delete(name)
    return fetch(`${options.upstream}${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: body === undefined ? request.body : body,
      redirect: "manual",
      signal: request.signal,
      // Bodies pass through as they come: no buffering, no re-encoding.
      decompress: false,
    }).catch((error) => {
      if (request.signal.aborted) return new Response(null, { status: 499 })
      return problem(502, `opencode is not reachable: ${error instanceof Error ? error.message : String(error)}`)
    })
  }
  /** opencode's own answer, to add to. Undefined when it failed, in which case its answer goes back as it is. */
  const both = async <T>(request: Request, add: (value: T, response: Response) => T | Promise<T>) => {
    const headers = new Headers(request.headers)
    headers.delete("accept-encoding")
    const response = await forward(new Request(request.url, { headers, signal: request.signal }))
    if (!response.ok || !response.headers.get("content-type")?.includes("json")) return response
    const value = await add((await response.json()) as T, response)
    const kept = new Headers(response.headers)
    for (const name of ["content-length", "content-encoding", "etag", ...HOP]) kept.delete(name)
    return Response.json(value, { headers: kept })
  }

  const project = async (directory: string): Promise<{ id: string; summary: Row["project"] }> => {
    const found = await fetch(`${options.upstream}/project/current?directory=${encodeURIComponent(directory)}`, { signal: AbortSignal.timeout(5_000) })
      .then((response) => (response.ok ? (response.json() as Promise<Project>) : undefined))
      .catch(() => undefined)
    if (!found?.id) return { id: "global", summary: null }
    return { id: found.id, summary: { id: found.id, worktree: found.worktree, ...(found.name ? { name: found.name } : {}) } }
  }
  const model = (value: Model | undefined) => ({ providerID: PROVIDER, id: value?.id ?? value?.modelID ?? "default", ...(value?.variant ? { variant: value.variant } : {}) })
  const create = async (directory: string, body: CreateBody) => {
    const existing = body.id ? store.get(body.id) : undefined
    if (existing) return existing
    const id = body.id ?? sessionID()
    const where = await project(directory)
    const now = Date.now()
    return driver.create(
      {
        id,
        slug: id.slice(-8).toLowerCase(),
        projectID: where.id,
        directory,
        title: body.title ?? "New Codex session",
        version: "codex",
        agent: body.agent ?? "codex",
        model: model(body.model),
        ...(body.parentID ? { parentID: body.parentID } : {}),
        ...(body.permission ? { permission: body.permission } : {}),
        metadata: { ...body.metadata, runtime: PROVIDER },
        time: { created: now, updated: now },
      },
      where.summary,
    )
  }
  /** An opencode session nobody has written in yet becomes a Codex one when its first message picks Codex. */
  const adopt = async (id: string) => {
    const session = (await fetch(`${options.upstream}/session/${id}`).then((response) => (response.ok ? response.json() : undefined))) as Session | undefined
    if (!session) throw new Refused("Session not found", 404)
    const messages = (await fetch(`${options.upstream}/session/${id}/message?directory=${encodeURIComponent(session.directory)}&limit=1`).then((response) => response.json())) as unknown[]
    if (messages.length) throw new Refused("This session already runs on opencode. Start a new session to use Codex.")
    return create(session.directory, session)
  }

  const shown = (row: Row): GlobalSession => ({ ...row.info, project: row.project })
  const matching = (query: URLSearchParams) => {
    const directory = query.get("directory")
    const search = query.get("search")?.toLowerCase()
    const start = Number(query.get("start") ?? 0)
    const roots = query.get("roots") === "true"
    return store
      .all()
      .filter(
        (row) =>
          (!directory || row.info.directory === directory) && (!roots || !row.info.parentID) && (!search || row.info.title.toLowerCase().includes(search)) && row.info.time.updated >= start,
      )
  }
  const newest = <T extends { time: { updated: number } }>(list: T[]) => list.toSorted((a, b) => b.time.updated - a.time.updated)
  /** opencode still holds the empty record of an adopted session; only one of the two may show. */
  const others = <T extends { id: string }>(list: T[]) => list.filter((session) => !store.get(session.id))

  const provider = (models: CodexModel[]): Provider => ({
    id: PROVIDER,
    name: "Codex",
    source: "custom",
    env: [],
    options: {},
    models: Object.fromEntries(
      models.map((item) => {
        const image = item.inputModalities.includes("image")
        return [
          item.model,
          {
            id: item.model,
            providerID: PROVIDER,
            api: { id: item.model, url: "", npm: "" },
            name: item.displayName,
            capabilities: {
              temperature: false,
              reasoning: true,
              attachment: image,
              toolcall: true,
              input: { text: true, audio: false, image, video: false, pdf: false },
              output: { text: true, audio: false, image: false, video: false, pdf: false },
              interleaved: false,
            },
            cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
            limit: { context: 0, output: 0 },
            status: "active",
            options: {},
            headers: {},
            release_date: "",
            variants: Object.fromEntries(item.supportedReasoningEfforts.map((effort) => [effort.reasoningEffort, { reasoningEffort: effort.reasoningEffort }])),
          },
        ]
      }),
    ),
  })

  // Codex events join opencode's stream between two of its own events. `wrap` is false for the one-directory stream.
  const events = async (request: Request, directory?: string) => {
    const headers = new Headers(request.headers)
    headers.delete("accept-encoding")
    const abort = new AbortController()
    request.signal.addEventListener("abort", () => abort.abort(), { once: true })
    const upstream = await forward(new Request(request.url, { headers, signal: abort.signal }))
    if (!upstream.ok || !upstream.body) return upstream
    const reader = upstream.body.getReader()
    const encoder = new TextEncoder()
    const waiting: string[] = []
    // True while an opencode event has only partly gone out.
    const open = { value: false, tail: "" }
    const decoder = new TextDecoder()
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        const listener: Listener = (where, payload) => {
          if (directory !== undefined && where !== directory) return
          const text = `data: ${JSON.stringify(directory === undefined ? { directory: where, payload } : payload)}\n\n`
          if (open.value) return void waiting.push(text)
          controller.enqueue(encoder.encode(text))
        }
        listeners.add(listener)
        const end = () => {
          listeners.delete(listener)
          abort.abort()
        }
        abort.signal.addEventListener("abort", () => listeners.delete(listener), { once: true })
        void (async () => {
          for (;;) {
            const chunk = await reader.read()
            if (chunk.done) break
            controller.enqueue(chunk.value)
            open.tail = (open.tail + decoder.decode(chunk.value, { stream: true })).slice(-4)
            open.value = !/\r?\n\r?\n$/.test(open.tail)
            if (!open.value) for (const text of waiting.splice(0)) controller.enqueue(encoder.encode(text))
          }
          controller.close()
        })()
          .catch((error) => {
            if (!abort.signal.aborted) controller.error(error)
          })
          .finally(end)
      },
      cancel: () => abort.abort(),
    })
    const kept = new Headers(upstream.headers)
    for (const name of ["content-length", "content-encoding", ...HOP]) kept.delete(name)
    return new Response(body, { status: upstream.status, headers: kept })
  }

  const lists: Record<string, (request: Request, url: URL) => Promise<Response>> = {
    "/session": (request, url) =>
      both<Session[]>(request, (list) => newest([...others(list), ...matching(url.searchParams).map((row) => row.info)]).slice(0, Number(url.searchParams.get("limit") ?? 100) || undefined)),
    "/experimental/session": (request, url) =>
      both<GlobalSession[]>(request, (list, response) => {
        // Pages are cut by update time, so this page takes the Codex sessions from its own stretch of time.
        const from = Number(response.headers.get("x-next-cursor") ?? 0)
        const before = Number(url.searchParams.get("cursor") ?? Infinity)
        const archived = url.searchParams.get("archived") === "true"
        const own = matching(url.searchParams).filter((row) => row.info.time.updated >= from && row.info.time.updated < before && (archived || !row.info.time.archived))
        return newest([...others(list), ...own.map(shown)])
      }),
    "/umbrella/session": (request, url) => {
      const root = url.searchParams.get("directory") ?? ""
      return both<Session[]>(request, (list) =>
        newest([...others(list), ...store.all().filter((row) => row.info.directory === root || row.info.directory.startsWith(`${root.replace(/\/$/, "")}/`)).map((row) => row.info)]),
      )
    },
    "/session/status": (request, url) =>
      both<Record<string, unknown>>(request, (value) => ({
        ...value,
        ...Object.fromEntries(
          matching(new URLSearchParams(url.searchParams.has("directory") ? { directory: url.searchParams.get("directory")! } : {})).flatMap((row) => {
            const status = driver.status(row.info.id)
            return status.type === "idle" ? [] : [[row.info.id, status]]
          }),
        ),
      })),
    "/permission": (request, url) => asked(request, url, "permission"),
    "/question": (request, url) => asked(request, url, "question"),
    "/global/runtime": (request) =>
      both<{ instances: { directory: string; ready: boolean; status?: object; permissions?: unknown[]; questions?: unknown[] }[] }>(request, (value) => {
        const busy = store.all().filter((row) => driver.status(row.info.id).type !== "idle" || driver.asks().some((ask) => ask.session === row.info.id))
        const places = [...new Set(busy.map((row) => row.info.directory))]
        const at = (directory: string) => {
          const rows = busy.filter((row) => row.info.directory === directory)
          const asks = driver.asks().filter((ask) => rows.some((row) => row.info.id === ask.session))
          return {
            status: Object.fromEntries(rows.map((row) => [row.info.id, driver.status(row.info.id)])),
            permissions: asks.filter((ask) => ask.kind === "permission").map((ask) => ask.request),
            questions: asks.filter((ask) => ask.kind === "question").map((ask) => ask.request),
          }
        }
        return {
          ...value,
          instances: [
            ...value.instances.map((instance) => {
              if (!places.includes(instance.directory)) return instance
              const own = at(instance.directory)
              if (!instance.ready) return { directory: instance.directory, ready: true, ...own }
              return {
                ...instance,
                status: { ...instance.status, ...own.status },
                permissions: [...(instance.permissions ?? []), ...own.permissions],
                questions: [...(instance.questions ?? []), ...own.questions],
              }
            }),
            ...places.filter((directory) => !value.instances.some((instance) => instance.directory === directory)).map((directory) => ({ directory, ready: true, ...at(directory) })),
          ],
        }
      }),
    "/config/providers": (request) =>
      both<{ providers: Provider[]; default: Record<string, string> }>(request, async (value) => {
        // A Mac without Codex, or one still starting it, simply does not offer it.
        const models = await Promise.race([driver.models().catch(() => []), Bun.sleep(3_000).then(() => [])])
        if (!models.length) return value
        return {
          ...value,
          providers: [...value.providers, provider(models)],
          default: { ...value.default, [PROVIDER]: (models.find((item) => item.isDefault) ?? models[0]!).model },
        }
      }),
  }
  const asked = (request: Request, url: URL, kind: "permission" | "question") =>
    both<unknown[]>(request, (list) => {
      const directory = url.searchParams.get("directory")
      return [...list, ...driver.asks().flatMap((ask) => (ask.kind === kind && (!directory || store.get(ask.session)?.info.directory === directory) ? [ask.request] : []))]
    })

  const send = (row: Row, body: PromptBody) => {
    if (body.model && body.model.providerID !== PROVIDER) throw new Refused("This session runs on Codex. Start a new session to use another model.")
    if (body.model) select(row, body.model)
    const parts = body.parts ?? []
    const text = parts.filter((part) => part.type === "text" && !part.synthetic).map((part) => part.text ?? "").join("\n\n")
    const message = body.messageID ?? undefined
    return driver.admit(
      row,
      {
        requestID: message ?? `prompt-${eventID()}`,
        delivery: "steer",
        text,
        images: parts.flatMap((part) => (part.type === "file" && part.url && IMAGE.test(part.mime ?? "") ? [{ type: "file" as const, mime: part.mime as "image/png", url: part.url, ...(part.filename ? { filename: part.filename } : {}) }] : [])),
        context: parts.flatMap((part) => (part.type === "text" && part.synthetic && part.text ? [{ text: part.text, source: part.metadata?.source ?? "context", key: part.metadata?.key ?? eventID() }] : [])),
      },
      message,
    )
  }
  const select = (row: Row, value: Model) => {
    const next = model(value)
    if (next.id === row.info.model?.id && next.variant === row.info.model?.variant) return
    driver.touch(row, { model: next, preferredModel: next })
  }

  const own = async (request: Request, url: URL, row: Row, rest: string[]): Promise<Response> => {
    const id = row.info.id
    const body = async <T>() => (await request.json().catch(() => ({}))) as T
    const at = `${request.method} ${[rest[0], rest[1] && ":id", rest[2], rest[3] && ":id", rest[4]].filter(Boolean).join("/")}`
    switch (at) {
      case "GET ":
        return json(row.info)
      case "PATCH ": {
        const change = await body<{ title?: string; time?: { archived?: number | null }; model?: Model; metadata?: Session["metadata"]; permission?: Session["permission"] }>()
        if (change.model && change.model.providerID !== PROVIDER) throw new Refused("This session runs on Codex. Start a new session to use another model.")
        if (change.model) select(row, change.model)
        const time = { ...row.info.time }
        if (change.time?.archived === null) delete time.archived
        if (typeof change.time?.archived === "number") time.archived = change.time.archived
        row.info = { ...row.info, time }
        driver.touch(row, {
          ...(change.title ? { title: change.title } : {}),
          ...(change.metadata ? { metadata: { ...change.metadata, runtime: PROVIDER, codex: row.info.metadata?.codex } } : {}),
          ...(change.permission ? { permission: change.permission } : {}),
        })
        return json(row.info)
      }
      case "DELETE ":
        await driver.remove(row)
        return json(true)
      case "GET message": {
        const limit = Number(url.searchParams.get("limit") ?? 0) || undefined
        const page = driver.page(id, limit, url.searchParams.get("before") ?? undefined)
        return json(page.items, page.cursor ? { "X-Next-Cursor": page.cursor, "Access-Control-Expose-Headers": "Link, X-Next-Cursor" } : {})
      }
      case "GET message/:id": {
        const info = store.message(rest[1]!)
        return info?.sessionID === id ? json({ info, parts: store.parts(info.id) }) : problem(404, "Message not found")
      }
      case "GET message/:id/part/:id": {
        const part = store.part(rest[3]!)
        return part?.messageID === rest[1] ? json(part) : problem(404, "Part not found")
      }
      case "POST message": {
        // The blocking form: answers with the finished reply.
        const receipt = send(row, await body<PromptBody>())
        for (;;) {
          await Bun.sleep(100)
          const now = driver.receipt(row, receipt.requestID)
          if (now.state !== "pending" && driver.status(id).type === "idle") break
        }
        return json(driver.page(id, 10).items.findLast((entry) => entry.info.role === "assistant"))
      }
      case "POST prompt_async":
        send(row, await body<PromptBody>())
        return new Response(null, { status: 204 })
      case "POST abort":
        await driver.interrupt(row)
        return json(true)
      case "GET todo":
        return json(row.todos)
      case "GET children":
        return json(store.all().filter((item) => item.info.parentID === id).map((item) => item.info))
      case "GET diff":
        return json([])
      case "POST input":
        return json(driver.admit(row, await body<SessionV1InputPayload>()))
      case "GET input": {
        const state = url.searchParams.get("state") ?? "pending"
        const after = Number(url.searchParams.get("after") ?? 0)
        const limit = Number(url.searchParams.get("limit") ?? 100)
        const items = store.inputs(id).filter((item) => (state === "all" || item.state === state) && item.admittedSeq > after)
        return json({ items: items.slice(0, limit), next: items.length > limit ? items[limit - 1]!.admittedSeq : null })
      }
      case "GET input/:id":
        return json(driver.receipt(row, rest[1]!))
      case "PATCH input/:id":
        return json(driver.change(row, rest[1]!, await body<SessionV1InputUpdatePayload>()))
      case "DELETE input/:id":
        return json(driver.cancel(row, rest[1]!))
      case "POST input/:id/deliver":
        return json(await driver.deliver(row, rest[1]!))
      case "POST input/:id/handle":
        return json(driver.handle(row, rest[1]!, await body<{ disposition: "acknowledged" | "replied"; replyID?: string }>()))
      default:
        return problem(400, `Codex sessions do not support ${rest[0] ?? "this"} in Electric Sheep yet`)
    }
  }

  const fetchHandler = async (request: Request): Promise<Response> => {
    // A web page must not reach this through a name it points at this machine.
    if (!LOOPBACK.test(request.headers.get("host") ?? "")) return problem(403, "Loopback only")
    const url = new URL(request.url)
    if (url.pathname === "/porter/mcp") return options.tools(request)
    if (request.method === "GET" && url.pathname === "/global/event") return events(request)
    if (request.method === "GET" && url.pathname === "/event") return events(request, url.searchParams.get("directory") ?? decodeURIComponent(request.headers.get("x-opencode-directory") ?? ""))
    const list = request.method === "GET" ? lists[url.pathname] : undefined
    if (list) return list(request, url)
    const answer = /^\/(permission|question)\/([\w-]+)\/(reply|reject)$/.exec(url.pathname)
    if (answer && request.method === "POST" && driver.asks().some((ask) => ask.request.id === answer[2])) {
      const body = (await request.json().catch(() => ({}))) as { reply?: "once" | "always" | "reject"; answers?: string[][] }
      if (answer[1] === "permission") await driver.allow(answer[2]!, body.reply ?? "reject")
      if (answer[1] === "question" && answer[3] === "reply") await driver.answer(answer[2]!, body.answers ?? [])
      if (answer[1] === "question" && answer[3] === "reject") await driver.dismiss(answer[2]!)
      return json(true)
    }
    if (url.pathname === "/session" && request.method === "POST") {
      const text = await request.text()
      const body = (text ? JSON.parse(text) : {}) as CreateBody
      if (body.model?.providerID !== PROVIDER) return forward(request, text)
      const directory = url.searchParams.get("directory") ?? decodeURIComponent(request.headers.get("x-opencode-directory") ?? "")
      if (!directory) return problem(400, "Say which directory the session works in")
      return json((await create(directory, body)).info)
    }
    const session = /^\/session\/(ses_[\w-]+)(?:\/(.*))?$/.exec(url.pathname)
    if (!session) return forward(request)
    const row = store.get(session[1]!)
    const rest = (session[2] ?? "").split("/").filter(Boolean).map(decodeURIComponent)
    if (row) return own(request, url, row, rest)
    if (request.method !== "POST" || !["prompt_async", "message"].includes(rest[0] ?? "")) return forward(request)
    const text = await request.text()
    if (!text.includes(`"${PROVIDER}"`) || (JSON.parse(text) as PromptBody).model?.providerID !== PROVIDER) return forward(request, text)
    return own(new Request(request.url, { method: "POST", headers: request.headers, body: text }), url, await adopt(session[1]!), rest)
  }

  return {
    emit: (directory: string, payload: unknown) => {
      for (const listener of listeners) listener(directory, payload)
    },
    fetch: (request: Request) =>
      fetchHandler(request).catch((error) => {
        if (error instanceof Refused) return problem(error.status, error.message)
        console.error(error)
        return problem(500, error instanceof Error ? error.message : String(error))
      }),
  }
}
const IMAGE = /^image\/(png|jpeg|webp|gif)$/
