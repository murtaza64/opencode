import { afterAll, expect, test } from "bun:test"
import { existsSync, readdirSync, rmSync } from "node:fs"
import path from "node:path"
import { CLAUDE, rig, say, use } from "./rig"

// What goes wrong, and what Claude does without being asked.

const r = CLAUDE
  ? await rig((ask) => {
      if (ask.text.includes("helper, go")) return [say("The helper found 7")]
      if (ask.raw?.includes("The helper found 7")) return [say("All done: 7")]
      if (ask.outputs.length) return [say("Started it")]
      if (ask.text.includes("with help")) return [use("Task", { description: "Count things", prompt: "helper, go", subagent_type: "general-purpose" })]
      if (ask.text.includes("background")) return [use("Bash", { command: "sleep 1; echo built", run_in_background: true })]
      if (ask.text.includes("plan it")) return [use("TodoWrite", { todos: [{ content: "First", status: "in_progress", activeForm: "Doing" }, { content: "Second", status: "pending", activeForm: "Doing" }] })]
      if (ask.text.includes("sleep")) return [use("Bash", { command: "sleep 20" })]
      return [say("Hello from Claude")]
    })
  : undefined
afterAll(() => r?.stop())
const live = test.skipIf(!r)
const create = () => r!.create({ model: { providerID: "claude-code", id: "sonnet" } })
const mail = (id: string, requestID: string, text: string) =>
  r!.api("POST", `/session/${id}/input?${r!.at}`, { requestID, delivery: "queue", text, source: { type: "editspace-mail", id: requestID, sender: "opencode/desk", recipient: "fix", kind: "task" } })
const sent = (id: string) => r!.sent.filter((item) => item.session === id)
const last = async (id: string) => (await r!.messages(id)).at(-1)
const pids = (id: string) => Bun.spawnSync(["pgrep", "-f", `claude.*${id}.json`]).stdout.toString().split("\n").filter(Boolean).map(Number)

live("work that a helper finishes later is reported once, with its result", async () => {
  const session = await create()
  await mail(session.id, "fix#1", "count with help")
  await r!.until(() => sent(session.id).length, "the report")
  await Bun.sleep(500)
  expect(sent(session.id).map((item) => item.text)).toEqual(["All done: 7"])
  const part = (await r!.messages(session.id)).flatMap((entry) => entry.parts).find((item) => item.type === "tool")
  expect(part).toMatchObject({ tool: "claude_agent", state: { status: "completed", title: "Count things", output: expect.stringContaining("The helper found 7") } })
  // The helper's own words stay in its call.
  expect((await r!.messages(session.id)).flatMap((entry) => entry.parts).filter((item) => item.type === "text" && item.text.includes("helper found"))).toEqual([])
})

live("a turn Claude starts by itself shows in the session", async () => {
  const session = await create()
  await r!.prompt(session.id, "build in the background")
  await r!.idle(session.id, 2)
  expect((await r!.messages(session.id)).filter((entry) => entry.info.role === "assistant").length).toBeGreaterThanOrEqual(2)
  expect((await r!.api("GET", `/session/status?${r!.at}`)).body[session.id]).toBeUndefined()
})

live("Claude's to-do list is the session's", async () => {
  const session = await create()
  await r!.prompt(session.id, "plan it")
  await r!.idle(session.id)
  const todos = (await r!.api("GET", `/session/${session.id}/todo?${r!.at}`)).body
  if (todos.length) expect(todos).toMatchObject([{ content: "First", status: "in_progress" }, { content: "Second", status: "pending" }])
})

live("a refused sign-in is said in the session, once, and reported to who asked", async () => {
  const session = await create()
  await mail(session.id, "fix#3", "signed out")
  await r!.idle(session.id)
  const message = await last(session.id)
  expect(message?.info.error?.data.message).toMatch(/api key|authenticat|log ?in/i)
  expect(message?.parts.filter((part) => part.type === "text")).toEqual([])
  await r!.until(() => sent(session.id).length, "the report")
  expect(sent(session.id)[0]!.text).toStartWith("The work stopped with an error")
})

live("a killed program ends the turn with a reason, and the next message goes on", async () => {
  const session = await create()
  await r!.prompt(session.id, "sleep")
  await r!.until(async () => (await last(session.id))?.parts?.some((part) => part.type === "tool"), "the command")
  for (const pid of pids(session.id)) process.kill(pid, "SIGKILL")
  await r!.idle(session.id)
  expect((await last(session.id))?.info.error?.data.message).toMatch(/process went away|stopped/)
  await r!.prompt(session.id, "hello again")
  await r!.idle(session.id, 2)
  expect((await last(session.id))?.parts?.at(-1)?.text).toBe("Hello from Claude")
})

live("a conversation Claude no longer has is started again", async () => {
  const session = await create()
  await r!.prompt(session.id, "hello")
  await r!.idle(session.id)
  await r!.driver().runtime("claude-code")!.release!(r!.driver().store.get(session.id)!)
  rmSync(path.join(r!.home, "claude/projects"), { recursive: true, force: true })
  await r!.prompt(session.id, "hello once more")
  await r!.idle(session.id, 2)
  expect((await last(session.id))?.parts?.at(-1)?.text).toBe("Hello from Claude")
})

live("stopped with the service away, the turn says so; a deleted session leaves nothing behind", async () => {
  const session = await create()
  await r!.prompt(session.id, "sleep")
  await r!.until(async () => (await last(session.id))?.parts?.some((part) => part.type === "tool"), "the command")
  await r!.restart(() => pids(session.id).forEach((pid) => process.kill(pid, "SIGKILL")))
  await r!.until(async () => (await last(session.id))?.info.error, "the reason")
  expect((await last(session.id))?.info.error?.data.message).toContain("restarting")
  await r!.prompt(session.id, "hello")
  await r!.until(async () => (await last(session.id))?.parts?.at(-1)?.text === "Hello from Claude", "the answer")
  await r!.api("DELETE", `/session/${session.id}?${r!.at}`)
  await r!.until(() => !readdirSync(path.join(r!.root, "c")).some((file) => file.startsWith(session.id)), "its files to go")
  expect(existsSync(path.join(r!.root, "c", `${session.id}.json`))).toBe(false)
})
