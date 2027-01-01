import { afterAll, expect, test } from "bun:test"
import { CODEX, rig, say, use } from "./rig"

const tool = (name: string, text: string) => use(name, { text }, "mcp__porter")
const r = CODEX
  ? await rig((ask) => {
      if (ask.text.includes("Staging, please")) return ask.outputs.length ? [say("bye")] : [tool("hand_over", "Checked on staging")]
      if (ask.outputs.length) return [say("waiting")]
      if (ask.text.includes("check the server")) return [tool("ask_porter", "Staging or production?")]
      if (ask.text.includes("progress")) return [tool("report_progress", "Halfway")]
      if (ask.text.includes("finish")) return [tool("hand_over", "All done")]
      return [say("The answer is 42")]
    })
  : undefined
afterAll(() => r?.stop())
const live = test.skipIf(!r).concurrent
const mail = (id: string, requestID: string, text: string, source: object) =>
  r!.api("POST", `/session/${id}/input?${r!.at}`, { requestID, delivery: "queue", text, source: { type: "editspace-mail", id: requestID, sender: "opencode/desk", recipient: "fix", ...source } })
const sent = (id: string) => r!.sent.filter((item) => item.session === id)

live("Porter asks for work, answers a question and gets the result", async () => {
  const session = await r!.create()
  const receipt = await mail(session.id, "fix#1", "check the server", { kind: "task" })
  expect(receipt.body).toMatchObject({ state: "pending", requestID: "fix#1", source: { id: "fix#1", sender: "opencode/desk" } })
  await r!.idle(session.id)
  expect((await r!.api("GET", `/session/${session.id}/input/fix%231`)).body.state).toBe("presented")
  expect(sent(session.id)).toEqual([{ session: session.id, text: "Staging or production?", args: ["--editspace", "opencode", "--to", "desk", "--kind", "question", "--request-id", expect.any(String)] }])
  await mail(session.id, "desk#9", "Staging, please", { kind: "answer" })
  await r!.idle(session.id, 2)
  expect(sent(session.id).slice(1)).toEqual([{ session: session.id, text: "Checked on staging", args: ["--reply-to", "fix#1", "--kind", "answer", "--request-id", expect.any(String)] }])
  // The person sees who wrote, not a message that looks like their own.
  expect((await r!.messages(session.id))[0]!.info.source).toMatchObject({ sender: "opencode/desk", kind: "task" })
})

live("a session that forgets to report has its last message sent for it", async () => {
  const session = await r!.create()
  await mail(session.id, "fix#2", "what is it", { kind: "task" })
  await r!.until(() => sent(session.id).length, "the automatic report")
  expect(sent(session.id)).toEqual([{ session: session.id, text: "The answer is 42", args: ["--reply-to", "fix#2", "--kind", "answer", "--request-id", expect.any(String)] }])
})

live("a result for another editspace is answered there", async () => {
  const session = await r!.create()
  await mail(session.id, "lane#4", "what is it", { kind: "task", sender: "other/lane", recipient: "mine/fix" })
  await r!.until(() => sent(session.id).length, "the automatic report")
  expect(sent(session.id)[0]!.args.slice(0, 4)).toEqual(["--editspace", "other", "--reply-to", "lane#4"])
})

live("a result that cannot be answered directly goes to Porter instead", async () => {
  const session = await r!.create()
  await mail(session.id, "gone#1", "what is it", { kind: "task" })
  await r!.until(() => sent(session.id).length, "the report to Porter")
  expect(sent(session.id)[0]!.args.slice(0, 6)).toEqual(["--editspace", "opencode", "--to", "desk", "--kind", "task"])
  expect(sent(session.id)[0]!.text).toContain("gone#1")
  expect(sent(session.id)[0]!.text).toEndWith("The answer is 42")
})

live("a session the person started leaves quiet notes and no automatic report", async () => {
  const session = await r!.create()
  await r!.prompt(session.id, "what is it")
  await r!.idle(session.id)
  await r!.prompt(session.id, "tell progress")
  await r!.idle(session.id, 2)
  await r!.prompt(session.id, "finish up")
  await r!.idle(session.id, 3)
  expect(sent(session.id).map((item) => item.args[item.args.indexOf("--kind") + 1])).toEqual(["notice", "notice"])
})

live("mail it answered by itself is not answered twice", async () => {
  const session = await r!.create()
  await mail(session.id, "fix#5", "what is it", { kind: "task" })
  await r!.until(() => r!.events.some((event) => event.payload.type === "session.input.presented" && event.payload.properties.requestID === "fix#5"), "the mail to arrive")
  await r!.idle(session.id)
  const before = sent(session.id).length
  const handled = await r!.api("POST", `/session/${session.id}/input/fix%235/handle`, { disposition: "replied", replyID: "fix#6" })
  expect(handled.body).toMatchObject({ state: "handled", replyID: "fix#6" })
  await r!.prompt(session.id, "what is it")
  await r!.idle(session.id, 2)
  expect(sent(session.id).length).toBe(before)
})

live("the tools refuse a caller without a session's token", async () => {
  const call = { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }
  expect((await fetch(`${r!.url()}/porter/mcp`, call)).status).toBe(401)
  expect((await fetch(`${r!.url()}/porter/mcp`, { ...call, headers: { authorization: "Bearer guess" } })).status).toBe(401)
})
