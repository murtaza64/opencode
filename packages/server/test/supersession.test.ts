import { expect } from "bun:test"
import { Effect } from "effect"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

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
  const create = (body: Record<string, unknown> = {}) =>
    request("/api/session", "POST", body).pipe(
      Effect.map((response) => {
        expect(response.status).toBe(200)
        return response.body.data.id as string
      }),
    )
  return { request, create }
})

it.live("an idle session is fenced at once and then refuses new input and resume", () =>
  Effect.gen(function* () {
    const { request, create } = yield* setup()
    const predecessor = yield* create()
    const successor = yield* create()

    expect((yield* request(`/api/session/${predecessor}/supersede`)).body).toEqual({ data: null })

    const fenced = yield* request(`/api/session/${predecessor}/supersede`, "POST", { successor })
    expect(fenced.status).toBe(200)
    expect(fenced.body.data).toEqual({ sessionID: predecessor, successor, state: "committed" })
    expect((yield* request(`/api/session/${predecessor}/supersede`)).body.data).toEqual(fenced.body.data)

    // Repeating with the same successor is idempotent.
    expect((yield* request(`/api/session/${predecessor}/supersede`, "POST", { successor })).body.data).toEqual(
      fenced.body.data,
    )

    const prompt = yield* request(`/api/session/${predecessor}/prompt`, "POST", { text: "hello", resume: false })
    expect(prompt.status).toBe(409)
    expect(prompt.body.message).toContain(successor)
    expect((yield* request(`/api/session/${predecessor}/shell`, "POST", { command: "true" })).status).toBe(409)
    expect((yield* request(`/api/session/${predecessor}/compact`, "POST", {})).status).toBe(409)

    // The successor is untouched by the fence.
    expect((yield* request(`/api/session/${successor}/prompt`, "POST", { text: "hello", resume: false })).status).toBe(200)
  }).pipe(Effect.scoped),
)

it.live("a fence names one successor, a committed fence is final, and the successor cannot be deleted", () =>
  Effect.gen(function* () {
    const { request, create } = yield* setup()
    const predecessor = yield* create()
    const successor = yield* create()
    const other = yield* create()
    yield* request(`/api/session/${predecessor}/supersede`, "POST", { successor })

    expect((yield* request(`/api/session/${predecessor}/supersede`, "POST", { successor: other })).status).toBe(409)
    expect((yield* request(`/api/session/${predecessor}/supersede`, "DELETE")).status).toBe(409)
    expect((yield* request(`/api/session/${successor}`, "DELETE")).status).toBe(409)

    // Deleting the predecessor releases the successor.
    expect((yield* request(`/api/session/${predecessor}`, "DELETE")).status).toBe(204)
    expect((yield* request(`/api/session/${successor}`, "DELETE")).status).toBe(204)
  }).pipe(Effect.scoped),
)

it.live("rejects an invalid successor and an unknown session", () =>
  Effect.gen(function* () {
    const { request, create } = yield* setup()
    const predecessor = yield* create()
    const child = yield* create({ parentID: predecessor })

    expect((yield* request(`/api/session/${predecessor}/supersede`, "POST", { successor: predecessor })).status).toBe(400)
    expect(
      (yield* request(`/api/session/${predecessor}/supersede`, "POST", { successor: "ses_missing00000000000000000" })).status,
    ).toBe(400)
    // A child session is never a cross-directory successor.
    expect(
      (yield* request(`/api/session/${predecessor}/supersede`, "POST", { successor: child, scope: "cross-directory" }))
        .status,
    ).toBe(400)
    expect((yield* request(`/api/session/${predecessor}/supersede`)).body).toEqual({ data: null })
    // Cancelling with no fence succeeds.
    expect((yield* request(`/api/session/${predecessor}/supersede`, "DELETE")).status).toBe(204)
    expect((yield* request(`/api/session/ses_missing00000000000000000/supersede`)).status).toBe(404)
  }).pipe(Effect.scoped),
)
