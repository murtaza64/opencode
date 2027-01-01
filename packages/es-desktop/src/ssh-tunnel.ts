/* A Personal host served over pinned SSH as an instance of its own ("ssh-host" in remote-host.ts).
 * One `ssh` child per host forwards two loopback TCP ports on this machine to that host's loopback Core and dashboard;
 * the host's own listener (server.ts, `remote.tunnel`) uses them as its upstreams. Requests arrive at the host as
 * loopback, exactly as this machine's own listener reaches its own services, so only a Personal host is reached this
 * way. The ports are chosen once and reused on every reconnect: a listener's upstream never changes after startup.
 * Destination, ports and host key alias come from desktop config only; nothing a page sends chooses a host, port or
 * path. The host key must already be known under the host's id (HostKeyAlias): nothing is trusted on first use. */
import { spawn, type ChildProcess } from "node:child_process"
import { connect, createServer } from "node:net"
import { request } from "node:http"

export type SshHost = { id: string; destination: string; corePort: number; dashboardPort: number }
export type Reach = { state: "starting" | "ready" | "stopped" } | { state: "unreachable"; reason: "network" | "auth" | "profile" }
export type Local = { core: number; dashboard: number }

export const tunnelArgs = (host: SshHost, local: Local) => [
  "-o", "BatchMode=yes",
  "-o", "StrictHostKeyChecking=yes",
  "-o", `HostKeyAlias=${host.id}`,
  "-o", "ExitOnForwardFailure=yes",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=3",
  "-N",
  "-L", `127.0.0.1:${local.core}:127.0.0.1:${host.corePort}`,
  "-L", `127.0.0.1:${local.dashboard}:127.0.0.1:${host.dashboardPort}`,
  // "--" ends options: the destination is validated, and this keeps it from ever being read as one.
  "--",
  host.destination,
]

// ssh's own words for a host key it cannot accept; anything else that ends the child is the network.
const HOST_KEY = /Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|No (?:\S+ )?host key is known/

/** A free loopback port, released for ssh to bind. */
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      const port = typeof address === "object" && address ? address.port : 0
      server.close(() => (port ? resolve(port) : reject(new Error("No free port"))))
    })
  })

export const createSshTunnel = (options: {
  host: SshHost
  local?: Local
  env?: NodeJS.ProcessEnv
  backoff?: { initial: number; max: number }
  /** The host's profile as its dashboard reports it; only "personal" is served. */
  profile?: (dashboard: string, host: string) => Promise<string | undefined>
}) => {
  const backoff = options.backoff ?? { initial: 1_000, max: 60_000 }
  const state: { reach: Reach; local?: Local; child?: ChildProcess; timer?: ReturnType<typeof setTimeout>; delay: number; running?: Promise<void>; generation: number } = {
    reach: { state: "stopped" },
    local: options.local,
    delay: backoff.initial,
    generation: 0,
  }
  const profileOf = options.profile ?? selfReport

  const attempt = async () => {
    const generation = state.generation
    state.reach = { state: "starting" }
    const local = (state.local ??= { core: await freePort(), dashboard: await freePort() })
    if (state.generation !== generation) return
    const child = spawn("ssh", tunnelArgs(options.host, local), { env: options.env ?? process.env, stdio: ["ignore", "ignore", "pipe"] })
    state.child = child
    const stderr: string[] = []
    child.stderr?.on("data", (chunk: Buffer) => void stderr.push(chunk.toString("utf8")))
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()))
    child.once("error", () => undefined)
    const up = await Promise.race([forwarded(local), exited.then(() => false)])
    if (state.child !== child) return void child.kill()
    if (!up) {
      child.kill()
      return failed(HOST_KEY.test(stderr.join("")) ? "auth" : "network")
    }
    const profile = await profileOf(`http://127.0.0.1:${local.dashboard}`, `127.0.0.1:${options.host.dashboardPort}`)
    if (state.child !== child) return void child.kill()
    if (profile !== "personal") {
      child.kill()
      state.child = undefined
      // A host answering as another profile is a config error: no retry until the config changes.
      state.reach = { state: "unreachable", reason: "profile" }
      return
    }
    state.delay = backoff.initial
    state.reach = { state: "ready" }
    void exited.then(() => {
      if (state.child === child) failed(HOST_KEY.test(stderr.join("")) ? "auth" : "network")
    })
  }

  const failed = (reason: "network" | "auth") => {
    state.child = undefined
    state.reach = { state: "unreachable", reason }
    // A host key ssh will not accept stays refused until the config changes; the network is retried with backoff.
    if (reason === "auth") return
    state.timer = setTimeout(() => void attempt(), state.delay)
    state.delay = Math.min(state.delay * 2, backoff.max)
  }

  // Both forwards accept connections once ssh has authenticated and bound them.
  const forwarded = async (local: Local) => {
    for (let wait = 10; wait < 10_000; wait = Math.min(wait * 2, 500)) {
      const ready = await Promise.all([local.core, local.dashboard].map(accepts))
      if (ready.every(Boolean)) return true
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
    return false
  }

  return {
    reach: () => state.reach,
    /** This machine's forwarded upstreams, known after the first start(). */
    // `hosts`: each service's own address on the host. Its dashboard trusts only that Host (and Origin) for attention,
    // pins and surface routes, so the listener presents it instead of this machine's forwarded port.
    targets: () => (state.local ? {
      opencode: `http://127.0.0.1:${state.local.core}`, dashboard: `http://127.0.0.1:${state.local.dashboard}`,
      hosts: { opencode: `127.0.0.1:${options.host.corePort}`, dashboard: `127.0.0.1:${options.host.dashboardPort}` },
    } : undefined),
    /** Starts the child (if stopped) and resolves once it is ready or has failed its first attempt. */
    start: () => {
      if (state.reach.state === "stopped") state.running = attempt()
      return state.running ?? Promise.resolve()
    },
    stop: async () => {
      state.generation++
      clearTimeout(state.timer)
      const child = state.child
      state.child = undefined
      state.reach = { state: "stopped" }
      if (child && child.exitCode === null) {
        const exited = new Promise((resolve) => child.once("exit", resolve))
        child.kill()
        await exited
      }
      await state.running?.catch(() => undefined)
    },
  }
}

export type SshTunnel = ReturnType<typeof createSshTunnel>

const accepts = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port })
    socket.setTimeout(1_000)
    socket.once("connect", () => (socket.destroy(), resolve(true)))
    socket.once("timeout", () => (socket.destroy(), resolve(false)))
    socket.once("error", () => resolve(false))
  })

// The host's dashboard reports its profile in the pins listing (until it serves /__es/host); only Personal is served.
const selfReport = (dashboard: string, host: string) =>
  new Promise<string | undefined>((resolve) => {
    const call = request(`${dashboard}/api/pins`, { method: "GET", headers: { accept: "application/json", host }, timeout: 10_000 }, (response) => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.on("end", () => {
        const body = (() => { try { return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown } catch { return undefined } })()
        resolve(response.statusCode === 200 && body && typeof body === "object" ? String((body as Record<string, unknown>).profile) : undefined)
      })
    })
    call.on("timeout", () => call.destroy())
    call.on("error", () => resolve(undefined))
    call.end()
  })
