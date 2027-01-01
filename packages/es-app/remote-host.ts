/* Execution hosts for the laptop proxies (vite web and the es-desktop native server).
 * Each host is served by its own loopback listener, so browser storage, drafts, receipts and
 * caches are isolated by origin and a listener's upstream never changes after startup. A remote
 * host is an allowlisted tailnet HTTPS origin whose root is its Core and whose /es is its
 * dashboard; its identity gate authenticates the laptop's tailnet user, so no credential is sent. */

export type HostLink = { id: string; label: string; origin: string }
/** Work and Personal hosts never share a view, credentials or pins. */
export type Profile = "work" | "personal"
export type HostKind = "laptop" | "mini" | "pc"
/** What a listener or gateway reports at /__es/host: the host's own id, and its profile and kind when known. */
export type HostInfo = { id: string; label: string; remote: boolean; hosts: HostLink[]; work?: WorkHost[]; profile?: Profile; kind?: HostKind }

export const localHost: HostInfo = { id: "local", label: "Local", remote: false, hosts: [] }

const ID = /^[a-z][a-z0-9-]{0,31}$/
const PROFILES = ["work", "personal"]
const KINDS = ["laptop", "mini", "pc"]

/** A host's own identity from config (`self` in service-origins.json, or the gateway's ES_HOST_* env):
 * a federation id other than "local", plus profile and kind when given. Undefined when absent;
 * throws when present but invalid, so a wrong identity never reaches clients. */
export const hostIdentity = (value: unknown) => {
  if (value === undefined) return undefined
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  if (typeof record.id !== "string" || !ID.test(record.id) || record.id === "local") throw new Error("Invalid host identity id")
  if (record.profile !== undefined && !PROFILES.includes(record.profile as string)) throw new Error("Invalid host profile")
  if (record.kind !== undefined && !KINDS.includes(record.kind as string)) throw new Error("Invalid host kind")
  const label = typeof record.label === "string" && record.label.trim() ? record.label.trim().slice(0, 40) : record.id
  return {
    id: record.id,
    label,
    ...(record.profile ? { profile: record.profile as Profile } : {}),
    ...(record.kind ? { kind: record.kind as HostKind } : {}),
  }
}

/** A remote host's public origin: https on a tailnet name, no credentials, path or port. */
export const remoteOrigin = (value: unknown) => {
  const url = typeof value === "string" ? URL.parse(value) : null
  if (
    !url ||
    url.protocol !== "https:" ||
    !url.hostname.endsWith(".ts.net") ||
    url.port ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Remote hosts must be https://<name>.ts.net origins")
  return url.origin
}

/** A host whose own served page is shown as-is (e.g. behind Cloudflare Access): https, no credentials. */
export const pageOrigin = (value: unknown) => {
  const url = typeof value === "string" ? URL.parse(value) : null
  if (!url || url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash)
    throw new Error("Page hosts must be https origins")
  return url.origin
}

/** How a host is reached: "proxy" serves this machine's app against its Core and dashboard through a
 * laptop listener; "page" shows the host's own served page in an unprivileged, isolated view;
 * "bridged" serves this machine's app against the host's paired gateway behind Cloudflare Access,
 * with the Access service token named by `access.keychain` (read from this machine's Keychain);
 * "ssh" is a Personal host read over pinned SSH as a peer of the bridged Personal listener (es-desktop ssh-peer.ts),
 * never a listener or page of its own; "ssh-host" is a Personal host served over pinned SSH as an instance of its
 * own: its own listener and tab, this machine's app against that host's Core and dashboard through an SSH tunnel
 * (es-desktop ssh-tunnel.ts), needing no other host. For both, `origin` is `ssh://<id>`, an identity only, never
 * fetched. */
export type RemoteHost = HostLink & { mode: "proxy" | "page" | "bridged" | "ssh" | "ssh-host"; default?: boolean; profile: Profile; kind?: HostKind; access?: { keychain: string }; ssh?: SshTarget; look?: string }
/** Which look a host's tab shows: `look` names its own (a WalStudio "Save for host" folder, es-desktop reads
 * ~/.local/share/es-host-appearance/<look>/); without one an SSH host shows this machine's look, any other Personal host
 * the Personal profile's look, and a Work host this machine's. */
export type HostLook = { kind: "host"; name: string } | { kind: "local" } | { kind: "personal" }
export const hostLook = (host: Pick<RemoteHost, "mode" | "profile" | "look">): HostLook =>
  host.look ? { kind: "host", name: host.look } : host.mode === "ssh-host" || host.profile !== "personal" ? { kind: "local" } : { kind: "personal" }

/** A pinned SSH destination (`user@host` or `host`, never an option) and the host's loopback Core and dashboard ports. */
export type SshTarget = { destination: string; corePort: number; dashboardPort: number }

/** Upstreams for a bridged host's listener: the gateway serves Core at /oc and the dashboard at /es. */
export const bridgedTargets = (origin: string) => ({ opencode: `${origin}/oc`, dashboard: `${origin}/es` })

/** Configured remote hosts: [{ id, label, origin, mode?, default? }] with distinct ids other than "local";
 * at most one proxied host is the default for new work. */
export const remoteHosts = (value: unknown): RemoteHost[] => {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error("Remote hosts must be a list")
  const hosts = value.map((item) => {
    const record = item && typeof item === "object" ? (item as Record<string, unknown>) : {}
    if (typeof record.id !== "string" || !ID.test(record.id) || record.id === "local") throw new Error("Invalid remote host id")
    const label = typeof record.label === "string" && record.label.trim() ? record.label.trim().slice(0, 40) : record.id
    const mode = record.mode === "page" ? "page" : record.mode === "bridged" ? "bridged" : record.mode === "ssh" ? "ssh" : record.mode === "ssh-host" ? "ssh-host" : "proxy"
    const access = record.access && typeof record.access === "object" ? (record.access as Record<string, unknown>).keychain : undefined
    if (mode === "bridged" && (typeof access !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(access))) throw new Error("Bridged hosts need access.keychain")
    if (record.profile !== undefined && !PROFILES.includes(record.profile as string)) throw new Error("Invalid remote host profile")
    if (record.kind !== undefined && !KINDS.includes(record.kind as string)) throw new Error("Invalid remote host kind")
    if (record.look !== undefined && (typeof record.look !== "string" || !ID.test(record.look))) throw new Error("Invalid remote host look")
    const look = record.look ? { look: record.look as string } : {}
    // Proxied app hosts are Work; page and bridged hosts (behind Access) are Personal, unless configured otherwise.
    const profile = (record.profile ?? (mode === "proxy" ? "work" : "personal")) as Profile
    // SSH reads and writes arrive at the host as loopback trust; only a Personal host is reached this way (contract §5b).
    if (mode === "ssh" || mode === "ssh-host") return { id: record.id, label, origin: `ssh://${record.id}`, mode, profile: personalOnly(profile), ssh: sshTarget(record.ssh), ...(record.kind ? { kind: record.kind as HostKind } : {}), ...look } as RemoteHost
    return {
      id: record.id, label, origin: mode === "proxy" ? remoteOrigin(record.origin) : pageOrigin(record.origin), mode, profile,
      ...(mode === "bridged" ? { access: { keychain: access as string } } : {}),
      ...(record.kind ? { kind: record.kind as HostKind } : {}),
      ...(record.default === true && mode === "proxy" ? { default: true } : {}),
      ...look,
    } as RemoteHost
  })
  if (new Set(hosts.map((host) => host.id)).size !== hosts.length) throw new Error("Duplicate remote host id")
  if (hosts.filter((host) => host.default).length > 1) throw new Error("Only one default host")
  return hosts
}

/** The page hosts a bridged host replaces in the window: same origin and profile. The bridged entry is the one tab of
 * that host; the page keeps its id and partition but gets no tab, read or cookie pass, so its storage stays exactly as
 * it was (no migration). Page id -> bridged id. */
export const shadowedPages = (hosts: readonly RemoteHost[]) =>
  new Map(hosts.filter((host) => host.mode === "page").flatMap((page) => {
    const bridged = hosts.find((host) => host.mode === "bridged" && host.origin === page.origin && host.profile === page.profile)
    return bridged ? [[page.id, bridged.id] as const] : []
  }))

/** The strip tab a host's tab sits within: a proxied Work host is shown by the Work view ("local") and opened from the
 * Hosts menu; every other host (a bridged Personal host or an SSH host included) is its own strip tab with its own count. */
export const tabWithin = (host: Pick<RemoteHost, "mode" | "profile">) => host.mode === "proxy" && host.profile === "work" ? "local" : undefined

/** Upstreams for one host's listener: the Core at the root, the dashboard under /es. */
const personalOnly = (profile: Profile) => {
  if (profile !== "personal") throw new Error("SSH hosts are Personal only")
  return profile
}

const sshTarget = (value: unknown): SshTarget => {
  const record = value && typeof value === "object" ? (value as Record<string, unknown>) : {}
  const port = (item: unknown) => typeof item === "number" && Number.isInteger(item) && item >= 1 && item <= 65535
  // A leading "-" would be read by ssh as an option.
  if (typeof record.destination !== "string" || !/^(?:[a-z_][a-z0-9_-]{0,31}@)?[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(record.destination))
    throw new Error("SSH hosts need ssh.destination as user@host")
  if (!port(record.corePort) || !port(record.dashboardPort)) throw new Error("SSH hosts need ssh.corePort and ssh.dashboardPort")
  return { destination: record.destination, corePort: record.corePort as number, dashboardPort: record.dashboardPort as number }
}

export const remoteTargets = (origin: string) => ({ opencode: origin, dashboard: `${origin}/es` })

// Routes the dashboard authorizes with the operator cookie: attention, the Front desk's own files, pin writes and
// on-surface comments.
export const attentionRoute = /^\/es\/api\/(?:attention(?:\/|$)|mail\/wake$|frontdesk\/(?:memory|pointer|ignored-failures|deliverables\/seen|briefs\/[^/]+\/regenerate)$|pins\/[^/]+(?:\/order)?$|surfaces\/[a-z0-9][a-z0-9-]{0,39}\/comments$)/

const OPERATOR = "es_attention_operator"
// Cookies ignore ports, so every loopback listener sees every host's cookies: give each remote
// host's operator cookie its own name so hosts never present each other's operator session.
const operatorCookie = (id: string) => `${OPERATOR}__${id}`

/** The upstream Cookie header for a remote host: only that host's operator cookie, under the dashboard's name. */
export const remoteCookie = (header: string | undefined, id: string) => {
  const name = `${operatorCookie(id)}=`
  const value = header?.split(";").map((item) => item.trim()).find((item) => item.startsWith(name))
  return value ? `${OPERATOR}=${value.slice(name.length)}` : undefined
}

/** The browser Set-Cookie values for a remote host: only the operator cookie, renamed for that host. */
export const remoteSetCookie = (values: string[] | undefined, id: string) => {
  const renamed = (values ?? [])
    .filter((value) => value.startsWith(`${OPERATOR}=`))
    .map((value) => operatorCookie(id) + value.slice(OPERATOR.length))
  return renamed.length ? renamed : undefined
}

/** A host aggregated into the Work view: its laptop listener origin (for opening its pages) and
 * whether new work goes there by default. `readOnly`: its rows are read through this listener, but no
 * session is created or written there from this page (a pinned-SSH Personal peer until M4). */
export type WorkHost = HostLink & { default?: boolean; profile?: Profile; kind?: HostKind; readOnly?: true }

/** The hosts a bridged Personal aggregator lists to its own page: itself (where new work goes) and each
 * pinned-SSH Personal peer, read only at /hosts/<id>/ on the same listener. Never a Work host. */
export const personalWork = (self: RemoteHost, peers: RemoteHost[], origin: string): WorkHost[] => [
  { id: self.id, label: self.label, origin, profile: "personal", default: true, ...(self.kind ? { kind: self.kind } : {}) },
  ...peers.filter((peer) => peer.mode === "ssh" && peer.profile === "personal" && peer.id !== self.id)
    .map((peer): WorkHost => ({ id: peer.id, label: peer.label, origin, profile: "personal", readOnly: true, ...(peer.kind ? { kind: peer.kind } : {}) })),
]

const HOST_PATH = /^\/hosts\/([a-z][a-z0-9-]{0,31})(\/(?:oc|es)(?:\/.*)?)$/

/** A host-qualified path on the laptop listener: /hosts/<id>/oc/... or /hosts/<id>/es/... */
export const hostPath = (pathname: string) => {
  const match = HOST_PATH.exec(pathname)
  if (!match || match[1] === "local") return undefined
  return { host: match[1]!, path: match[2]! }
}
