import { afterAll, expect, test } from "bun:test"
import { CLAUDE, CODEX, rig, say, use } from "./rig"

const gate = Promise.withResolvers<void>()
const r = CODEX
  ? await rig(async (ask) => {
      if (ask.text.includes("slow")) {
        if (ask.outputs.length) return [say("slow is done")]
        return [use("exec_command", { cmd: "sleep 3; echo slept", yield_time_ms: 20_000 })]
      }
      return [say("hi")]
    })
  : undefined
afterAll(() => r?.stop())
const live = test.skipIf(!r)

live("lists hold both kinds of session, and everything else reaches opencode unchanged", async () => {
  r!.core.sessions.push({ id: "ses_core", title: "Core", directory: r!.work, time: { created: 1, updated: 1 } })
  const session = await r!.create({ title: "Mine" })
  for (const route of ["/session", "/experimental/session", "/umbrella/session"])
    expect((await r!.api("GET", `${route}?${r!.at}`)).body.map((item: any) => item.id)).toEqual([session.id, "ses_core"])
  expect((await r!.api("GET", `/session/status?${r!.at}`)).body).toEqual({ ses_core: { type: "busy" } })
  expect((await r!.api("GET", "/session?directory=%2Felsewhere")).body.map((item: any) => item.id)).toEqual(["ses_core"])
  expect((await r!.api("GET", "/session/ses_core")).body.title).toBe("Core")
  expect((await r!.api("POST", "/anything/else?x=1", { a: 1 })).body).toEqual({ echo: "/anything/else", body: '{"a":1}' })
  expect((await r!.api("POST", `/session?${r!.at}`, { model: { providerID: "openrouter", id: "x" } })).body.body).toEqual({ model: { providerID: "openrouter", id: "x" } })
  const providers = (await r!.api("GET", "/config/providers")).body
  expect(providers.providers.map((item: any) => item.id)).toEqual(["openrouter", "codex", ...(CLAUDE ? ["claude-code"] : [])])
  expect(Object.keys(providers.providers[1].models)).toContain(providers.default.codex)
})

live("creating with a chosen id twice gives the same session", async () => {
  const body = { id: "ses_0123456789abcdefghijABCDEF" }
  expect((await r!.create(body)).id).toBe(body.id)
  expect((await r!.create(body)).time.created).toBe((await r!.create(body)).time.created)
})

live("an untouched opencode session turns into a Codex one, a used one is refused", async () => {
  r!.core.sessions.push({ id: "ses_empty", title: "Spawned", directory: r!.work, time: { created: 2, updated: 2 } }, { id: "ses_used", title: "Used", directory: r!.work, time: { created: 2, updated: 2 } })
  r!.core.messages.ses_used = [{}]
  expect((await r!.prompt("ses_used", "go", { model: { providerID: "codex", modelID: "stand-in" } })).status).toBe(400)
  expect((await r!.prompt("ses_empty", "go", { model: { providerID: "codex", modelID: "stand-in" } })).status).toBe(204)
  await r!.idle("ses_empty")
  const rows = (await r!.api("GET", `/session?${r!.at}`)).body.filter((item: any) => item.id === "ses_empty")
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ title: "Spawned", metadata: { runtime: "codex" } })
})

live("rename, archive, page and delete work", async () => {
  const session = await r!.create()
  for (const turn of [1, 2, 3]) {
    await r!.prompt(session.id, `hello ${turn}`)
    await r!.idle(session.id, turn)
  }
  const last = await r!.api("GET", `/session/${session.id}/message?limit=2`)
  expect(last.body).toHaveLength(2)
  const older = await r!.api("GET", `/session/${session.id}/message?limit=10&before=${last.headers.get("x-next-cursor")}`)
  expect(older.body).toHaveLength(4)
  expect(older.headers.get("x-next-cursor")).toBeNull()
  expect((await r!.api("PATCH", `/session/${session.id}`, { title: "Renamed", time: { archived: 5 } })).body).toMatchObject({ title: "Renamed", time: { archived: 5 } })
  expect((await r!.api("GET", "/experimental/session?limit=100")).body.some((item: any) => item.id === session.id)).toBe(false)
  expect((await r!.api("GET", "/experimental/session?limit=100&archived=true")).body.some((item: any) => item.id === session.id)).toBe(true)
  expect((await r!.api("DELETE", `/session/${session.id}`)).body).toBe(true)
  expect((await r!.api("GET", `/session/${session.id}`)).status).toBe(404)
})

live("a Codex event never lands inside one of opencode's", async () => {
  r!.core.push('event: message\ndata: {"payload":{"id":"evt_2","type":"half",')
  const session = await r!.create()
  await Bun.sleep(100)
  expect(r!.events.some((event) => event.payload.type === "session.created" && event.payload.properties.sessionID === session.id)).toBe(false)
  r!.core.push('"properties":{}}}\n\n')
  await r!.until(() => r!.events.some((event) => event.payload.properties.sessionID === session.id), "the held event")
  expect(r!.events.some((event) => event.payload.type === "half")).toBe(true)
})

live("only this machine may call it", async () => {
  expect((await fetch(`${r!.url()}/session`, { headers: { host: "evil.example" } })).status).toBe(403)
  expect((await fetch(`${r!.url()}/session?${r!.at}`, { method: "POST", headers: { "sec-fetch-site": "cross-site" }, body: '{"model":{"providerID":"codex"}}' })).status).toBe(403)
})

live("restarting this service leaves a running turn alone and picks it up again", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "slow one")
  await r!.until(async () => (await r!.messages(session.id)).some((item) => item.parts.some((part: any) => part.state?.status === "running")), "the command to run")
  await r!.restart()
  await r!.until(async () => (await r!.api("GET", `/session/status?${r!.at}`)).body[session.id]?.type === "busy", "the turn to be found again")
  await r!.idle(session.id)
  const messages = await r!.messages(session.id)
  expect(messages.map((item) => item.info.role)).toEqual(["user", "assistant"])
  expect(messages[1]!.parts.map((part: any) => part.text ?? part.state.output.trim())).toEqual(["slept", "slow is done"])
  expect(messages[1]!.info.time.completed).toBeGreaterThan(0)
})

live("when Codex itself dies the turn ends with an error and the next message works", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "slow two")
  await r!.until(async () => (await r!.messages(session.id)).some((item) => item.parts.some((part: any) => part.state?.status === "running")), "the command to run")
  r!.killCodex()
  await r!.idle(session.id)
  expect((await r!.messages(session.id)).at(-1)!.info.error).toBeDefined()
  await r!.prompt(session.id, "hello again")
  await r!.idle(session.id, 2)
  expect((await r!.messages(session.id)).at(-1)!.parts[0].text).toBe("hi")
})
