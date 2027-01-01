import { afterEach, expect, test } from "bun:test"
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { createBridge } from "./bridge"
import { serve } from "./server"
import { createSshTunnel, freePort, tunnelArgs, type SshHost } from "./ssh-tunnel"
import { remoteHosts } from "../../es-app/remote-host"

// A Personal host served over pinned SSH as its own instance ("ssh-host"), against a fake `ssh` on PATH.
const FAKE_SSH = path.join(import.meta.dir, "../test/fixtures/fake-ssh")
const SAMPO: SshHost = { id: "sampo", destination: "sampo", corePort: 4096, dashboardPort: 7777 }

const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const scratch = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "es-tunnel-"))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

const tunnel = async (mode = "ok", backoff = { initial: 50, max: 200 }) => {
  const dir = await scratch()
  await chmod(path.join(FAKE_SSH, "ssh"), 0o755)
  const logFile = path.join(dir, "ssh.log")
  await writeFile(logFile, "")
  const env = { ...process.env, PATH: `${FAKE_SSH}:${process.env.PATH}`, FAKE_SSH_MODE: mode, FAKE_SSH_LOG: logFile, FAKE_SSH_CORE_PORT: "4096", FAKE_SSH_DASHBOARD_PORT: "7777" }
  const created = createSshTunnel({ host: SAMPO, local: { core: await freePort(), dashboard: await freePort() }, env, backoff })
  cleanup.push(() => created.stop())
  const log = async () => (await readFile(logFile, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>)
  return { tunnel: created, log }
}

// sampo's own listener, as Editspace starts it for an ssh-host entry.
const sampoListener = async (created: ReturnType<typeof createSshTunnel>) => {
  const root = await scratch()
  await writeFile(path.join(root, "index.html"), "<title>sampo</title>")
  const server = await serve({ root, remote: { id: "sampo", origin: "ssh://sampo", tunnel: created.targets()! } })
  cleanup.push(() => Promise.race([server.close(), Bun.sleep(500)]))
  return {
    origin: server.origin,
    fetch: (pathname: string, init: RequestInit = {}) =>
      fetch(`${server.origin}${pathname}`, { redirect: "manual", ...init, headers: { "x-editspace-key": server.key, ...init.headers } }),
  }
}

const listening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port })
    socket.once("connect", () => (socket.destroy(), resolve(true)))
    socket.once("error", () => resolve(false))
  })

test("the ssh child gets exactly two loopback forwards, batch mode and a strict pinned host key", async () => {
  expect(tunnelArgs(SAMPO, { core: 50001, dashboard: 50002 })).toEqual([
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "HostKeyAlias=sampo",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-N",
    "-L", "127.0.0.1:50001:127.0.0.1:4096",
    "-L", "127.0.0.1:50002:127.0.0.1:7777",
    "--",
    "sampo",
  ])
  const { tunnel: started, log } = await tunnel()
  await started.start()
  expect(started.reach()).toEqual({ state: "ready" })
  const targets = started.targets()!
  const [first] = await log()
  expect(first!.argv).toEqual(tunnelArgs(SAMPO, { core: Number(new URL(targets.opencode).port), dashboard: Number(new URL(targets.dashboard).port) }))
})

test("the host's listener reads and writes through the tunnel as the host's own address, with no credentials or cookies", async () => {
  const { tunnel: started, log } = await tunnel()
  await started.start()
  const sampo = await sampoListener(started)
  const read = await sampo.fetch("/oc/experimental/session")
  expect(read.status).toBe(200)
  expect(await read.json()).toMatchObject({ host: "ygnium", socket: "core", path: "/experimental/session" })
  // A host's cookie never reaches the browser unrenamed.
  expect(read.headers.get("set-cookie")).toBeNull()
  // Unlike an SSH peer, an SSH host is a full instance: operator writes pass.
  const write = await sampo.fetch("/oc/session/ses_a/abort", { method: "POST", headers: { origin: sampo.origin } })
  expect(write.status).toBe(200)
  // The dashboard trusts only its own Host: the forwarded port would be refused.
  const dash = await sampo.fetch("/es/api/pins")
  expect(await dash.json()).toMatchObject({ profile: "personal" })
  const attention = await sampo.fetch("/es/api/attention", { headers: { origin: sampo.origin } })
  expect(attention.status).toBe(200)
  const upstream = (await log()).filter((entry) => entry.socket)
  expect(upstream.map((entry) => [entry.socket, entry.method, entry.path])).toContainEqual(["core", "POST", "/session/ses_a/abort"])
  for (const entry of upstream) {
    const headers = entry.headers as Record<string, string>
    expect(headers.host).toBe(entry.socket === "core" ? "127.0.0.1:4096" : "127.0.0.1:7777")
    // Only an attention route names an origin, and then the host's own, never this machine's listener.
    if (entry.path === "/api/attention") expect(headers.origin).toBe("http://127.0.0.1:7777")
    else expect(headers.origin).toBeUndefined()
    expect(headers.cookie).toBeUndefined()
    expect(headers["x-editspace-key"]).toBeUndefined()
  }
})

test("a host-key mismatch is auth, with no retry until the config changes", async () => {
  const { tunnel: started, log } = await tunnel("hostkey")
  await started.start()
  expect(started.reach()).toEqual({ state: "unreachable", reason: "auth" })
  await Bun.sleep(300)
  expect((await log()).filter((entry) => entry.argv).length).toBe(1)
  const sampo = await sampoListener(started)
  // Nothing is forwarded: the upstream is refused as for any unreachable service.
  expect((await sampo.fetch("/oc/experimental/session")).status).toBe(502)
})

test("an unreachable host is network and retries with doubling backoff on the same ports", async () => {
  const { tunnel: started, log } = await tunnel("refused", { initial: 100, max: 400 })
  await started.start()
  expect(started.reach()).toEqual({ state: "unreachable", reason: "network" })
  const attempts = async () => (await log()).filter((entry) => entry.argv)
  for (let wait = 50; (await attempts()).length < 3 && wait < 5_000; wait *= 2) await Bun.sleep(wait)
  const [first, second, third] = await attempts()
  expect((second!.at as number) - (first!.at as number)).toBeGreaterThanOrEqual(100)
  expect((third!.at as number) - (second!.at as number)).toBeGreaterThanOrEqual(200)
  // The listener's upstream never changes: every attempt forwards the same local ports.
  expect(new Set([first, second, third].map((entry) => JSON.stringify(entry!.argv))).size).toBe(1)
})

test("a dashboard reporting another profile is refused as profile and the tunnel closed", async () => {
  const { tunnel: started } = await tunnel("work")
  await started.start()
  expect(started.reach()).toEqual({ state: "unreachable", reason: "profile" })
  await Bun.sleep(200)
  expect(await listening(Number(new URL(started.targets()!.opencode).port))).toBe(false)
})

test("stop ends the ssh child and frees its ports", async () => {
  const { tunnel: started } = await tunnel()
  await started.start()
  const port = Number(new URL(started.targets()!.opencode).port)
  expect(await listening(port)).toBe(true)
  await started.stop()
  expect(started.reach()).toEqual({ state: "stopped" })
  await Bun.sleep(100)
  expect(await listening(port)).toBe(false)
})

test("stop during a start in flight leaves no ssh child behind", async () => {
  const { tunnel: started } = await tunnel()
  const starting = started.start()
  await started.stop()
  await starting
  await Bun.sleep(200)
  expect(started.reach()).toEqual({ state: "stopped" })
  expect(await listening(Number(new URL(started.targets()!.opencode).port))).toBe(false)
})

test("a tunnelled listener takes only loopback http upstreams and no bridge", async () => {
  const root = await scratch()
  await writeFile(path.join(root, "index.html"), "<title>x</title>")
  for (const tunnelTargets of [
    { opencode: "http://10.0.0.5:4096", dashboard: "http://127.0.0.1:7777" },
    { opencode: "https://127.0.0.1:4096", dashboard: "http://127.0.0.1:7777" },
    { opencode: "http://127.0.0.1:4096/x", dashboard: "http://127.0.0.1:7777" },
    { opencode: "http://127.0.0.1", dashboard: "http://127.0.0.1:7777" },
  ].map((item) => ({ ...item, hosts: { opencode: "127.0.0.1:4096", dashboard: "127.0.0.1:7777" } })))
    await expect(serve({ root, remote: { id: "sampo", origin: "ssh://sampo", tunnel: tunnelTargets } })).rejects.toThrow("loopback")
  const bridge = createBridge({ origin: "https://x.example", store: { access: async () => undefined, cookie: async () => undefined, saveCookie: async () => undefined, forgetCookie: async () => undefined } })
  await expect(serve({ root, remote: { id: "sampo", origin: "ssh://sampo", bridge, tunnel: { opencode: "http://127.0.0.1:1", dashboard: "http://127.0.0.1:2", hosts: { opencode: "127.0.0.1:4096", dashboard: "127.0.0.1:7777" } } } })).rejects.toThrow("not both")
})

test("ssh-host entries are pinned Personal targets, any number of them, needing no bridged host", () => {
  const sampo = { id: "sampo", label: "sampo", mode: "ssh-host", ssh: { destination: "sampo", corePort: 4096, dashboardPort: 7777 } }
  const other = { ...sampo, id: "other", label: "Other", ssh: { ...sampo.ssh, destination: "murtaza@other.example" } }
  expect(remoteHosts([sampo, other])).toEqual([
    { id: "sampo", label: "sampo", origin: "ssh://sampo", mode: "ssh-host", profile: "personal", ssh: { destination: "sampo", corePort: 4096, dashboardPort: 7777 } },
    { id: "other", label: "Other", origin: "ssh://other", mode: "ssh-host", profile: "personal", ssh: { destination: "murtaza@other.example", corePort: 4096, dashboardPort: 7777 } },
  ])
  expect(() => remoteHosts([{ ...sampo, profile: "work" }])).toThrow("Personal only")
  expect(() => remoteHosts([{ ...sampo, ssh: undefined }])).toThrow("ssh.destination")
  for (const destination of ["-oProxyCommand=x", "a b", "u@h:22", "u@h/x", ""])
    expect(() => remoteHosts([{ ...sampo, ssh: { ...sampo.ssh, destination } }])).toThrow("ssh.destination")
  expect(() => remoteHosts([sampo, { ...other, id: "sampo" }])).toThrow("Duplicate")
})
