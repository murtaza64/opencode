import { afterEach, expect } from "bun:test"
import { Effect } from "effect"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const previous = process.env["OPENCODE_UMBRELLA_CONFIG"]
afterEach(() => {
  if (previous === undefined) delete process.env["OPENCODE_UMBRELLA_CONFIG"]
  else process.env["OPENCODE_UMBRELLA_CONFIG"] = previous
})

const setup = Effect.fn(function* () {
  const tmp = yield* Effect.acquireRelease(
    Effect.promise(async () => fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "umbrella-")))),
    (dir) => Effect.promise(() => fs.rm(dir, { recursive: true, force: true })),
  )
  const root = path.join(tmp, "repo")
  const dirs = {
    root,
    lane: path.join(root, ".editspace", "lanes", "sync", "repos", "x"),
    sidecar: path.join(root, ".editspace"),
    // Shares the root's string prefix and contains a LIKE wildcard.
    sibling: path.join(tmp, "repo_other"),
  }
  yield* Effect.promise(() => Promise.all(Object.values(dirs).map((dir) => fs.mkdir(dir, { recursive: true }))))
  const config = path.join(tmp, "umbrellas.json")
  yield* Effect.promise(() =>
    fs.writeFile(config, `{ // es-authored\n "umbrellas": [{ "name": "repo", "root": ${JSON.stringify(root)} }] }`),
  )
  process.env["OPENCODE_UMBRELLA_CONFIG"] = config
  const handler = yield* ServerFetch.make({
    app: { version: "test" },
    database: { path: ":memory:" },
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  const request = (url: string, method = "GET", body?: unknown) =>
    Effect.promise(async () => {
      const response = await handler(
        new Request(`http://opencode.local${url}`, {
          method,
          headers: { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      )
      expect(response.status).toBeLessThan(300)
      return (response.status === 204 ? undefined : await response.json()) as any
    })
  const create = (directory: string, title: string) =>
    request("/api/session", "POST", { title, location: { directory } }).pipe(Effect.map((body) => body.data.id as string))
  const list = (directory: string) =>
    request(`/api/umbrella/session?directory=${encodeURIComponent(directory)}`).pipe(
      Effect.map((body) => body.data as Array<any>),
    )
  return { dirs, config, request, create, list }
})

it.live("lists every member's sessions, tagged, from any directory inside the umbrella", () =>
  Effect.gen(function* () {
    const { dirs, create, list } = yield* setup()
    const rootID = yield* create(dirs.root, "root")
    const laneID = yield* create(dirs.lane, "lane")
    const sidecarID = yield* create(dirs.sidecar, "sidecar")
    yield* create(dirs.sibling, "outside")

    const fromRoot = yield* list(dirs.root)
    expect(new Set(fromRoot.map((item) => item.id))).toEqual(new Set([rootID, laneID, sidecarID]))
    const byID = Object.fromEntries(fromRoot.map((item) => [item.id, item]))
    expect(byID[rootID].member).toEqual({ directory: dirs.root, label: "repo root", kind: "root" })
    expect(byID[laneID].member).toEqual({
      directory: path.join(dirs.root, ".editspace", "lanes", "sync"),
      label: "sync",
      kind: "lane",
    })
    expect(byID[sidecarID].member.kind).toBe("sidecar")
    expect(fromRoot.every((item) => item.umbrella === "repo")).toBe(true)

    expect((yield* list(dirs.lane)).map((item) => item.id)).toEqual(fromRoot.map((item) => item.id))
  }).pipe(Effect.scoped),
)

it.live("leaves out archived sessions and returns nothing outside any umbrella", () =>
  Effect.gen(function* () {
    const { dirs, config, request, create, list } = yield* setup()
    const kept = yield* create(dirs.root, "kept")
    const archived = yield* create(dirs.lane, "archived")
    yield* request(`/api/session/${archived}`, "PATCH", { archived: true })

    expect((yield* list(dirs.root)).map((item) => item.id)).toEqual([kept])
    expect(yield* list(dirs.sibling)).toEqual([])

    yield* Effect.promise(() => fs.writeFile(config, "{ not json"))
    expect(yield* list(dirs.root)).toEqual([])
  }).pipe(Effect.scoped),
)
