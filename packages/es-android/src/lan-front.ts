// LAN front for the paired-phone gateway: the gateway itself stays on loopback (pairing.ts refuses
// LAN binds and that stays true); this small TLS server, with its own key, forwards to it.
//
//   phone ──https (pinned self-signed cert)──▶ lan-front (the Mac's LAN address, any network)
//         ──http──▶ gateway on 127.0.0.1 (pairing cookie, Host/Origin rules unchanged)
//
// - The key is generated once (EC P-256, /usr/bin/openssl), kept 0600 in --state, and its
//   certificate's SHA-256 is the pin the phone stores at pairing. A front with another key is
//   refused by the phone during the TLS handshake, before any cookie or token is sent.
// - It listens on every LAN interface's private IPv4 (never a VPN, never a public or wildcard
//   address), re-checked every 10 s, so a paired phone finds it at <name>.local on whatever network
//   the two share. --home-router limits it to one router's network again; --listen 127.0.0.1 is for
//   tests. Unpaired devices get /__es/health and /__es/device-pair, nothing else (the gateway's own
//   long-code /__es/pair is not reachable from the LAN).
// - Pairing (sheep-pair): a window of 10 min with a one-time 10-character code and 5 tries, opened
//   from this Mac only (loopback admin port + owner-only token). While it is open the Mac
//   advertises _esheep._tcp over Bonjour (dns-sd). The phone proves the code bound to the
//   certificate it saw: HMAC(code, "sheep-pair-1|<pin>|<device>"), so a relay with another key
//   fails. On success the front pairs with the gateway itself and hands the phone its cookie.
// - Host is rewritten to the gateway's own host. Origin is rewritten only when it is one of this
//   front's own origins; any other Origin passes through untouched, so the gateway refuses it.
// - Hop-by-hop, X-Forwarded-*, Forwarded, Tailscale and Cloudflare Access headers are dropped: the
//   Access token never rides the LAN route, and the front adds nothing a client could spoof.
// - Bodies stream both ways (server-sent events, voice uploads).
//
// Find the home router's MAC: bun src/lan-front.ts --show-routers
// Usage: bun src/lan-front.ts --upstream http://127.0.0.1:47120 --state ~/.local/state/editspace/lan-front
//          [--port 47143] [--home-router aa:bb:cc:dd:ee:ff] [--listen 127.0.0.1] [--name ygnium.local]
// Prints one JSON line: { pin, port, listening, origins }.
//   bun src/lan-front.ts --open-pairing   asks the running front for a window; prints { code, link, expires }
import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual, X509Certificate } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, chmodSync, writeFileSync } from "node:fs"
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http"
import https from "node:https"
import type { Socket } from "node:net"
import { hostname, networkInterfaces } from "node:os"
import path from "node:path"

const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"])
const DROP = (name: string) =>
  HOP.has(name) ||
  name.startsWith("x-forwarded-") ||
  name === "forwarded" ||
  name === "x-real-ip" ||
  name.startsWith("tailscale-") ||
  name.startsWith("cf-access-") ||
  name === "cf-authorization" ||
  name === "cf-connecting-ip"

export function forwardHeaders(input: IncomingHttpHeaders, upstream: URL, ownOrigins: string[]) {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(input)) {
    if (value === undefined || DROP(name.toLowerCase())) continue
    out[name] = value
  }
  out.host = upstream.host
  const origin = typeof input.origin === "string" ? input.origin.replace(/\/+$/, "").toLowerCase() : undefined
  if (origin && ownOrigins.includes(origin)) out.origin = upstream.origin
  return out
}

export function responseHeaders(input: IncomingHttpHeaders) {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(input)) if (value !== undefined && !HOP.has(name.toLowerCase())) out[name] = value
  return out
}

/** Which address to listen on, or null to stay closed. Pure, for the unit test. */
export function decideBind(input: { explicit?: string; homeRouter?: string; routerMac?: string; interfaceAddress?: string }) {
  if (input.explicit) return allowedListen(input.explicit) ? input.explicit : null
  if (!input.homeRouter || !input.routerMac || !input.interfaceAddress) return null
  if (normalizeMac(input.homeRouter) !== normalizeMac(input.routerMac)) return null
  return allowedListen(input.interfaceAddress) ? input.interfaceAddress : null
}

export function allowedListen(address: string) {
  if (address === "127.0.0.1" || address === "::1") return true
  const p = address.split(".").map(Number)
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  return p[0] === 10 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168)
}

export const normalizeMac = (mac: string) =>
  mac
    .toLowerCase()
    .split(":")
    .map((part) => part.padStart(2, "0"))
    .join(":")

/** The MAC inside an EUI-64 IPv6 interface id (fe80::21d:aaff:fee2:ff88 → 00:1d:aa:e2:ff:88), or undefined. */
export function macFromEui64(address: string) {
  const bare = address.split("%")[0].toLowerCase()
  const groups = bare.split("::").length === 2
    ? (() => { const [a, b] = bare.split("::"); const left = a ? a.split(":") : []; const right = b ? b.split(":") : []; return [...left, ...Array(8 - left.length - right.length).fill("0"), ...right] })()
    : bare.split(":")
  if (groups.length !== 8) return undefined
  const id = groups.slice(4).map((g) => g.padStart(4, "0")).join("")
  if (id.slice(6, 10) !== "fffe") return undefined
  const bytes = [id.slice(0, 2), id.slice(2, 4), id.slice(4, 6), id.slice(10, 12), id.slice(12, 14), id.slice(14, 16)]
  bytes[0] = (parseInt(bytes[0], 16) ^ 0x02).toString(16).padStart(2, "0")
  return bytes.join(":")
}

/** Router link-locals per interface from `ndp -rn` lines ("fe80::…%en0 if=en0, flags=…"). */
export function parseNdpRouters(text: string) {
  const out: Record<string, string[]> = {}
  for (const line of text.split("\n")) {
    const m = /^(fe80::[0-9a-f:]*)%(\S+)\s+if=(\S+?),/i.exec(line.trim())
    if (m) (out[m[3]] ??= []).push(m[1])
  }
  return out
}

const run = (cmd: string, args: string[]) => {
  try { return execFileSync(cmd, args, { encoding: "utf8", timeout: 2000 }) } catch { return "" }
}

/**
 * Every LAN interface with a private IPv4 address and the MACs of its routers. Not the default
 * route: a VPN can own that while the home network is still on Wi-Fi. A router's MAC comes from the
 * ARP table when macOS shows it, else from its EUI-64 IPv6 link-local in the default-router list.
 */
export type LanInterface = { iface: string; interfaceAddress: string; routerMacs: string[]; linkLocal?: string }
export function lanInterfaces(): LanInterface[] {
  const ndp = parseNdpRouters(run("/usr/sbin/ndp", ["-rn"]))
  const out: LanInterface[] = []
  for (const [iface, addrs] of Object.entries(networkInterfaces())) {
    if (/^(lo|utun|bridge|awdl|llw|anpi|gif|stf|ap)/.test(iface)) continue
    const v4 = addrs?.find((a) => a.family === "IPv4" && !a.internal && allowedListen(a.address))
    if (!v4) continue
    const macs = new Set<string>()
    const router = run("/usr/sbin/ipconfig", ["getoption", iface, "router"]).trim()
    if (router) {
      const arp = /\sat\s+([0-9a-f:]+)\s/i.exec(run("/usr/sbin/arp", ["-n", router]))?.[1]
      if (arp) macs.add(normalizeMac(arp))
    }
    for (const ll of ndp[iface] ?? []) { const mac = macFromEui64(ll); if (mac) macs.add(normalizeMac(mac)) }
    // ygnium.local also resolves to this interface's IPv6 link-local, which iOS tries first.
    const ll = addrs?.find((a) => a.family === "IPv6" && !a.internal && /^fe80:/i.test(a.address))
    out.push({ iface, interfaceAddress: v4.address, routerMacs: [...macs], linkLocal: ll ? `${ll.address.split("%")[0]}%${iface}` : undefined })
  }
  return out
}

/** The address to listen on: the first LAN interface whose router is the home router, else null. */
export function homeAddress(homeRouter: string | undefined, lans = lanInterfaces()) {
  for (const lan of lans) for (const routerMac of lan.routerMacs) {
    const bind = decideBind({ homeRouter, routerMac, interfaceAddress: lan.interfaceAddress })
    if (bind) return bind
  }
  return null
}

/** Key and certificate, generated once; returns PEMs and the pin (base64 SHA-256 of the DER). */
export function ensureKey(state: string, names: string[]) {
  mkdirSync(state, { recursive: true, mode: 0o700 })
  const key = path.join(state, "key.pem")
  const cert = path.join(state, "cert.pem")
  if (!existsSync(key) || !existsSync(cert)) {
    const dns = names.filter((n) => !/^[\d.]+$/.test(n) && n !== "::1")
    const ips = names.filter((n) => /^[\d.]+$/.test(n))
    const san = [...dns.map((n) => `DNS:${n}`), ...ips.map((n) => `IP:${n}`)].join(",") || "DNS:localhost"
    execFileSync("/usr/bin/openssl", ["ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", key], { stdio: "ignore" })
    chmodSync(key, 0o600)
    execFileSync("/usr/bin/openssl", ["req", "-new", "-x509", "-key", key, "-out", cert, "-days", "3650", "-subj", "/CN=editspace-lan-front", "-addext", `subjectAltName=${san}`], { stdio: "ignore" })
    chmodSync(cert, 0o600)
  }
  const certPem = readFileSync(cert, "utf8")
  const pin = createHash("sha256").update(new X509Certificate(certPem).raw).digest("base64")
  return { key: readFileSync(key, "utf8"), cert: certPem, pin }
}

/** Test hook: what to do with a request instead of an ordinary forward. */
export type Mode = "up" | "drop-before-forward" | "drop-after-forward"

export function createLanFront(options: { upstream: string; key: string; cert: string; ownOrigins: () => string[]; mode?: (req: IncomingMessage) => Mode; onRequest?: (req: IncomingMessage) => void; handle?: (req: IncomingMessage, res: ServerResponse) => boolean }) {
  const upstream = new URL(options.upstream)
  const sockets = new Set<Socket>()
  const server = https.createServer({ key: options.key, cert: options.cert }, (req: IncomingMessage, res: ServerResponse) => {
    options.onRequest?.(req)
    if (options.handle?.(req, res)) return
    const mode = options.mode?.(req) ?? "up"
    if (mode === "drop-before-forward") {
      // Read the whole request, then lose the connection: the gateway never saw it.
      req.resume()
      req.on("end", () => req.socket.destroy())
      return
    }
    const forward = http.request(
      { host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: forwardHeaders(req.headers, upstream, options.ownOrigins()) },
      (answer) => {
        if (mode === "drop-after-forward") {
          // The gateway has answered (and admitted the request); the phone never hears it.
          answer.resume()
          req.socket.destroy()
          return
        }
        res.writeHead(answer.statusCode ?? 502, responseHeaders(answer.headers))
        answer.pipe(res)
        res.on("close", () => answer.destroy())
      },
    )
    forward.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" })
      res.end("Gateway unavailable")
    })
    req.pipe(forward)
  })
  // Keep idle connections longer than the phone does, so a reused connection isn't closed under it.
  server.keepAliveTimeout = 120_000
  server.headersTimeout = 125_000
  server.on("connection", (s: Socket) => {
    sockets.add(s)
    s.on("close", () => sockets.delete(s))
  })
  return {
    server,
    listen: (port: number, address: string) => new Promise<number>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, address, () => resolve((server.address() as { port: number }).port))
    }),
    close: () => new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy()
      if (!server.listening) return resolve()
      server.close(() => resolve())
    }),
  }
}


// ---- pairing ----

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789" // no 0/O/1/I
export const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "")
export function newPairCode() {
  const raw = Array.from({ length: 10 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("")
  return `${raw.slice(0, 5)}-${raw.slice(5)}`
}
/** What the phone sends: the code, bound to the certificate it saw and to its device id. */
export function pairProof(code: string, pin: string, device: string) {
  return createHmac("sha256", normalizeCode(code)).update(`sheep-pair-1|${pin}|${device}`).digest("base64")
}

export const WINDOW_MS = 10 * 60_000
export const WINDOW_TRIES = 5

/** One pairing window at a time: a one-time code, a deadline and a try budget. */
export class PairingWindow {
  private code: string | null = null
  private until = 0
  private tries = 0
  private now: () => number
  constructor(now: () => number = Date.now) { this.now = now }
  open() {
    this.code = newPairCode()
    this.until = this.now() + WINDOW_MS
    this.tries = WINDOW_TRIES
    return { code: this.code, expires: this.until }
  }
  get isOpen() { return !!this.code && this.now() < this.until && this.tries > 0 }
  close() { this.code = null }
  /** "ok" (and the window closes: one device per code), "closed", or "wrong" (a try spent). */
  check(proof: string, pin: string, device: string): "ok" | "closed" | "wrong" {
    if (!this.isOpen || !this.code) { this.close(); return "closed" }
    const want = Buffer.from(pairProof(this.code, pin, device))
    const got = Buffer.from(proof)
    if (got.length === want.length && timingSafeEqual(got, want)) { this.close(); return "ok" }
    this.tries -= 1
    if (this.tries <= 0) this.close()
    return "wrong"
  }
}

const readBody = (req: IncomingMessage, limit = 4096) => new Promise<string>((resolve, reject) => {
  let body = ""
  req.on("data", (c) => { body += c; if (body.length > limit) { reject(new Error("too large")); req.destroy() } })
  req.on("end", () => resolve(body))
  req.on("error", reject)
})
const send = (res: ServerResponse, status: number, value: unknown, headers: Record<string, string | string[]> = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers })
  res.end(JSON.stringify(value))
}

/** Pairs with the loopback gateway using its long code (owner-only file) and returns its cookie pair. */
export async function gatewayCookie(upstream: string, code: string) {
  const res = await fetch(`${upstream}/__es/pair`, { method: "POST", redirect: "manual", headers: { origin: upstream, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code: code.trim() }) })
  const cookie = (res.headers.getSetCookie?.() ?? [res.headers.get("set-cookie") ?? ""]).map((c) => /^(es_remote=[^;]+)/.exec(c)?.[1]).find(Boolean)
  if (res.status !== 303 || !cookie) throw new Error(`gateway pairing answered ${res.status}`)
  const host = await fetch(`${upstream}/__es/host`, { headers: { cookie } }).then((r) => r.json()).catch(() => ({}))
  return { cookie, host: host as { id?: string; label?: string } }
}

/** The front's own routes: device pairing, and no long-code pairing from the LAN. */
export function pairingRoutes(options: { window: PairingWindow; pin: string; lanOrigin: () => string; upstream: string; gatewayCode: () => string; onPaired?: (device: string, name: string) => void }) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const p = (req.url ?? "").split("?")[0]
    if (p === "/__es/pair" || p.startsWith("/__es/bridge/")) {
      send(res, 403, { error: "Pair with sheep-pair on this Mac." })
      return true
    }
    if (p !== "/__es/device-pair") return false
    if (req.method !== "POST") { send(res, 405, { error: "POST" }); return true }
    void (async () => {
      let body: { device?: string; name?: string; proof?: string }
      try { body = JSON.parse(await readBody(req)) } catch { return send(res, 400, { error: "bad request" }) }
      const device = String(body.device ?? "")
      if (!/^[A-Za-z0-9-]{8,64}$/.test(device) || typeof body.proof !== "string") return send(res, 400, { error: "bad request" })
      const verdict = options.window.check(body.proof, options.pin, device)
      if (verdict === "closed") return send(res, 409, { error: "No pairing window is open on this Mac. Run sheep-pair there." })
      if (verdict === "wrong") return send(res, 401, { error: options.window.isOpen ? "That code doesn't match." : "That code doesn't match, and it is used up. Run sheep-pair again." })
      try {
        const { cookie, host } = await gatewayCookie(options.upstream, options.gatewayCode())
        options.onPaired?.(device, String(body.name ?? "").slice(0, 60))
        send(res, 200, { host: host.id, label: host.label, lan: options.lanOrigin(), pin: options.pin }, { "set-cookie": `${cookie}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=2592000` })
      } catch (e) {
        send(res, 502, { error: `The Mac's gateway didn't pair: ${String(e)}` })
      }
    })()
    return true
  }
}

/** Bonjour advertisement while a window is open (macOS dns-sd, built in). */
export function advertise(input: { name: string; port: number; txt: Record<string, string> }): ChildProcess | null {
  try {
    const args = ["-R", input.name, "_esheep._tcp", "local", String(input.port), ...Object.entries(input.txt).map(([k, v]) => `${k}=${v}`)]
    const child = spawn("/usr/bin/dns-sd", args, { stdio: "ignore" })
    child.on("error", () => {})
    return child
  } catch {
    return null
  }
}

/** Private LAN addresses to listen on: every LAN interface, or only the home router's network. */
export function listenAddresses(homeRouter: string | undefined, lans = lanInterfaces()) {
  if (homeRouter) { const one = homeAddress(homeRouter, lans); return one ? [one] : [] }
  const v4 = lans.map((l) => l.interfaceAddress).filter(allowedListen)
  const v6 = lans.filter((l) => allowedListen(l.interfaceAddress) && l.linkLocal).map((l) => l.linkLocal as string)
  return [...new Set([...v4.sort(), ...v6.sort()])]
}

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}

async function main() {
  if (process.argv.includes("--show-routers")) return console.log(JSON.stringify(lanInterfaces()))
  const upstream = arg("upstream") ?? "http://127.0.0.1:47120"
  const state = arg("state") ?? path.join(process.env.HOME ?? "", ".local/state/editspace/lan-front")
  const port = Number(arg("port") ?? 47143)
  const adminPort = Number(arg("admin-port") ?? 47144)
  const adminTokenFile = path.join(state, "admin-token")
  if (process.argv.includes("--open-pairing")) {
    const token = readFileSync(adminTokenFile, "utf8").trim()
    const res = await fetch(`http://127.0.0.1:${adminPort}/pair`, { method: "POST", headers: { "x-sheep-admin": token } })
    if (!res.ok) throw new Error(`the LAN front answered ${res.status}: ${await res.text()}`)
    return console.log(await res.text())
  }
  const explicit = arg("listen")
  const homeRouter = arg("home-router")
  const codeFile = arg("code-file") ?? path.join(process.env.XDG_STATE_HOME ?? path.join(process.env.HOME ?? "", ".local/state"), "editspace/remote-pairing-code")
  const name = arg("name") ?? `${hostname().replace(/\.local$/, "")}.local`
  const hostID = arg("host-id") ?? process.env.ES_HOST_ID ?? name.replace(/\.local$/, "")
  const label = arg("label") ?? process.env.ES_HOST_LABEL ?? hostID
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(upstream.replace(/\/+$/, ""))) throw new Error("--upstream must be the gateway's loopback origin")
  const keys = ensureKey(state, [name, "127.0.0.1"])
  if (!existsSync(adminTokenFile)) writeFileSync(adminTokenFile, randomBytes(24).toString("base64url") + "\n", { mode: 0o600 })
  const adminToken = readFileSync(adminTokenFile, "utf8").trim()
  const lanOrigin = `https://${name}:${port}`
  const window = new PairingWindow()
  let advert: ChildProcess | null = null
  let advertTimer: ReturnType<typeof setTimeout> | undefined
  const stopAdvert = () => { advert?.kill(); advert = null; if (advertTimer) clearTimeout(advertTimer) }
  const bound = new Map<string, ReturnType<typeof createLanFront>>()
  const ownOrigins = () => [lanOrigin, ...[...bound.keys()].filter((a) => !a.includes(":")).map((a) => `https://${a}:${port}`)]
  const handle = pairingRoutes({ window, pin: keys.pin, lanOrigin: () => lanOrigin, upstream, gatewayCode: () => readFileSync(codeFile, "utf8"),
    onPaired: (device, who) => { stopAdvert(); console.log(JSON.stringify({ paired: device, name: who, at: new Date().toISOString() })) } })
  const report = () => console.log(JSON.stringify({ pin: keys.pin, port, listening: [...bound.keys()], origins: ownOrigins() }))
  const check = async () => {
    const want = explicit ? [decideBind({ explicit })].filter((a): a is string => !!a) : listenAddresses(homeRouter)
    let changed = false
    for (const [address, front] of bound) if (!want.includes(address)) { await front.close(); bound.delete(address); changed = true }
    for (const address of want) if (!bound.has(address)) {
      const front = createLanFront({ upstream, key: keys.key, cert: keys.cert, ownOrigins, handle })
      try { await front.listen(port, address); bound.set(address, front); changed = true } catch (e) { console.error(`listen ${address}: ${String(e)}`) }
    }
    if (changed) report()
  }
  // Loopback admin: opens a pairing window. The owner-only token keeps web pages and other users out.
  http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/pair" || req.headers["x-sheep-admin"] !== adminToken) return send(res, 403, { error: "forbidden" })
    const opened = window.open()
    stopAdvert()
    advert = advertise({ name: `Electric Sheep on ${label}`, port, txt: { host: hostID, label, lan: lanOrigin } })
    advertTimer = setTimeout(stopAdvert, WINDOW_MS)
    const link = `sheep://pair?host=${encodeURIComponent(hostID)}&lan=${encodeURIComponent(lanOrigin)}&pin=${encodeURIComponent(keys.pin)}&code=${encodeURIComponent(opened.code)}`
    send(res, 200, { code: opened.code, link, expires: new Date(opened.expires).toISOString(), listening: [...bound.keys()] })
  }).listen(adminPort, "127.0.0.1")
  await check()
  if (bound.size === 0) report()
  if (!explicit) setInterval(() => void check().catch((e) => console.error(String(e))), 10_000)
}

if (import.meta.main) await main()
