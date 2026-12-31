import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const source = { type: "editspace-mail", id: "mail-1", sender: "lane:sync", recipient: "lane:review" }

const setup = Effect.fn(function* () {
  const handler = yield* ServerFetch.make({
    app: { version: "test" },
    database: { path: ":memory:" },
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  const request = (path: string, method = "GET", body?: unknown) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${path}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      const text = await response.text()
      return { status: response.status, body: text === "" ? undefined : (JSON.parse(text) as any) }
    })
  const create = request("/api/session", "POST", {}).pipe(Effect.map((response) => response.body.data.id as string))
  const mail = (sessionID: string, body: Record<string, unknown>) =>
    request(`/api/session/${sessionID}/prompt`, "POST", { resume: false, ...body })
  return { request, create, mail }
})

it.live("mail sent as a prompt waits in the inbox, is listed as pending, and retries are idempotent", () =>
  Effect.gen(function* () {
    const { request, create, mail } = yield* setup()
    const session = yield* create
    yield* mail(session, { text: "from a human" })
    const sent = yield* mail(session, { text: "please review", metadata: { editspace_mail: source } })
    expect(sent.status).toBe(200)
    const id = sent.body.data.id as string

    const retried = yield* mail(session, { id, text: "please review", metadata: { editspace_mail: source } })
    expect(retried.body.data.id).toBe(id)

    const listed = yield* request(`/api/session/${session}/mail`)
    expect(listed.status).toBe(200)
    expect(listed.body.data).toEqual([{ messageID: id, source, state: "pending" }])

    // Still in the inbox, so there is nothing to handle yet.
    expect(
      (yield* request(`/api/session/${session}/mail/${id}/handle`, "POST", { disposition: "acknowledged" })).status,
    ).toBe(404)
  }).pipe(Effect.scoped),
)

it.live("a malformed mail source is refused instead of reaching the model as the user's words", () =>
  Effect.gen(function* () {
    const { request, create, mail } = yield* setup()
    const session = yield* create
    const refused = yield* mail(session, { text: "hi", metadata: { editspace_mail: { type: "editspace-mail" } } })
    expect(refused.status).toBe(400)
    expect((yield* request(`/api/session/${session}/mail`)).body.data).toEqual([])
    expect((yield* request(`/api/session/ses_missing00000000000000000/mail`)).status).toBe(404)
  }).pipe(Effect.scoped),
)

it.live("a fenced session refuses new mail and keeps what was already waiting for its successor", () =>
  Effect.gen(function* () {
    const { request, create, mail } = yield* setup()
    const predecessor = yield* create
    const successor = yield* create
    const waiting = yield* mail(predecessor, { text: "sent before the handoff", metadata: { editspace_mail: source } })
    yield* request(`/api/session/${predecessor}/supersede`, "POST", { successor })

    const late = yield* mail(predecessor, {
      text: "sent after the handoff",
      metadata: { editspace_mail: { ...source, id: "mail-2" } },
    })
    expect(late.status).toBe(409)
    expect(late.body.message).toContain(successor)

    expect((yield* request(`/api/session/${predecessor}/mail`)).body.data).toEqual([
      { messageID: waiting.body.data.id, source, state: "pending" },
    ])
    expect((yield* mail(successor, { text: "re-sent", metadata: { editspace_mail: source } })).status).toBe(200)
  }).pipe(Effect.scoped),
)
