import { afterAll, expect, test } from "bun:test"
import { existsSync } from "node:fs"
import path from "node:path"
import { CODEX, rig, say, use } from "./rig"

const r = CODEX
  ? await rig(
      (ask) => {
        if (ask.outputs.length) return [say(ask.outputs.join(" "))]
        const file = /make (\S+)/.exec(ask.text)?.[1]
        if (file) return [use("exec_command", { cmd: `touch ${file}`, sandbox_permissions: "require_escalated", justification: "Make a file?" })]
        if (ask.text.includes("choose")) return [use("request_user_input", { questions: [{ id: "color", header: "Color", question: "Which color?", options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }] }] }, "message_user")]
        return [say("ok")]
      },
      { config: 'approval_policy = "on-request"\nsandbox_mode = "workspace-write"' },
    )
  : undefined
afterAll(() => r?.stop())
const live = test.skipIf(!r).concurrent
const asked = (id: string) => r!.until(async () => (await r!.api("GET", `/permission?${r!.at}`)).body.find((item: any) => item.sessionID === id), "a permission request")

live("allowing once runs the command", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "make yes.txt")
  const request = await asked(session.id)
  expect(request).toMatchObject({ permission: "bash", patterns: ["touch yes.txt"], metadata: { command: "touch yes.txt", reason: "Make a file?" } })
  expect(existsSync(path.join(r!.work, "yes.txt"))).toBe(false)
  // The Front Desk and the release script read waiting requests from here.
  expect((await r!.api("GET", "/global/runtime")).body.instances.find((item: any) => item.directory === r!.work).permissions.map((item: any) => item.id)).toContain(request.id)
  expect((await r!.api("POST", `/permission/${request.id}/reply?${r!.at}`, { reply: "once" })).body).toBe(true)
  await r!.idle(session.id)
  expect(existsSync(path.join(r!.work, "yes.txt"))).toBe(true)
  const kinds = r!.events.filter((event) => event.payload.type.startsWith("permission.") && event.payload.properties.sessionID === session.id).map((event) => event.payload.type)
  expect(kinds).toEqual(["permission.asked", "permission.replied"])
})

live("denying keeps the command from running", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "make no.txt")
  const request = await asked(session.id)
  await r!.api("POST", `/permission/${request.id}/reply?${r!.at}`, { reply: "reject" })
  await r!.idle(session.id)
  expect(existsSync(path.join(r!.work, "no.txt"))).toBe(false)
  const tool = (await r!.messages(session.id)).flatMap((item) => item.parts).find((part) => part.type === "tool")
  expect(tool.state).toMatchObject({ status: "error", error: "Not allowed" })
  expect((await r!.api("POST", `/permission/${request.id}/reply?${r!.at}`, { reply: "once" })).body.echo).toContain("/permission/")
})

live("stopping takes a waiting request away", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "make stopped.txt")
  await asked(session.id)
  await r!.api("POST", `/session/${session.id}/abort?${r!.at}`)
  expect((await r!.api("GET", `/permission?${r!.at}`)).body.some((item: any) => item.sessionID === session.id)).toBe(false)
  expect(existsSync(path.join(r!.work, "stopped.txt"))).toBe(false)
})
