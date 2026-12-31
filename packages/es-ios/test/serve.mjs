// Serves the Android Desk fixture (two hosts: laptop-shaped and Mini-shaped) behind real es
// gateways for the iOS simulator journey. Writes {origin, code, miniOrigin, miniCode} to
// $ES_IOS_RUN/endpoints.json and mirrors every fixture write to $ES_IOS_RUN/writes.json.
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import net from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createFixture, fixture } from "../../es-android-native/test/fixture.mjs"

const here = fileURLToPath(new URL(".", import.meta.url))
const out = process.env.ES_IOS_RUN ?? path.join(here, "../build/run")
await mkdir(out, { recursive: true })
const spare = () => new Promise((resolve) => { const probe = net.createServer().listen(0, "127.0.0.1", () => { const value = probe.address().port; probe.close(() => resolve(value)) }) })
const renderer = await mkdtemp(path.join(tmpdir(), "sheep-gateway-"))
await writeFile(path.join(renderer, "index.html"), "<!doctype html><title>gateway</title>")
const gatewayTs = path.join(here, "../../es-android/src/gateway.ts")
const children = []
const gateway = async (shape, code) => {
  const server = await createFixture({ shape })
  const port = await spare()
  const child = spawn("bun", [gatewayTs, "--port", String(port), "--root", renderer], {
    cwd: path.dirname(path.dirname(gatewayTs)),
    env: { ...process.env, OPENCODE_URL: server.url, ES_DASHBOARD_URL: server.url, ES_REMOTE_PAIRING_CODE: code, OPENCODE_SERVER_PASSWORD: "" },
    stdio: ["ignore", "pipe", "inherit"],
  })
  children.push(child)
  await new Promise((resolve, reject) => {
    child.once("exit", (status) => reject(new Error(`${shape} gateway exited ${status}`)))
    child.stdout.on("data", (chunk) => { if (String(chunk).includes("Editspace gateway")) resolve() })
  })
  return `http://127.0.0.1:${port}`
}
const code = "IOSS2-PAIR3-CODE4-ONLY5", miniCode = "MINI2-PAIR3-CODE4-ONLY5"
const origin = await gateway("default", code)
const miniOrigin = await gateway("mini", miniCode)
await writeFile(path.join(out, "endpoints.json"), JSON.stringify({ origin, code, miniOrigin, miniCode }))
let last = -1
setInterval(() => { if (fixture.writes.length !== last) { last = fixture.writes.length; writeFile(path.join(out, "writes.json"), JSON.stringify(fixture.writes)) } }, 250)
writeFile(path.join(out, "writes.json"), "[]")
console.info(`ready ${origin} ${miniOrigin}`)
const stop = () => { for (const c of children) c.kill(); process.exit(0) }
process.on("SIGTERM", stop); process.on("SIGINT", stop)
