import { afterAll, expect, test } from "bun:test"
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CODEX, rig, say, use } from "./rig"

const gate = { open: Promise.withResolvers<void>() }
const r = CODEX
  ? await rig(
      async (ask) => {
        if (ask.text.includes("joined late")) return [say("took the late message")]
        if (ask.text.includes("wait")) {
          await gate.open.promise
          return [say("waited")]
        }
        if (ask.outputs.length) return [say(`done: ${ask.outputs.join(" ")}`)]
        if (ask.text.includes("list")) return [use("exec_command", { cmd: "echo one; echo two" })]
        if (ask.text.includes("fail")) return [use("exec_command", { cmd: "exit 3" })]
        if (ask.text.includes("risky")) return [use("exec_command", { cmd: "touch allowed.txt", sandbox_permissions: "require_escalated", justification: "Make a file?" })]
        if (ask.text.includes("long")) return [use("exec_command", { cmd: "sleep 30", yield_time_ms: 30_000 })]
        if (ask.text.includes("edit")) return [use("exec_command", { cmd: `apply_patch <<'EOF'\n*** Begin Patch\n*** Update File: note.txt\n@@\n-old\n+new\n*** Add File: added.txt\n+fresh\n*** End Patch\nEOF` })]
        return [say("hello there")]
      },
      { config: 'approval_policy = "on-request"\nsandbox_mode = "danger-full-access"' },
    )
  : undefined
afterAll(() => r?.stop())
const live = test.skipIf(!r).concurrent

live("a first message becomes a finished reply, a title and a busy then idle session", async () => {
  const session = await r!.create()
  expect((await r!.prompt(session.id, "say hi\nplease", { messageID: "msg_zzzzchosenbyclient" })).status).toBe(204)
  await r!.idle(session.id)
  const messages = await r!.messages(session.id)
  expect(messages.map((item) => [item.info.role, item.parts.map((part: any) => part.text)])).toEqual([
    ["assistant", ["hello there"]],
    ["user", ["say hi\nplease"]],
  ])
  const reply = messages[0]!.info
  expect(reply.parentID).toBe("msg_zzzzchosenbyclient")
  expect(reply.time.completed).toBeGreaterThan(0)
  expect(reply.tokens).toEqual({ total: 120, input: 60, output: 15, reasoning: 5, cache: { read: 40, write: 0 } })
  const info = (await r!.api("GET", `/session/${session.id}`)).body
  expect(info.title).toBe("say hi")
  const statuses = r!.events.filter((event) => event.payload.type === "session.status" && event.payload.properties.sessionID === session.id).map((event) => event.payload.properties.status.type)
  expect(statuses).toEqual(["busy", "idle"])
})

live("commands show as shell calls with their output and exit code", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "list them")
  await r!.idle(session.id)
  const tool = (await r!.messages(session.id)).flatMap((item) => item.parts).find((part) => part.type === "tool")
  expect(tool.tool).toBe("bash")
  expect(tool.state).toMatchObject({ status: "completed", input: { command: "echo one; echo two" }, metadata: { exit: 0 } })
  expect(tool.state.output.trim().split(/\r?\n/)).toEqual(["one", "two"])
  const failed = await r!.create()
  await r!.prompt(failed.id, "fail now")
  await r!.idle(failed.id)
  expect((await r!.messages(failed.id)).flatMap((item) => item.parts).find((part) => part.type === "tool").state.metadata.exit).toBe(3)
})

live("file changes show as a patch with line counts", async () => {
  writeFileSync(path.join(r!.work, "note.txt"), "old\n")
  const session = await r!.create()
  await r!.prompt(session.id, "edit it")
  await r!.idle(session.id)
  const tool = (await r!.messages(session.id)).flatMap((item) => item.parts).find((part) => part.tool === "apply_patch")
  expect(tool.state.metadata.files.map((file: any) => [file.relativePath, file.type, file.additions, file.deletions]).toSorted()).toEqual([
    ["added.txt", "add", 1, 0],
    ["note.txt", "update", 1, 1],
  ])
  expect(readFileSync(path.join(r!.work, "note.txt"), "utf8")).toBe("new\n")
})

live("a message sent while it works joins the turn, and a queued one waits for its end", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "wait for it")
  await r!.until(async () => (await r!.api("GET", `/session/status?${r!.at}`)).body[session.id]?.type === "busy", "the turn to start")
  const queued = await r!.api("POST", `/session/${session.id}/input?${r!.at}`, { requestID: "later", delivery: "queue", text: "say more" })
  expect(queued.body.state).toBe("pending")
  await r!.prompt(session.id, "joined late")
  const receipts = () => r!.api("GET", `/session/${session.id}/input?state=all`).then((value) => value.body.items as any[])
  await r!.until(async () => (await receipts()).some((item) => item.text === "joined late" && item.state !== "pending"), "the message to join")
  expect((await receipts()).find((item) => item.requestID === "later").state).toBe("pending")
  gate.open.resolve()
  await r!.idle(session.id, 2)
  expect((await receipts()).map((item) => [item.text, item.state])).toEqual([["wait for it", "presented"], ["say more", "presented"], ["joined late", "presented"]])
  const text = (await r!.messages(session.id)).map((item) => `${item.info.role}: ${item.parts.map((part: any) => part.text).join("")}`)
  expect(text.indexOf("user: joined late")).toBeLessThan(text.indexOf("assistant: took the late message"))
  expect(text.slice(-2)).toEqual(["user: say more", "assistant: hello there"])
})

live("stop ends the running command and the turn", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "long one")
  await r!.until(async () => (await r!.messages(session.id)).some((item) => item.parts.some((part: any) => part.state?.status === "running")), "the command to run")
  expect((await r!.api("POST", `/session/${session.id}/abort?${r!.at}`)).body).toBe(true)
  const last = (await r!.messages(session.id)).at(-1)!
  expect(last.info.error.name).toBe("MessageAbortedError")
  expect(last.parts.find((part: any) => part.type === "tool").state.status).not.toBe("running")
  expect((await r!.api("GET", `/session/status?${r!.at}`)).body[session.id]).toBeUndefined()
})
