// Press-and-talk journey hosts: the fixture Porter behind two real es gateways.
//   voice: dev's gateway (has POST /__es/voice/transcribe, real whisper.cpp on this Mac)
//   nowhisper: dev's gateway with an empty HOME, so it finds no whisper model: the route answers
//              "unavailable" and the watch falls back to its own dictation
//   old: this branch's gateway, which has no transcribe route and does not expose the pointer
// Writes $ES_IOS_RUN/porter.json: { control, voice, nowhisper, old: {origin, code}, dead }.
import { spawn } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import net from "node:net"
import { homedir, tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import http from "node:http"
import { createPorterFixture } from "./porter-fixture.mjs"
import https from "node:https"
import { createLanFront, ensureKey, PairingWindow, pairingRoutes } from "../../es-android/src/lan-front.ts"

const here = fileURLToPath(new URL(".", import.meta.url))
const out = process.env.ES_IOS_RUN ?? path.join(here, "../build/run")
await mkdir(out, { recursive: true })
const spare = () => new Promise((resolve) => { const probe = net.createServer().listen(0, "127.0.0.1", () => { const value = probe.address().port; probe.close(() => resolve(value)) }) })
const renderer = await mkdtemp(path.join(tmpdir(), "porter-gateway-"))
await writeFile(path.join(renderer, "index.html"), "<!doctype html><title>gateway</title>")
const fixture = await createPorterFixture()
const children = []
const gateway = async (gatewayTs, code, label, extra = {}) => {
  const port = await spare()
  const child = spawn("bun", [gatewayTs, "--port", String(port), "--root", renderer, "--code-file", path.join(renderer, `${label}-code`)], {
    cwd: path.dirname(path.dirname(gatewayTs)),
    env: { ...process.env, OPENCODE_URL: fixture.url, ES_DASHBOARD_URL: fixture.url, ES_REMOTE_PAIRING_CODE: code, OPENCODE_SERVER_PASSWORD: "", ES_HOST_ID: "ygnium", ES_HOST_LABEL: "Ygnium", ...extra },
    stdio: ["ignore", "pipe", "inherit"],
  })
  children.push(child)
  await new Promise((resolve, reject) => {
    child.once("exit", (status) => reject(new Error(`${label} gateway exited ${status}`)))
    child.stdout.on("data", (chunk) => { if (String(chunk).includes("Editspace gateway")) resolve() })
  })
  return { origin: `http://127.0.0.1:${port}`, code }
}
// Spoken test clips (macOS say + afconvert, both built in): the watch records 16 kHz mono AAC.
const clips = path.join(out, "clips")
await mkdir(clips, { recursive: true })
const run = (cmd, args) => new Promise((resolve, reject) => spawn(cmd, args, { stdio: "inherit" }).once("exit", (c) => (c === 0 ? resolve() : reject(new Error(`${cmd} ${c}`)))))
for (const [name, words] of [["ask", "Is the nightly build green?"], ["late", "Summarize what the agents did overnight."]]) {
  await run("/usr/bin/say", ["-o", path.join(clips, `${name}.wav`), "--data-format=LEI16@16000", words])
  await run("/usr/bin/afconvert", ["-f", "m4af", "-d", "aac", "-b", "24000", path.join(clips, `${name}.wav`), path.join(clips, `${name}.m4a`)])
}
const devGateway = process.env.ES_DEV_GATEWAY ?? path.join(homedir(), "opencode/packages/es-android/src/gateway.ts")
const voice = await gateway(devGateway, "VOICE-PAIR3-CODE4-ONLY5", "voice")
const emptyHome = await mkdtemp(path.join(tmpdir(), "porter-nowhisper-home-"))
const nowhisper = await gateway(devGateway, "NOWHI-PAIR3-CODE4-ONLY5", "nowhisper", { HOME: emptyHome, BUN_INSTALL_CACHE_DIR: path.join(homedir(), ".bun/install/cache") })
const old = await gateway(path.join(here, "../../es-android/src/gateway.ts"), "OLDGW-PAIR3-CODE4-ONLY5", "old")
const dead = `http://127.0.0.1:${await spare()}`

// ---- One host, two routes (LAN first, Cloudflare fallback), all on loopback ----
// routed: dev gateway with the public origin a Cloudflare hostname would give it, real host id.
const PUBLIC = "https://sheep-test.invalid"
const routed = await gateway(devGateway, "ROUTE-PAIR3-CODE4-ONLY5", "routed", { ES_GATEWAY_PUBLIC_ORIGIN: PUBLIC })
const routes = { lan: "up", cf: "up", lanDelayMs: 0 }
const seen = { lan: [], impostor: [], cf: [] }
const note = (where, req) => seen[where].push({ method: req.method, path: req.url.split("?")[0], cookie: !!req.headers.cookie, token: !!req.headers["cf-access-client-id"] || !!req.headers["cf-access-client-secret"] })
// LAN front: its own key, pinned by the phone.
const lanKeys = ensureKey(await mkdtemp(path.join(tmpdir(), "porter-lan-")), ["127.0.0.1"])
let lanPort = await spare()
// Pairing as on the Mac: a one-time code window; the gateway's long-code pairing is blocked.
const pairing = new PairingWindow()
const pairHandle = pairingRoutes({ window: pairing, pin: lanKeys.pin, lanOrigin: () => `https://127.0.0.1:${lanPort}`, upstream: routed.origin, gatewayCode: () => routed.code })
const lanFront = () => createLanFront({ upstream: routed.origin, key: lanKeys.key, cert: lanKeys.cert, ownOrigins: () => [`https://127.0.0.1:${lanPort}`], handle: pairHandle,
  mode: (req) => (routes.lan.startsWith("drop") && !req.url.startsWith("/__es/health") ? routes.lan : "up"),
  onRequest: (req) => {
    note("lan", req)
    if (!routes.lan.startsWith("drop") || req.url.startsWith("/__es/health")) return
    // A drop is the route being lost: Cloudflare goes too if asked, and the front closes soon after.
    if (routes.after === "cf-down") void setCf("down")
    setTimeout(() => void setLan("down"), 1000)
  } })
let front = lanFront()
await front.listen(lanPort, "127.0.0.1")
const setLan = async (mode) => {
  routes.lan = mode
  if (mode === "down" && front.server.listening) await front.close()
  if (mode !== "down" && !front.server.listening) { front = lanFront(); await front.listen(lanPort, "127.0.0.1") }
}
// Impostor: same address shape, another key (someone else's network answering the LAN name).
const impostorKeys = ensureKey(await mkdtemp(path.join(tmpdir(), "porter-impostor-")), ["127.0.0.1"])
// The impostor relays a pairing proof to the real front (a man in the middle with its own key).
const relay = (req, res) => {
  if (!req.url.startsWith("/__es/device-pair")) return false
  const chunks = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", () => {
    const up = https.request({ host: "127.0.0.1", port: lanPort, method: "POST", path: "/__es/device-pair", headers: { "content-type": "application/json" }, rejectUnauthorized: false }, (answer) => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res) })
    up.on("error", () => { res.writeHead(502); res.end() })
    up.end(Buffer.concat(chunks))
  })
  return true
}
const impostor = createLanFront({ upstream: routed.origin, key: impostorKeys.key, cert: impostorKeys.cert, ownOrigins: () => [], onRequest: (req) => note("impostor", req), handle: relay })
const impostorPort = await impostor.listen(0, "127.0.0.1")
// Blackhole: accepts TCP and never answers (LAN address taken by a silent device, or Wi-Fi gone).
const holes = new Set()
const blackhole = net.createServer((s) => { holes.add(s); s.on("close", () => holes.delete(s)); s.on("error", () => {}) })
await new Promise((r) => blackhole.listen(0, "127.0.0.1", r))
// Fake Cloudflare Access + oc-gate on loopback: service token checked at the edge, then dropped;
// Host set to the gateway, Origin of this hostname rewritten to the public origin (what the real
// edge would carry). Without the token: 302 to the Access login, as Access does.
const TOKEN = { id: "test-client.access", secret: "test-secret-not-real" }
const cf = http.createServer((req, res) => {
  note("cf", req)
  if (req.headers["cf-access-client-id"] !== TOKEN.id || req.headers["cf-access-client-secret"] !== TOKEN.secret) {
    res.writeHead(302, { location: "https://test.cloudflareaccess.com/cdn-cgi/access/login/sheep-test.invalid" }); return res.end()
  }
  const headers = { ...req.headers }
  for (const k of Object.keys(headers)) if (k.startsWith("cf-") || k.startsWith("x-forwarded-") || k === "connection") delete headers[k]
  headers.host = new URL(routed.origin).host
  if (headers.origin === cfOrigin) headers.origin = PUBLIC
  const up = http.request(`${routed.origin}${req.url}`, { method: req.method, headers }, (answer) => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res) })
  up.on("error", () => { res.writeHead(502); res.end() })
  req.pipe(up)
})
await new Promise((r) => cf.listen(0, "127.0.0.1", r))
const cfPort = cf.address().port
const cfOrigin = `http://127.0.0.1:${cfPort}`
// Down = unreachable (phone offline, DNS gone, tunnel not connected): connections are refused.
const cfSockets = new Set()
cf.on("connection", (s) => { cfSockets.add(s); s.on("close", () => cfSockets.delete(s)) })
const setCf = async (mode) => {
  routes.cf = mode
  if (mode === "down" && cf.listening) { for (const s of cfSockets) s.destroy(); await new Promise((r) => cf.close(r)) }
  if (mode === "up" && !cf.listening) await new Promise((r) => cf.listen(cfPort, "127.0.0.1", r))
}
// Route control for the tests.
const ctl = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c)
  if (req.method === "POST") {
    const b = JSON.parse(Buffer.concat(chunks).toString() || "{}")
    if (b.reset) { for (const k of Object.keys(seen)) seen[k] = []; routes.after = undefined }
    if (b.openPairing) { const { code } = pairing.open(); res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ code })) }
    if (b.closePairing) pairing.close()
    if (b.after !== undefined) routes.after = b.after
    if (b.cf) await setCf(b.cf)
    if (b.lan) await setLan(b.lan)
  }
  res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ routes, seen }))
})
await new Promise((r) => ctl.listen(0, "127.0.0.1", r))
// Bonjour, as the Mac does during a pairing window (the test front on loopback).
const advert = spawn("/usr/bin/dns-sd", ["-R", "Electric Sheep on Ygnium (test)", "_esheep._tcp", "local", String(lanPort), "host=ygnium", "label=Ygnium (test)", `lan=https://127.0.0.1:${lanPort}`], { stdio: "ignore" })
children.push(advert)
const link = (lan, pin) => `sheep://pair?host=ygnium&lan=${encodeURIComponent(lan)}&pin=${encodeURIComponent(pin)}&cf=${encodeURIComponent(cfOrigin)}`
const host = {
  id: "ygnium", code: routed.code, control: `http://127.0.0.1:${ctl.address().port}`, token: TOKEN, public: PUBLIC,
  lan: `https://127.0.0.1:${lanPort}`, pin: lanKeys.pin, impostor: `https://127.0.0.1:${impostorPort}`, blackhole: `https://127.0.0.1:${blackhole.address().port}`, cf: cfOrigin,
  link: link(`https://127.0.0.1:${lanPort}`, lanKeys.pin),
}
await writeFile(path.join(out, "porter.json"), JSON.stringify({ control: `${fixture.url}/__control`, voice, nowhisper, old, dead, clips, host }))
console.info(`ready voice=${voice.origin} nowhisper=${nowhisper.origin} old=${old.origin}`)
const stop = () => { for (const c of children) c.kill(); process.exit(0) }
process.on("SIGTERM", stop); process.on("SIGINT", stop)
