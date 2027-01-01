import { afterAll, expect, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { CLAUDE, rig, say, use } from "./rig"

// The same promises as for Codex, kept by the real Claude Code.

const porter = (name: string, text: string) => use(name, { text }, "mcp__porter")
const seen: { text: string; model?: string; effort?: unknown }[] = []
const r = CLAUDE
  ? await rig((ask) => {
      seen.push({ text: ask.text, model: ask.model, effort: ask.effort })
      const file = /in (\S+\.txt)/.exec(ask.text)?.[1]
      if (ask.text.includes("one more thing")) return [say("Noted")]
      if (ask.text.includes("Staging, please")) return ask.outputs.length ? [say("bye")] : [porter("hand_over", "Checked on staging")]
      if (ask.outputs.length) return [say(`Done: ${ask.outputs.at(-1)!.slice(0, 60)}`)]
      if (ask.text.includes("sleep")) return [use("Bash", { command: "sleep 3; echo woke" })]
      if (ask.text.includes("touch")) return [use("Bash", { command: "touch made.txt", description: "Make a file" })]
      if (file) return [use("Write", { file_path: file, content: "one\ntwo\n" })]
      if (ask.text.includes("ask me")) return [use("AskUserQuestion", { questions: [{ question: "Which one?", header: "Pick", options: [{ label: "A", description: "first" }, { label: "B", description: "second" }], multiSelect: false }] })]
      if (ask.text.includes("check the server")) return [porter("ask_porter", "Staging or production?")]
      return [say("Hello from Claude")]
    })
  : undefined
afterAll(() => r?.stop())
const live = test.skipIf(!r)
const create = (model: object = {}) => r!.create({ model: { providerID: "claude-code", id: "sonnet", ...model } })
const asked = (id: string, kind: "permission" | "question") =>
  r!.until(() => r!.events.find((event) => event.payload.type === `${kind}.asked` && event.payload.properties.sessionID === id)?.payload.properties, `a ${kind}`)
const mail = (id: string, requestID: string, text: string, source: object) =>
  r!.api("POST", `/session/${id}/input?${r!.at}`, { requestID, delivery: "queue", text, source: { type: "editspace-mail", id: requestID, sender: "opencode/desk", recipient: "fix", ...source } })
const sent = (id: string) => r!.sent.filter((item) => item.session === id)

live("Claude Code's models join the picker", async () => {
  const { body } = await r!.api("GET", "/config/providers")
  const own = body.providers.find((item: { id: string }) => item.id === "claude-code")
  expect(own.name).toBe("Claude Code")
  expect(own.models.sonnet.name).toStartWith("Sonnet")
  expect(Object.keys(own.models.sonnet.variants)).toContain("high")
  expect(own.models.default).toBeUndefined()
  expect(Object.keys(own.models)).toContain(body.default["claude-code"])
})

live("a session answers, keeps its conversation and changes model", async () => {
  const session = await create({ variant: "low" })
  expect(session).toMatchObject({ title: "New Claude Code session", model: { providerID: "claude-code", id: "sonnet" }, metadata: { runtime: "claude-code" } })
  await r!.prompt(session.id, "good morning")
  await r!.idle(session.id)
  const messages = await r!.messages(session.id)
  expect(messages.map((entry) => entry.info.role)).toEqual(["user", "assistant"])
  expect(messages[1]!.parts.map((part) => [part.type, part.text])).toEqual([["text", "Hello from Claude"]])
  expect(messages[1]!.info).toMatchObject({ providerID: "claude-code", finish: "stop", tokens: { input: 60, output: 20, cache: { read: 40 } } })
  // The words also arrived while they were being written.
  expect(r!.events.filter((event) => event.payload.type === "message.part.delta" && event.payload.properties.sessionID === session.id).map((event) => event.payload.properties.delta).join("")).toBe("Hello from Claude")
  expect(seen.find((ask) => ask.text === "good morning")).toMatchObject({ model: expect.stringContaining("sonnet"), effort: { effort: "low" } })
  await r!.prompt(session.id, "good evening", { model: { providerID: "claude-code", modelID: "haiku", variant: "high" } })
  await r!.idle(session.id, 2)
  expect(seen.find((ask) => ask.text === "good evening")).toMatchObject({ model: expect.stringContaining("haiku"), effort: { effort: "high" } })
  expect((await r!.api("GET", `/session/${session.id}?${r!.at}`)).body.title).toBe("good morning")
  expect((await r!.prompt(session.id, "no", { model: { providerID: "codex", modelID: "x" } })).status).toBe(400)
})

live("a command waits for the person, and a yes for the session is remembered", async () => {
  const session = await create()
  await r!.prompt(session.id, "touch it")
  const ask = await asked(session.id, "permission")
  expect(ask).toMatchObject({ permission: "bash", patterns: ["touch made.txt"], metadata: { command: "touch made.txt", reason: "Make a file" }, tool: { callID: expect.any(String) } })
  expect((await r!.api("GET", `/permission?${r!.at}`)).body.map((item: { id: string }) => item.id)).toContain(ask.id)
  expect((await r!.api("GET", "/global/runtime")).body.instances[0].permissions.length).toBeGreaterThan(0)
  expect((await r!.api("POST", `/permission/${ask.id}/reply`, { reply: "always" })).status).toBe(200)
  await r!.idle(session.id)
  expect(existsSync(path.join(r!.work, "made.txt"))).toBe(true)
  const tool = (await r!.messages(session.id)).flatMap((entry) => entry.parts).find((part) => part.type === "tool")
  expect(tool).toMatchObject({ tool: "bash", state: { status: "completed", input: { command: "touch made.txt" } } })
  const before = r!.events.length
  await r!.prompt(session.id, "touch it again")
  await r!.idle(session.id, 2)
  expect(r!.events.slice(before).some((event) => event.payload.type === "permission.asked")).toBe(false)
  // For this session only: the project's own settings stay as they were.
  expect(existsSync(path.join(r!.work, ".claude/settings.local.json"))).toBe(false)
})

live("a file change shows what it would do, and a no stops it", async () => {
  const session = await create()
  const file = path.join(r!.work, "new.txt")
  await r!.prompt(session.id, `write in ${file}`)
  const ask = await asked(session.id, "permission")
  expect(ask).toMatchObject({ permission: "edit", patterns: ["new.txt"], metadata: { files: [{ relativePath: "new.txt", patch: "+one\n+two", additions: 2 }] } })
  await r!.api("POST", `/permission/${ask.id}/reply`, { reply: "reject" })
  await r!.idle(session.id)
  expect(existsSync(file)).toBe(false)
  const other = path.join(r!.work, "old.txt")
  writeFileSync(other, "one\n")
  const second = await create()
  await r!.prompt(second.id, `write in ${file}`)
  await r!.api("POST", `/permission/${(await asked(second.id, "permission")).id}/reply`, { reply: "once" })
  await r!.idle(second.id)
  expect(readFileSync(file, "utf8")).toBe("one\ntwo\n")
  const tool = (await r!.messages(second.id)).flatMap((entry) => entry.parts).find((part) => part.type === "tool")
  expect(tool).toMatchObject({ tool: "apply_patch", state: { status: "completed", title: "new.txt", metadata: { files: [{ type: "add", additions: 2, deletions: 0 }] } } })
})

live("Claude's own questions reach the person", async () => {
  const session = await create()
  await r!.prompt(session.id, "ask me")
  const ask = await asked(session.id, "question")
  expect(ask.questions).toEqual([{ question: "Which one?", header: "Pick", options: [{ label: "A", description: "first" }, { label: "B", description: "second" }], multiple: false, custom: true }])
  await r!.api("POST", `/question/${ask.id}/reply`, { answers: [["B"]] })
  await r!.idle(session.id)
  expect((await r!.messages(session.id)).at(-1)!.parts.at(-1).text).toContain("B")
})

live("a message joins the running turn, and stop ends it", async () => {
  const session = await create()
  await r!.prompt(session.id, "sleep now")
  await r!.until(() => r!.events.some((event) => event.payload.type === "message.part.updated" && event.payload.properties.sessionID === session.id && event.payload.properties.part.type === "tool"), "the command")
  await r!.prompt(session.id, "one more thing")
  await r!.idle(session.id)
  const messages = await r!.messages(session.id)
  expect(messages.map((entry) => entry.info.role)).toEqual(["user", "assistant", "user", "assistant"])
  expect(messages.at(-1)!.parts.at(-1).text).toBe("Noted")
  await r!.prompt(session.id, "sleep more")
  await r!.until(async () => (await r!.messages(session.id)).at(-1)!.parts.some((part) => part.type === "tool"), "the second command")
  const started = Date.now()
  await r!.api("POST", `/session/${session.id}/abort?${r!.at}`)
  expect(Date.now() - started).toBeLessThan(2_000)
  expect((await r!.messages(session.id)).at(-1)!.info.error).toMatchObject({ name: "MessageAbortedError" })
  expect((await r!.api("GET", `/session/status?${r!.at}`)).body[session.id]).toBeUndefined()
})

live("Porter asks for work, answers a question and gets the result", async () => {
  const session = await create()
  await mail(session.id, "fix#1", "check the server", { kind: "task" })
  await r!.idle(session.id)
  expect((await r!.api("GET", `/session/${session.id}/input/fix%231`)).body.state).toBe("presented")
  expect(sent(session.id)).toEqual([{ session: session.id, text: "Staging or production?", args: ["--editspace", "opencode", "--to", "desk", "--kind", "question", "--request-id", expect.any(String)] }])
  await mail(session.id, "desk#9", "Staging, please", { kind: "answer" })
  await r!.idle(session.id, 2)
  expect(sent(session.id).slice(1)).toEqual([{ session: session.id, text: "Checked on staging", args: ["--reply-to", "fix#1", "--kind", "answer", "--request-id", expect.any(String)] }])
})

live("a session that forgets to report has its last message sent for it", async () => {
  const session = await create()
  await mail(session.id, "fix#2", "what is it", { kind: "task" })
  await r!.until(() => sent(session.id).length, "the automatic report")
  expect(sent(session.id)).toMatchObject([{ text: "Hello from Claude", args: ["--reply-to", "fix#2", "--kind", "answer", "--request-id", expect.any(String)] }])
})

live("a turn goes on while this service restarts, and a waiting request is asked again", async () => {
  const session = await create()
  const other = await create()
  await r!.prompt(session.id, "sleep through it")
  await r!.prompt(other.id, "touch it")
  await asked(other.id, "permission")
  await r!.until(async () => (await r!.messages(session.id)).at(-1)!.parts.some((part) => part.type === "tool"), "the command")
  await r!.restart()
  const again = await r!.until(async () => (await r!.api("GET", `/permission?${r!.at}`)).body.find((item: { sessionID: string }) => item.sessionID === other.id), "the request again")
  await r!.api("POST", `/permission/${again.id}/reply`, { reply: "once" })
  await r!.idle(session.id)
  await r!.idle(other.id)
  expect((await r!.messages(session.id)).at(-1)!.parts.at(-1).text).toContain("woke")
  expect((await r!.messages(session.id)).filter((entry) => entry.info.role === "assistant").length).toBe(1)
  await r!.prompt(session.id, "still there?")
  await r!.idle(session.id, 2)
  expect((await r!.messages(session.id)).at(-1)!.parts.at(-1).text).toBe("Hello from Claude")
})

live("a terminal takes the conversation over, and messages wait for it to close", async () => {
  const session = await create()
  await r!.prompt(session.id, "hello")
  await r!.idle(session.id)
  const terminal = Bun.spawn(["sleep", "30"])
  const lent = await r!.api("POST", `/es-codex/terminal/${session.id}`, { pid: terminal.pid })
  expect(lent.body.thread).toMatch(/^[0-9a-f-]{36}$/)
  await r!.prompt(session.id, "are you back?")
  await Bun.sleep(300)
  expect((await r!.messages(session.id)).length).toBe(2)
  // A terminal that is closed without a goodbye counts too.
  terminal.kill()
  await r!.idle(session.id, 2)
  expect((await r!.messages(session.id)).length).toBe(4)
})
