#!/usr/bin/env bun
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { connect } from "node:net"
import { homedir } from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { open } from "./store"
import { esMail } from "./mail"
import { holders } from "./claude"
import { hold } from "./hold"
import { serve } from "./serve"

const state = process.env.ES_CODEX_STATE ?? path.join(homedir(), ".local/share/es-codex")
const socket = process.env.ES_CODEX_SOCKET ?? path.join(state, "codex.sock")
const database = path.join(state, "sessions.db")
const codex = process.env.ES_CODEX_BIN ?? "codex"
const claude = process.env.ES_CLAUDE_BIN ?? "claude"
/** Short: a socket path has little room. */
const claudeState = path.join(state, "claude")
const port = Number(process.env.ES_CODEX_PORT ?? 4098)
const pidfile = path.join(state, "codex.pid")
/** Its own process group: restarting this service leaves running Codex turns alone, and it picks them up again. */
const startCodex = () => {
  rmSync(socket, { force: true })
  const log = openSync(path.join(state, "codex.log"), "a", 0o600)
  const child = spawn(codex, ["app-server", "--listen", `unix://${socket}`], { detached: true, stdio: ["ignore", log, log], cwd: homedir() })
  child.on("error", (error) => console.error(`codex did not start: ${error.message}`))
  child.unref()
  if (child.pid) writeFileSync(pidfile, String(child.pid), { mode: 0o600 })
}
const HELP = `es-codex serve            run the session API with Codex and Claude Code in it
es-codex open [session]   open a session in this terminal (newest when none is named)
es-codex list             the Codex and Claude Code sessions this Mac has
es-codex stop             stop the programs behind them (the service starts them again when needed)`

const command = process.argv[2]
if (command === "serve") {
  const upstream = new URL(process.env.ES_CODEX_UPSTREAM ?? "http://127.0.0.1:4096")
  if (upstream.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(upstream.hostname)) throw new Error("ES_CODEX_UPSTREAM must be a loopback http address")
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const running = serve({
    port,
    upstream: upstream.origin,
    database,
    codex: { socket, launch: startCodex },
    claude: { state: claudeState, hold: holders({ claude, self: Bun.main.startsWith("/$bunfs") ? [process.execPath] : [process.execPath, Bun.main] }) },
    send: (origin) => esMail({ bin: process.env.ES_BIN ?? "es", origin }),
    desk: process.env.ES_FRONTDESK_EDITSPACE ?? "opencode",
  })
  console.log(`es-codex on ${running.origin}, in front of ${upstream.origin}`)
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void running.stop().then(() => process.exit(0)))
}
if (command === "list" || command === "open") {
  const rows = open(database)
    .all()
    .filter((row) => row.thread)
    .toSorted((a, b) => b.info.time.updated - a.info.time.updated)
  if (command === "list") for (const row of rows) console.log(`${row.info.id}  ${row.info.title}  ${row.info.directory}`)
  if (command === "open") {
    const row = process.argv[3] ? rows.find((item) => item.info.id === process.argv[3]) : rows[0]
    if (!row) throw new Error("No such session on this Mac")
    if (row.info.model?.providerID === "claude-code") {
      // Claude Code keeps a conversation for one program at a time: Electric Sheep lets go until this exits.
      const lend = async (pid: number) => {
        const answer = await fetch(`http://127.0.0.1:${port}/es-codex/terminal/${row.info.id}`, { method: "POST", body: JSON.stringify({ pid }) })
        if (!answer.ok) throw new Error(((await answer.json()) as { message: string }).message)
      }
      await lend(process.pid)
      process.on("SIGINT", () => undefined)
      const child = Bun.spawn([claude, "--resume", row.thread!], { cwd: row.info.directory, stdio: ["inherit", "inherit", "inherit"] })
      const code = await child.exited
      await lend(0)
      process.exit(code)
    }
    const child = Bun.spawn([codex, "resume", row.thread!, "--remote", `unix://${socket}`], { cwd: row.info.directory, stdio: ["inherit", "inherit", "inherit"] })
    process.exit(await child.exited)
  }
}
if (command === "hold") hold(process.argv[3]!, process.argv.slice(4), { cwd: process.cwd(), env: process.env })
if (command === "stop" && existsSync(claudeState))
  for (const file of readdirSync(claudeState).filter((name) => name.endsWith(".sock"))) connect(path.join(claudeState, file)).on("error", () => undefined).end('{"end":true}\n')
if (command === "stop" && existsSync(pidfile)) {
  const pid = Number(readFileSync(pidfile, "utf8"))
  // The number may belong to another program by now.
  if (spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes(socket)) process.kill(pid, "SIGTERM")
  rmSync(pidfile, { force: true })
}
if (!command || !["serve", "list", "open", "stop", "hold"].includes(command)) console.log(HELP)
