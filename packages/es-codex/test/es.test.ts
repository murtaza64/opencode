import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { esMail } from "../src/mail"
import { CODEX, rig, say, use } from "./rig"

// The same loop through the real `es mail` from dotfiles: ES_CODEX_TEST_ES=~/dotfiles/bin/es. Porter is a session
// here too, so the whole exchange runs on real mail, real delivery and a real Codex, in a throwaway editspace.
const ES = process.env.ES_CODEX_TEST_ES

const shell = (cmd: string) => use("exec_command", { cmd, yield_time_ms: 20_000 })
const env = (place: { home: string; root: string }) => ({
  HOME: place.home,
  PATH: process.env.PATH!,
  EDITSPACES_ROOT: path.join(place.root, "editspaces"),
  UV_CACHE_DIR: path.join(process.env.HOME!, ".cache/uv"),
})
const r =
  CODEX && ES
    ? await rig(
        (ask) => {
          const mail = /Electric Sheep mail (\S+) from (\S+) \((\w+)\)/.exec(ask.text)
          const porter = ask.text.includes("PORTER") || (!!mail && mail[2] !== "opencode/desk")
          if (porter) {
            if (ask.outputs.length) return [say(`ran: ${ask.outputs.join(" ")}`)]
            if (ask.text.includes("PORTER")) return [shell(`${ES} mail send --editspace proj --to fix --kind task 'Check the server'`)]
            if (mail?.[3] === "question") return [shell(`${ES} mail send --editspace opencode --reply-to ${mail[1]} --kind answer 'Staging'`)]
            return [say(`Told you: ${ask.text.split("\n\n")[1]}`)]
          }
          if (mail?.[3] === "task") return ask.outputs.length ? [say("waiting for Porter")] : [use("ask_porter", { text: "Staging or production?" }, "mcp__porter")]
          if (mail?.[3] === "answer") return ask.outputs.length ? [say("finished")] : [use("hand_over", { text: `Checked on ${ask.text.split("\n\n")[1]}` }, "mcp__porter")]
          return [say("ok")]
        },
        {
          config: 'approval_policy = "never"\nsandbox_mode = "danger-full-access"',
          env,
          send: (place) => (origin) => {
            const send = esMail({ bin: ES, origin })
            return async (row, args, text) => {
              const before = { ...process.env }
              Object.assign(process.env, env(place))
              const sending = send(row, args, text)
              Object.assign(process.env, before)
              return sending
            }
          },
        },
      )
    : undefined
afterAll(() => r?.stop())

test.skipIf(!r)("Porter and a Codex session finish a piece of work over real Electric Sheep mail", async () => {
  const spaces = path.join(r!.root, "editspaces")
  const lane = path.join(spaces, "proj/lanes/fix")
  for (const directory of [lane, path.join(spaces, "opencode/lanes")]) mkdirSync(directory, { recursive: true })
  for (const name of ["proj", "opencode"]) {
    const root = path.join(spaces, name)
    writeFileSync(path.join(root, "AGENTS.md"), `# Editspace: ${name}\n`)
    writeFileSync(path.join(root, ".sessionizer"), "")
    Bun.spawnSync(["git", "init", "-q", root])
    mkdirSync(path.join(root, ".jj"))
  }
  const porter = await r!.create({ title: "Front desk", agent: "front-desk" })
  const worker = (await r!.api("POST", `/session?directory=${encodeURIComponent(lane)}`, { model: { providerID: "codex", id: "default" }, title: "fix" })).body
  writeFileSync(path.join(lane, "LANE.md"), `# Lane: fix\nowner: ${worker.id}\nstatus: active\n`)
  const data = path.join(r!.home, ".local/share/opencode")
  mkdirSync(path.join(data, "front-desk"), { recursive: true })
  writeFileSync(path.join(data, "front-desk/home.json"), JSON.stringify({ pid: process.pid }))
  writeFileSync(path.join(data, "front-desk/pointer.json"), JSON.stringify({ format: "front-desk-pointer/1", revision: 1, session: porter.id, directory: r!.work }))
  // es proves who Porter is against opencode's own database.
  const db = new Database(path.join(data, "opencode.db"), { create: true })
  db.exec("CREATE TABLE session_supersession(session_id TEXT, successor_id TEXT, state TEXT); CREATE TABLE session(id TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT)")
  db.query("INSERT INTO session VALUES(?, ?, ?, ?)").run(porter.id, porter.time.created, Date.now() + 1e9, r!.work)
  db.close()

  await r!.prompt(porter.id, "PORTER: get the server checked")
  const said = async (id: string) => (await r!.messages(id)).flatMap((item) => item.parts.map((part: any) => part.text ?? part.state?.output ?? part.state?.error ?? "")).join("\n")
  await r!.until(async () => (await said(porter.id)).includes("Told you: Checked on Staging"), "Porter to hear the result", 20_000).catch(async (error) => {
    console.log("PORTER\n" + (await said(porter.id)), "\nWORKER\n" + (await said(worker.id)))
    throw error
  })
  const inputs = (await r!.api("GET", `/session/${worker.id}/input?state=all`)).body.items
  expect(inputs.map((item: any) => [item.source.kind, item.source.sender, item.state])).toEqual([
    ["task", "opencode/desk", "handled"],
    ["answer", expect.stringContaining("desk"), "presented"],
  ])
}, 50_000)
