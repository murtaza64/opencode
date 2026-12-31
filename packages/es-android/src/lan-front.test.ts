import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, statSync } from "node:fs"
import http from "node:http"
import https from "node:https"
import { tmpdir } from "node:os"
import path from "node:path"
import { allowedListen, createLanFront, decideBind, ensureKey, forwardHeaders, homeAddress, macFromEui64, parseNdpRouters } from "./lan-front"

describe("decideBind: open only on the home network", () => {
  const home = "a4:2b:b0:1:2:3"
  test("home router, private address: listen there", () => {
    expect(decideBind({ homeRouter: home, routerMac: "A4:2B:B0:01:02:03", interfaceAddress: "192.168.1.20" })).toBe("192.168.1.20")
  })
  test("someone else's Wi-Fi (other router MAC): closed", () => {
    expect(decideBind({ homeRouter: home, routerMac: "a4:2b:b0:01:02:04", interfaceAddress: "192.168.1.20" })).toBeNull()
  })
  test("no router recorded, or no default route: closed", () => {
    expect(decideBind({ routerMac: home, interfaceAddress: "192.168.1.20" })).toBeNull()
    expect(decideBind({ homeRouter: home })).toBeNull()
  })
  test("home router but a public address (no NAT): closed", () => {
    expect(decideBind({ homeRouter: home, routerMac: home, interfaceAddress: "81.2.69.160" })).toBeNull()
  })
  test("explicit loopback for tests; never a wildcard", () => {
    expect(decideBind({ explicit: "127.0.0.1" })).toBe("127.0.0.1")
    expect(decideBind({ explicit: "0.0.0.0" })).toBeNull()
    expect(allowedListen("::")).toBe(false)
    expect(allowedListen("172.32.0.1")).toBe(false)
    expect(allowedListen("10.0.0.5")).toBe(true)
  })
})

describe("home router from IPv6 router advertisements", () => {
  test("EUI-64 link-local → MAC (U/L bit flipped)", () => {
    expect(macFromEui64("fe80::21d:aaff:fee2:ff88")).toBe("00:1d:aa:e2:ff:88")
    expect(macFromEui64("fe80::a8:43e3:26d5:3762")).toBeUndefined() // privacy address: no MAC inside
  })
  test("ndp -rn lines parse per interface", () => {
    const text = "fe80::%utun0 if=utun0, flags=IST, pref=medium, expire=Never\nfe80::21d:aaff:fee2:ff88%en0 if=en0, flags=, pref=medium, expire=1h59m46s\n"
    expect(parseNdpRouters(text)).toEqual({ utun0: ["fe80::"], en0: ["fe80::21d:aaff:fee2:ff88"] })
  })
  test("binds the interface whose router is home, whatever the default route", () => {
    const lans = [{ iface: "en0", interfaceAddress: "192.168.1.40", routerMacs: ["00:1d:aa:e2:ff:88"] }]
    expect(homeAddress("00:1d:aa:e2:ff:88", lans)).toBe("192.168.1.40")
    expect(homeAddress("00:1d:aa:e2:ff:89", lans)).toBeNull()
    expect(homeAddress(undefined, lans)).toBeNull()
  })
})

describe("forwardHeaders", () => {
  const up = new URL("http://127.0.0.1:47120")
  const own = ["https://ygnium.local:47143"]
  test("Host rewritten; Access, forwarding and hop headers dropped", () => {
    const h = forwardHeaders({ host: "ygnium.local:47143", "cf-access-client-id": "x", "cf-access-client-secret": "y", "x-forwarded-for": "1.2.3.4", forwarded: "for=1", "tailscale-user-login": "z", connection: "close", cookie: "es_remote=a.b" }, up, own)
    expect(h).toEqual({ host: "127.0.0.1:47120", cookie: "es_remote=a.b" })
  })
  test("Origin rewritten only when it is the front's own", () => {
    expect(forwardHeaders({ origin: "https://ygnium.local:47143" }, up, own).origin).toBe("http://127.0.0.1:47120")
    expect(forwardHeaders({ origin: "https://evil.example" }, up, own).origin).toBe("https://evil.example")
  })
})

describe("front on loopback", async () => {
  const state = mkdtempSync(path.join(tmpdir(), "lan-front-"))
  const keys = ensureKey(state, ["ygnium.local", "127.0.0.1"])
  const seen: { headers: http.IncomingHttpHeaders; body: number }[] = []
  const upstream = http.createServer((req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: one\n\n")
      setTimeout(() => res.end("data: two\n\n"), 300)
      return
    }
    let body = 0
    req.on("data", (c) => (body += c.length))
    req.on("end", () => {
      seen.push({ headers: req.headers, body })
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "es_remote=n.h; HttpOnly" })
      res.end(JSON.stringify({ body }))
    })
  })
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()))
  const upOrigin = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`
  let port = 0
  const front = createLanFront({ upstream: upOrigin, key: keys.key, cert: keys.cert, ownOrigins: () => [`https://127.0.0.1:${port}`] })
  port = await front.listen(0, "127.0.0.1")
  afterAll(async () => {
    await front.close()
    upstream.close()
  })
  const call = (method: string, p: string, headers: Record<string, string>, body?: Buffer) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; chunks: { at: number; text: string }[] }>((resolve, reject) => {
      const start = Date.now()
      const r = https.request({ host: "127.0.0.1", port, method, path: p, headers, rejectUnauthorized: false }, (res) => {
        const chunks: { at: number; text: string }[] = []
        res.on("data", (c) => chunks.push({ at: Date.now() - start, text: String(c) }))
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, chunks }))
      })
      r.on("error", reject)
      r.end(body)
    })

  test("key is private and the pin is the certificate's SHA-256", () => {
    expect(statSync(path.join(state, "key.pem")).mode & 0o777).toBe(0o600)
    expect(Buffer.from(keys.pin, "base64").length).toBe(32)
    expect(ensureKey(state, []).pin).toBe(keys.pin)
  })
  test("upload streams through; Access token never reaches the gateway; cookie comes back", async () => {
    const audio = Buffer.alloc(300_000, 7)
    const res = await call("POST", "/__es/voice/transcribe", { origin: `https://127.0.0.1:${port}`, "content-type": "audio/wav", "content-length": String(audio.length), "cf-access-client-secret": "never" }, audio)
    expect(res.status).toBe(200)
    expect(res.headers["set-cookie"]?.[0]).toContain("es_remote=n.h")
    const last = seen.at(-1)!
    expect(last.body).toBe(300_000)
    expect(last.headers.host).toBe(new URL(upOrigin).host)
    expect(last.headers.origin).toBe(upOrigin)
    expect(last.headers["cf-access-client-secret"]).toBeUndefined()
  })
  test("server-sent events arrive as they are written, not at the end", async () => {
    const res = await call("GET", "/events", {})
    expect(res.chunks.map((c) => c.text).join("")).toBe("data: one\n\ndata: two\n\n")
    expect(res.chunks[0].at).toBeLessThan(250)
  })
})
