// LAN front for the paired-phone gateway: the gateway itself stays on loopback (pairing.ts refuses
// LAN binds and that stays true); this small TLS server, with its own key, forwards to it.
//
//   phone ──https (pinned self-signed cert)──▶ lan-front (home Wi-Fi address only)
//         ──http──▶ gateway on 127.0.0.1 (pairing cookie, Host/Origin rules unchanged)
//
// - The key is generated once (EC P-256, /usr/bin/openssl), kept 0600 in --state, and its
//   certificate's SHA-256 is the pin the phone stores at pairing. A front with another key is
//   refused by the phone during the TLS handshake, before any cookie or token is sent.
// - It listens only while the Mac is on the home network: the default router's MAC must equal the
//   one recorded at setup (--home-router). Elsewhere it closes. --listen 127.0.0.1 overrides that
//   (tests, and a manual check), and refuses anything but loopback or a private IPv4.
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
import { execFileSync } from "node:child_process"
import { createHash, X509Certificate } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, chmodSync } from "node:fs"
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
export function lanInterfaces(): { iface: string; interfaceAddress: string; routerMacs: string[] }[] {
  const ndp = parseNdpRouters(run("/usr/sbin/ndp", ["-rn"]))
  const out: { iface: string; interfaceAddress: string; routerMacs: string[] }[] = []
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
    out.push({ iface, interfaceAddress: v4.address, routerMacs: [...macs] })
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

export function createLanFront(options: { upstream: string; key: string; cert: string; ownOrigins: () => string[]; mode?: (req: IncomingMessage) => Mode; onRequest?: (req: IncomingMessage) => void }) {
  const upstream = new URL(options.upstream)
  const sockets = new Set<Socket>()
  const server = https.createServer({ key: options.key, cert: options.cert }, (req: IncomingMessage, res: ServerResponse) => {
    options.onRequest?.(req)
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

function arg(name: string) {
  const i = process.argv.indexOf(`--${name}`)
  return i > 0 ? process.argv[i + 1] : undefined
}

async function main() {
  if (process.argv.includes("--show-routers")) return console.log(JSON.stringify(lanInterfaces()))
  const upstream = arg("upstream") ?? "http://127.0.0.1:47120"
  const state = arg("state") ?? path.join(process.env.HOME ?? "", ".local/state/editspace/lan-front")
  const port = Number(arg("port") ?? 47143)
  const explicit = arg("listen")
  const homeRouter = arg("home-router")
  const name = arg("name") ?? `${hostname().replace(/\.local$/, "")}.local`
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(upstream.replace(/\/+$/, ""))) throw new Error("--upstream must be the gateway's loopback origin")
  const keys = ensureKey(state, [name, "127.0.0.1"])
  let bound: string | null = null
  const front = createLanFront({ upstream, key: keys.key, cert: keys.cert, ownOrigins: () => (bound ? [`https://${name}:${port}`, `https://${bound}:${port}`] : []) })
  const report = () => console.log(JSON.stringify({ pin: keys.pin, port, listening: bound, origins: front ? (bound ? [`https://${name}:${port}`, `https://${bound}:${port}`] : []) : [] }))
  const check = async () => {
    const want = explicit ? decideBind({ explicit }) : homeAddress(homeRouter)
    if (want === bound) return
    if (bound) await front.close()
    bound = null
    if (want) {
      await front.listen(port, want)
      bound = want
    }
    report()
  }
  await check()
  if (!bound) report()
  if (!explicit) setInterval(() => void check().catch((e) => console.error(String(e))), 10_000)
}

if (import.meta.main) await main()
