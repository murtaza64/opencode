import { chmodSync, rmSync } from "node:fs"
import { spawn } from "node:child_process"
import { createServer, type Socket } from "node:net"

// One small process per open Claude Code session. Claude Code talks over its own stdin and stdout, so whoever holds
// those pipes must live as long as the turn does. This does, and the service comes and goes on the socket: what Claude
// says meanwhile waits here, and what the service has read is forgotten.
//
// To the service, one JSON value per line: {n, line} from Claude, {exit, error} at the end.
// From the service: {ack: n}, {in: line} for Claude, {end: true} to close the session.

type In = { ack?: number; in?: unknown; end?: boolean }
type ControlLine = { type?: string; request_id?: string; request?: { subtype?: string }; response?: { request_id?: string } }

/** A session nobody has come back for in this long is closed. */
const ABANDONED = 12 * 60 * 60_000

export const splitLines = (each: (line: string) => void) => {
  const decoder = new TextDecoder()
  const rest = { text: "" }
  return (chunk: Uint8Array) => {
    const lines = (rest.text + decoder.decode(chunk, { stream: true })).split("\n")
    rest.text = lines.pop()!
    for (const line of lines) if (line.trim()) each(line)
  }
}

export const hold = (socket: string, command: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => {
  const claude = spawn(command[0]!, command.slice(1), { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] })
  const waiting: { n: number; line: string }[] = []
  /** Permission requests without an answer: a service that restarted asks the person again. */
  const asks = new Map<string, { n: number; line: string }>()
  const now: { client?: Socket; n: number; error: string; exit?: string; ending?: boolean; lonely?: Timer } = { n: 0, error: "" }
  const write = (value: string) => void (now.client?.writable && now.client.write(`${value}\n`))
  const framed = (entry: { n: number; line: string }) => `{"n":${entry.n},"line":${entry.line}}`
  const leave = () => {
    rmSync(socket, { force: true })
    process.exit(0)
  }
  const lonely = () => {
    clearTimeout(now.lonely)
    now.lonely = setTimeout(() => {
      now.ending = true
      if (now.exit) leave()
      claude.stdin.end()
    }, ABANDONED)
  }

  claude.stdout.on(
    "data",
    splitLines((line) => {
      const entry = { n: ++now.n, line }
      waiting.push(entry)
      if (line.includes('"control_')) {
        const message = JSON.parse(line) as ControlLine
        if (message.type === "control_request" && message.request_id) asks.set(message.request_id, entry)
        if (message.type === "control_cancel_request" && message.request_id) asks.delete(message.request_id)
      }
      write(framed(entry))
    }),
  )
  claude.stderr.on("data", (chunk: Buffer) => (now.error = (now.error + chunk.toString()).slice(-4_000)))
  claude.stdin.on("error", () => undefined)
  const over = (reason: string) => {
    if (now.exit) return
    now.exit = JSON.stringify({ exit: reason, error: now.error.trim() })
    write(now.exit)
    // Kept for the next service to read, unless this one is here or asked for the end.
    if (now.client) setTimeout(leave, 1_000)
    else if (now.ending) leave()
  }
  claude.on("error", (error) => over(error.message))
  claude.on("close", (code, signal) => over(signal ?? String(code)))

  rmSync(socket, { force: true })
  const server = createServer((client) => {
    now.client?.destroy()
    now.client = client
    clearTimeout(now.lonely)
    client.on("error", () => undefined)
    client.on("close", () => {
      if (now.client !== client) return
      now.client = undefined
      if (now.exit) leave()
      lonely()
    })
    client.on(
      "data",
      splitLines((line) => {
        const message = JSON.parse(line) as In
        if (message.ack !== undefined) while (waiting.length && waiting[0]!.n <= message.ack) waiting.shift()
        if (message.in !== undefined) {
          const answered = (message.in as ControlLine).response?.request_id
          if (answered) asks.delete(answered)
          claude.stdin.write(`${JSON.stringify(message.in)}\n`)
        }
        if (!message.end) return
        now.ending = true
        claude.stdin.end()
        // It finishes its turn first, unless it is stuck in one.
        setTimeout(() => claude.kill("SIGTERM"), 10_000).unref()
        if (now.exit) leave()
      }),
    )
    for (const entry of [...[...asks.values()].filter((ask) => !waiting.includes(ask)), ...waiting]) write(framed(entry))
    if (now.exit) {
      write(now.exit)
      setTimeout(leave, 1_000)
    }
  })
  server.listen(socket, () => chmodSync(socket, 0o600))
  lonely()
  // The service decides when the session ends, not a closed terminal.
  process.on("SIGHUP", () => undefined)
  process.on("SIGTERM", () => {
    claude.kill("SIGTERM")
    leave()
  })
}
