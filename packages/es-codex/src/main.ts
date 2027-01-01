#!/usr/bin/env bun
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import path from "node:path"
import { spawn, spawnSync } from "node:child_process"
import { open } from "./store"
import { esMail } from "./mail"
import { serve } from "./serve"

const state = process.env.ES_CODEX_STATE ?? path.join(homedir(), ".local/share/es-codex")
const socket = process.env.ES_CODEX_SOCKET ?? path.join(state, "codex.sock")
const database = path.join(state, "sessions.db")
const codex = process.env.ES_CODEX_BIN ?? "codex"
const pidfile = path.join(state, "codex.pid")
const HELP = `es-codex serve            run the session API with Codex in it
es-codex open [session]   join a session in this terminal (newest when none is named)
es-codex list             the Codex sessions this Mac has
es-codex stop             stop the Codex program behind them (the service starts it again when needed)`

const command = process.argv[2]
if (command === "serve") {
  const upstream = new URL(process.env.ES_CODEX_UPSTREAM ?? "http://127.0.0.1:4096")
  if (upstream.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(upstream.hostname)) throw new Error("ES_CODEX_UPSTREAM must be a loopback http address")
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const running = serve({
    port: Number(process.env.ES_CODEX_PORT ?? 4098),
    upstream: upstream.origin,
    database,
    socket,
    // Its own process group: restarting this service leaves running Codex turns alone, and it picks them up again.
    launch: () => {
      rmSync(socket, { force: true })
      const log = openSync(path.join(state, "codex.log"), "a", 0o600)
      const child = spawn(codex, ["app-server", "--listen", `unix://${socket}`], { detached: true, stdio: ["ignore", log, log], cwd: homedir() })
      child.on("error", (error) => console.error(`codex did not start: ${error.message}`))
      child.unref()
      if (child.pid) writeFileSync(pidfile, String(child.pid), { mode: 0o600 })
    },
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
    if (!row) throw new Error("No such Codex session on this Mac")
    const child = Bun.spawn([codex, "resume", row.thread!, "--remote", `unix://${socket}`], { cwd: row.info.directory, stdio: ["inherit", "inherit", "inherit"] })
    process.exit(await child.exited)
  }
}
if (command === "stop" && existsSync(pidfile)) {
  const pid = Number(readFileSync(pidfile, "utf8"))
  // The number may belong to another program by now.
  if (spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout.includes(socket)) process.kill(pid, "SIGTERM")
  rmSync(pidfile, { force: true })
}
if (!command || !["serve", "list", "open", "stop"].includes(command)) console.log(HELP)
