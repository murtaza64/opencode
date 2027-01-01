import { Database } from "bun:sqlite"
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { esMail } from "../src/mail"
import { CLAUDE, CODEX, rig, say, use } from "./rig"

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
            if (ask.text.includes("PORTER")) return [shell(`${ES} mail send --editspace proj --to ${/lane (\w+)/.exec(ask.text)![1]} --kind task 'Check the server'`)]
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

test.skipIf(!r)("Porter finishes a piece of work with each kind of session over real Electric Sheep mail", async () => {
  const spaces = path.join(r!.root, "editspaces")
  const kinds = [{ lane: "fix", provider: "codex", id: "default" }, ...(CLAUDE ? [{ lane: "mend", provider: "claude-code", id: "sonnet" }] : [])]
  const lanes = kinds.map((kind) => path.join(spaces, "proj/lanes", kind.lane))
  for (const directory of [...lanes, path.join(spaces, "opencode/lanes")]) mkdirSync(directory, { recursive: true })
  for (const name of ["proj", "opencode"]) {
    const root = path.join(spaces, name)
    writeFileSync(path.join(root, "AGENTS.md"), `# Editspace: ${name}\n`)
    writeFileSync(path.join(root, ".sessionizer"), "")
    Bun.spawnSync(["git", "init", "-q", root])
    mkdirSync(path.join(root, ".jj"))
  }
  const porter = await r!.create({ title: "Front desk", agent: "front-desk" })
  const workers = await Promise.all(
    kinds.map(async (kind, index) => {
      const worker = (await r!.api("POST", `/session?directory=${encodeURIComponent(lanes[index]!)}`, { model: { providerID: kind.provider, id: kind.id }, title: kind.lane })).body
      writeFileSync(path.join(lanes[index]!, "LANE.md"), `# Lane: ${kind.lane}\nowner: ${worker.id}\nstatus: active\n`)
      return { ...kind, session: worker.id as string }
    }),
  )
  const data = path.join(r!.home, ".local/share/opencode")
  mkdirSync(path.join(data, "front-desk"), { recursive: true })
  writeFileSync(path.join(data, "front-desk/home.json"), JSON.stringify({ pid: process.pid }))
  writeFileSync(path.join(data, "front-desk/pointer.json"), JSON.stringify({ format: "front-desk-pointer/1", revision: 1, session: porter.id, directory: r!.work }))
  // es proves who Porter is against opencode's own database.
  const db = new Database(path.join(data, "opencode.db"), { create: true })
  db.exec("CREATE TABLE session_supersession(session_id TEXT, successor_id TEXT, state TEXT); CREATE TABLE session(id TEXT, time_created INTEGER, time_updated INTEGER, directory TEXT)")
  db.query("INSERT INTO session VALUES(?, ?, ?, ?)").run(porter.id, porter.time.created, Date.now() + 1e9, r!.work)
  db.close()

  const said = async (id: string) => (await r!.messages(id)).flatMap((item) => item.parts.map((part: any) => part.text ?? part.state?.output ?? part.state?.error ?? "")).join("\n")
  for (const [index, worker] of workers.entries()) {
    await r!.prompt(porter.id, `PORTER: get the server checked by lane ${worker.lane}`)
    await r!.until(async () => (await said(porter.id)).split("Told you: Checked on Staging").length === index + 2, `Porter to hear from ${worker.provider}`, 20_000).catch(async (error) => {
      console.log("PORTER\n" + (await said(porter.id)), "\nWORKER\n" + (await said(worker.session)))
      throw error
    })
    const inputs = (await r!.api("GET", `/session/${worker.session}/input?state=all`)).body.items
    expect(inputs.map((item: any) => [item.source.kind, item.source.sender, item.state])).toEqual([
      ["task", "opencode/desk", "handled"],
      ["answer", expect.stringContaining("desk"), "presented"],
    ])
  }
  // Porter answers mail all day; none of that is work to report, least of all to itself.
  expect(await said(porter.id)).not.toContain("finished")
}, 50_000)
