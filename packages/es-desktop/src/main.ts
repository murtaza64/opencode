import { app, BaseWindow, BrowserWindow, dialog, Menu, nativeImage, powerMonitor, safeStorage, screen, session, shell, systemPreferences } from "electron"
import path from "node:path"
import { readFile, writeFile } from "node:fs/promises"
import { serve } from "./server"
import { surfaceFinder, surfaceFrameFocused } from "./surface-find"
import { hostLook, localHost, personalWork, shadowedPages, tabWithin, type WorkHost } from "../../es-app/remote-host"
import { PERF_DIR } from "./perf-log"
import { createTranscriber, createVoice, voiceTools } from "./voice"
import { GLASSES_PICK_MS, pickDecision } from "./glasses-policy"
import { watchPageAnswer } from "./page-answer"
import { appRouteURL, externalURL, internalURL, pageArrivedCrossSite, pageNavigation, plainChromeUserAgent, restorePlan, serviceHosts, serviceOrigins, serviceSelf, startupMode, startupPlan, surfaceFrameURL } from "./policy"
import { createTabs, TITLE_BAR_HEIGHT } from "./tabs"
import { watchBadges } from "./badges"
import { muxEvents, sseEvents, watchNotifications } from "./notifier"
import { notificationsSupported, postNotice } from "./desktop-notice"
import { blurPlan, createAppearance } from "./appearance"
import { blurOffMain } from "./blur-worker"
import { createBridge, encryptedCookie, keychainAccess } from "./bridge"
import { createSshPeer } from "./ssh-peer"
import { createSshTunnel, freePort } from "./ssh-tunnel"
import { createReleaseNotes } from "./release-notes"
import { keepSessionCookies } from "./page-cookies"
import { localStateDir, pairingSources, type PairingSource } from "./pair-phone"
import { openPairPhone } from "./pair-phone-window"

app.setName("Editspace")
app.setPath("userData", process.env.ES_DESKTOP_USER_DATA ?? path.join(app.getPath("appData"), "Editspace"))
app.enableSandbox()
const startup = startupPlan(startupMode(process.env.ES_DESKTOP_START))
// Set before the app finishes launching so the opt-in start does not request activation or a dock icon.
if (process.platform === "darwin" && startup.activationPolicy) app.setActivationPolicy(startup.activationPolicy)
const opened = { ready: false, requested: false }
// Reveal a background start: a second launch may arrive before load and is queued; it then becomes regular.
const reveal = () => {
  const window = BaseWindow.getAllWindows()[0]
  if (!window || !opened.ready) {
    opened.requested = true
    return
  }
  if (process.platform === "darwin") app.setActivationPolicy("regular")
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

const start = async () => {
  if (!app.requestSingleInstanceLock()) return app.quit()
  app.on("second-instance", () => {
    if (startup.activationPolicy) {
      if (startup.revealOnReopen) reveal()
      return
    }
    const window = BaseWindow.getAllWindows()[0]
    if (window?.isMinimized()) window.restore()
    window?.show()
    window?.focus()
  })
  // `activate` also fires for the initial launch, so it is ignored (never queued) until the window
  // has loaded; only a later reopen of the running app reveals it.
  if (startup.revealOnReopen && startup.activationPolicy)
    app.on("activate", () => {
      if (opened.ready) reveal()
    })
  await app.whenReady()
  // Stable origin preserves es-app localStorage; preview/test profiles remain disposable.
  const portFile = path.join(app.getPath("userData"), "loopback-port")
  const saved = Number(await readFile(portFile, "utf8").catch(() => "0"))
  const port = Number.isInteger(saved) && saved >= 1024 && saved <= 65535 && ![4096, 7777].includes(saved) ? saved : 0
  const origins = await serviceOrigins(app.getPath("userData"), {
    OPENCODE_URL: process.env.OPENCODE_URL,
    ES_DASHBOARD_URL: process.env.ES_DASHBOARD_URL,
  })
  const voice = createVoice({
    resolve: () =>
      voiceTools({ home: app.getPath("home"), env: process.env, config: path.join(app.getPath("userData"), "voice.json") }),
    // Capture runs in a SoX child; macOS attributes it to Editspace, so ask through the app first.
    permission: async () => {
      if (process.platform !== "darwin") return true
      const access = systemPreferences.getMediaAccessStatus("microphone")
      if (access === "granted") return true
      if (access !== "not-determined") return false
      // Hidden starts are automated verification: never raise the system prompt there. The OS
      // still gates a real recorder; fixture recorders need no microphone.
      if (startupMode(process.env.ES_DESKTOP_START) === "hidden") return true
      return systemPreferences.askForMediaAccess("microphone")
    },
    temp: app.getPath("temp"),
    openSettings:
      process.platform === "darwin"
        ? () => shell.openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone")
        : undefined,
  })
  const glassesTranscriber = createTranscriber({
    resolve: () => voiceTools({ home: app.getPath("home"), env: process.env, config: path.join(app.getPath("userData"), "voice.json"), fallback: process.platform === "darwin" ? ["/usr/bin/afconvert"] : [] }),
    temp: app.getPath("temp"),
    glasses: true,
    maxSeconds: 30,
  })
  // Without a Studio look: shrinking to 24 samples and scaling back up is this app's own soft blur. With one, a real
  // blur at a work size, shown at display resolution (blurPlan).
  const blur = async (file: string, sigma?: number) => {
    const image = nativeImage.createFromPath(file)
    if (image.isEmpty()) throw new Error("Not an image")
    if (sigma === undefined) return image.resize({ width: 24, quality: "good" }).resize({ width: 640, quality: "best" }).toJPEG(70)
    const display = Math.max(...screen.getAllDisplays().map((item) => item.size.width * item.scaleFactor))
    const plan = blurPlan(image.getSize().width, sigma, display)
    const work = plan.work === image.getSize().width ? image : image.resize({ width: plan.work, quality: "best" })
    const size = work.getSize()
    const blurred = plan.sigma ? nativeImage.createFromBitmap(Buffer.from(await blurOffMain(new Uint8Array(work.toBitmap()), size.width, size.height, plan.sigma)), size) : work
    return (plan.output === size.width ? blurred : blurred.resize({ width: plan.output, quality: "best" })).toJPEG(70)
  }
  const appearance = createAppearance({
    directory: process.env.ES_APPEARANCE_DIR ?? path.join(app.getPath("home"), ".cache/wal"),
    receipt: path.join(app.getPath("userData"), "appearance-receipt.json"),
    renderer: "studio-gaussian-1",
    blur,
  })
  // Remote host problems never stop local startup: that host is left out and the reason logged.
  const configured = await serviceHosts(app.getPath("userData"), { ES_REMOTE_HOSTS: process.env.ES_REMOTE_HOSTS }).catch((error: unknown) => {
    console.error("Editspace remote hosts ignored", { message: error instanceof Error ? error.message : "Unknown error" })
    return []
  })
  // The Personal profile's look comes from its producer's private cache (descriptor + verified asset), never this
  // laptop's pywal; created only when a Personal listener exists, so Work alone is unchanged. A Personal host on a
  // listener (bridged, or a misconfigured proxy) gets this look or none, never Work's.
  const personalAppearance = configured.some((host) => host.mode !== "page" && hostLook(host).kind === "personal")
    ? createAppearance({
        directory: process.env.ES_PERSONAL_APPEARANCE_DIR ?? path.join(app.getPath("home"), ".local/share/es-profile-appearance/personal"),
        receipt: path.join(app.getPath("userData"), "appearance-receipt-personal.json"),
        renderer: "studio-gaussian-1",
        profile: "personal",
        blur,
      })
    : undefined
  // A host entry's own look ("look" in service-origins.json): a pywal-format folder WalStudio's "Save for host" writes,
  // read like this machine's ~/.cache/wal but never it. One reader per look, made when a listener first needs it.
  const hostLooks = new Map<string, ReturnType<typeof createAppearance>>()
  const lookFor = (host: (typeof configured)[number]) => {
    const look = hostLook(host)
    if (look.kind === "local") return appearance
    if (look.kind === "personal") return personalAppearance
    const made = hostLooks.get(look.name) ?? createAppearance({
      directory: path.join(process.env.ES_HOST_APPEARANCE_DIR ?? path.join(app.getPath("home"), ".local/share/es-host-appearance"), look.name),
      receipt: path.join(app.getPath("userData"), `appearance-receipt-host-${look.name}.json`),
      renderer: "studio-gaussian-1",
      blur,
    })
    hostLooks.set(look.name, made)
    return made
  }
  // This machine's own identity, reported to its pages and used as the Local row's host id.
  const self = await serviceSelf(app.getPath("userData")).catch((error: unknown) => {
    console.error("Editspace host identity ignored", { message: error instanceof Error ? error.message : "Unknown error" })
    return undefined
  })
  const selfInfo = { ...localHost, ...(self ?? {}) }
  // Hosts in the Work view (proxied app hosts; page hosts such as Personal stay their own tab), with
  // their listener origins once started. New work goes to the configured default, else the first.
  const work: WorkHost[] = []
  const personalAggregator = configured.find((host) => host.mode === "bridged" && host.profile === "personal")?.id
  if (!personalAggregator && configured.some((host) => host.mode === "ssh"))
    console.error("Editspace SSH hosts ignored", { message: "no bridged Personal host to join" })
  const workDefault = configured.find((host) => host.mode === "proxy" && host.default)?.id ?? configured.find((host) => host.mode === "proxy")?.id
  // Bundled by the build (scripts/build.ts).
  const releaseNotes = await createReleaseNotes({
    notes: path.join(app.getAppPath(), "dist/release-notes.json"),
    buildInfo: path.join(app.getAppPath(), "dist/build-info.json"),
    seen: path.join(app.getPath("userData"), "release-notes-seen.json"),
  })
  // The view each listener's page runs in, known once the window exists (Surface find enters that view's frames).
  const viewOf: { contents?: (id: string) => Electron.WebContents | undefined } = {}
  const server = await serve({
    find: surfaceFinder(() => viewOf.contents?.("local"), () => server.origin),
    // Only proxied Work hosts are reachable through /hosts/<id>; Personal (page or bridged) never is.
    peers: configured.filter((host) => host.mode === "proxy" && host.profile === "work").map((host) => ({ id: host.id, origin: host.origin })),
    hostInfo: () => ({ ...selfInfo, work }),
    appearance,
    releaseNotes,
    port,
    root: path.join(app.getAppPath(), "dist/renderer"),
    opencode: origins.opencode,
    dashboard: origins.dashboard,
    opencodeAuth: process.env.OPENCODE_SERVER_PASSWORD
      ? `Basic ${Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME ?? "opencode"}:${process.env.OPENCODE_SERVER_PASSWORD}`).toString("base64")}`
      : undefined,
    renderer: app.isPackaged ? undefined : process.env.ES_DESKTOP_RENDERER,
    voice,
    glassesTranscriber,
    perfDir: PERF_DIR,
  })
  await writeFile(portFile, new URL(server.origin).port, { mode: 0o600 })
  // Each remote execution host gets its own keyed loopback listener on a stable saved port, so its
  // origin (and with it storage, drafts and receipts) stays separate from local work across launches.
  const started = await Promise.all(
    configured.filter((host) => host.mode === "proxy" || host.mode === "bridged" || host.mode === "ssh-host").map(async (host) => {
      const file = path.join(app.getPath("userData"), `loopback-port-${host.id}`)
      // A bridged host's credentials stay in this process: its Access token from the Keychain item the
      // config names, and its gateway pairing cookie encrypted with the OS key store.
      const bridge = host.mode === "bridged" && host.access
        ? createBridge({
            origin: host.origin,
            store: {
              access: keychainAccess(host.access.keychain),
              ...encryptedCookie(path.join(app.getPath("userData"), `bridge-${host.id}.cookie`), {
                available: () => safeStorage.isEncryptionAvailable(),
                encrypt: (value) => safeStorage.encryptString(value),
                decrypt: (value) => safeStorage.decryptString(value),
              }),
            },
          })
        : undefined
      await bridge?.ready
      // An SSH host is its own instance: this machine's app against its Core and dashboard over one pinned SSH tunnel,
      // on loopback ports chosen now and kept for this launch. The tunnel connects (and reconnects) in the background;
      // until it is up the tab shows the host as offline, and local startup never waits for it.
      const tunnel = host.mode === "ssh-host" && host.ssh
        ? createSshTunnel({ host: { id: host.id, ...host.ssh }, local: { core: await freePort(), dashboard: await freePort() } })
        : undefined
      void tunnel?.start()
      // Personal hosts read over pinned SSH join the Personal aggregator (the first bridged Personal host) as its
      // /hosts/<id>/ peers; default off: none unless configured with mode "ssh".
      const sshPeers = bridge && host.profile === "personal" && host.id === personalAggregator
        ? configured.filter((item) => item.mode === "ssh" && item.ssh).map((item) => ({
            id: item.id,
            peer: createSshPeer({ host: { id: item.id, ...item.ssh! }, dir: path.join(app.getPath("userData"), "ssh") }),
          }))
        : []
      const value = Number(await readFile(file, "utf8").catch(() => "0"))
      // This listener's own origin, known once it listens; its page asks for host info only after that.
      const origin: { value?: string } = {}
      const listener = await serve({
        port: Number.isInteger(value) && value >= 1024 && value <= 65535 && ![4096, 7777, port].includes(value) ? value : 0,
        root: path.join(app.getAppPath(), "dist/renderer"),
        renderer: app.isPackaged ? undefined : process.env.ES_DESKTOP_RENDERER,
        remote: { id: host.id, origin: host.origin, ...(bridge ? { bridge } : {}), ...(tunnel ? { tunnel: tunnel.targets()! } : {}) },
        find: surfaceFinder(() => viewOf.contents?.(host.id), () => origin.value ?? ""),
        ...(sshPeers.length ? { sshPeers } : {}),
        // Dictation uses this laptop's microphone and Whisper, whichever host a tab shows.
        voice,
        // A host with its own look shows it; otherwise a Work or SSH host shows this laptop's look and any other Personal
        // host the Personal profile's look, never Work's (remote-host.ts hostLook).
        appearance: lookFor(host),
        // One app release, whichever host a tab shows: seen once, not per tab.
        releaseNotes,
        // Host tabs show placement natively, so the page needs no switcher of its own.
        // A Work host's page lists the Work hosts; the Personal aggregator lists itself and its SSH peers; any other
        // Personal page lists none. Work and Personal never see each other's hosts.
        hostInfo: () => ({ id: host.id, label: host.label, remote: true, hosts: [],
          work: host.profile === "work" ? work : sshPeers.length && origin.value ? personalWork(host, configured.filter((item) => sshPeers.some((peer) => peer.id === item.id)), origin.value) : [],
          profile: host.profile, ...(host.kind ? { kind: host.kind } : {}) }),
        perfDir: PERF_DIR,
      })
      origin.value = listener.origin
      await writeFile(file, new URL(listener.origin).port, { mode: 0o600 })
      return { ...host, server: listener, bridge, tunnel }
    }).map((started) => started.catch((error: unknown) => {
      console.error("Editspace remote host listener failed", { message: error instanceof Error ? error.message : "Unknown error" })
      return undefined
    })),
  )
  const remotes = started.filter((item) => item !== undefined)
  work.push(
    { id: selfInfo.id, label: selfInfo.label, origin: server.origin, ...(selfInfo.profile ? { profile: selfInfo.profile } : {}), ...(selfInfo.kind ? { kind: selfInfo.kind } : {}), ...(workDefault ? {} : { default: true }) },
    // Only Work hosts join the Work view; a bridged Personal host keeps its own tab.
    ...remotes.filter((host) => host.profile === "work" && host.mode === "proxy").map((host) => ({ id: host.id, label: host.label, origin: host.server.origin, profile: host.profile, ...(host.kind ? { kind: host.kind } : {}), ...(host.id === workDefault ? { default: true } : {}) })),
  )
  // A page host that a bridged host of the same origin and profile replaces gets no tab, read or cookie pass: its
  // partition stays as it was, and removing the bridged entry from config brings the page tab back unchanged.
  const shadowed = shadowedPages(configured)
  const pages = configured.filter((host) => host.mode === "page" && !shadowed.has(host.id))
  // The Local-origin listener is the Work view: it shows every Work host's rows (this machine and each
  // proxied host), so its tab reads "Work". Each proxied host keeps its own view, opened from the
  // Hosts menu. The id stays "local" because partitions, drafts and per-origin storage are keyed by it.
  const listeners = [{ id: "local", label: "Work", server }, ...remotes]
  const isolated = listenerSession("persist:editspace", server)
  const preferences = (partition: Electron.Session): Electron.WebPreferences => ({
    backgroundThrottling: startup.backgroundThrottling,
    session: partition,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
  })
  const frame = {
    title: "Editspace",
    width: 1440,
    height: 960,
    minWidth: 640,
    minHeight: 480,
    backgroundColor: "#171819",
    show: false,
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hidden" as const,
          trafficLightPosition: { x: 12, y: 14 },
          titleBarOverlay: { height: TITLE_BAR_HEIGHT },
        }
      : {}),
  }
  // Without other hosts the window is exactly the local app; with them, host tabs sit above one view per host.
  const window = remotes.length || pages.length ? new BaseWindow(frame) : new BrowserWindow({ ...frame, webPreferences: preferences(isolated) })
  const openExternal = async (value: string) => {
    const url = externalURL(value)
    if (!url || window.isDestroyed()) return
    await shell.openExternal(url)
  }
  const tabs = window instanceof BrowserWindow
    ? undefined
    : createTabs(window, [
        { id: "local", label: "Work", url: server.origin, session: isolated, kind: "app" as const, guard: (contents) => guardListener(contents, server.origin, true) },
        ...remotes.map((host) => ({
          id: host.id,
          label: host.label,
          url: host.server.origin,
          session: listenerSession(`persist:editspace-host-${host.id}`, host.server),
          kind: "app" as const,
          guard: (contents: Electron.WebContents) => guardListener(contents, host.server.origin, false),
          // A proxied Work host is shown by the Work view; a bridged Personal host or an SSH host is its own tab and count.
          within: tabWithin(host),
        })),
        ...pages.map((host) => ({ id: host.id, label: host.label, url: `${host.origin}/`, session: pageSession(`persist:editspace-host-${host.id}`), kind: "page" as const, guard: (contents: Electron.WebContents) => guardPage(contents, host.origin) })),
      ], preferences, path.join(app.getAppPath(), "dist/page-guard.cjs"))
  const localContents = window instanceof BrowserWindow ? window.webContents : tabs!.contents("local")
  viewOf.contents = (id) => (tabs ? tabs.contents(id) : id === "local" ? localContents : undefined)
  // A wake or a display change can leave a live renderer with nothing painted: repaint the shown view only.
  const repaint = () => { if (window.isDestroyed()) return; if (tabs) tabs.repaint(); else localContents.invalidate() }
  powerMonitor.on("resume", repaint)
  screen.on("display-metrics-changed", repaint)
  if (process.platform === "darwin")
    localContents.on("did-finish-load", () => {
      if (tabs) return
      void localContents.insertCSS(
        "body:not(:has(#root))::before { content: ''; position: fixed; top: 0; left: 84px; right: 0; height: 44px; -webkit-app-region: drag; }",
      )
    })
  // One host's app listener: same-origin navigation stays; app links to local ports belong to the Local
  // tab, and Work view links to another host's listener open in that host's own tab and partition.
  function guardListener(contents: Electron.WebContents, origin: string, local: boolean) {
    // Cmd/Ctrl+F typed inside a Surface frame never reaches the app's own key handler (the frame is another origin):
    // hand it to the reader, which opens its find bar.
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || !(input.meta || input.control) || input.alt || input.shift || input.key.toLowerCase() !== "f") return
      if (!surfaceFrameFocused(contents.focusedFrame, contents.mainFrame)) return
      event.preventDefault()
      void contents.mainFrame.executeJavaScript('window.dispatchEvent(new CustomEvent("editspace-surface-find"))').catch(() => undefined)
    })
    const open = (url: string) => {
      const target = listeners.find((item) => item.server.origin !== origin && item.id !== "local" && URL.parse(url)?.origin === item.server.origin)
      const hosted = target && appRouteURL(url, target.server.origin)
      if (target && hosted && tabs) {
        tabs.select(target.id)
        void tabs.contents(target.id).loadURL(hosted)
        return true
      }
      const route = appRouteURL(url, local ? origin : server.origin)
      if (!route) return false
      if (local) void contents.loadURL(route)
      else {
        tabs?.select("local")
        void localContents.loadURL(route)
      }
      return true
    }
    contents.setWindowOpenHandler(({ url }) => {
      // The renderer navigates plain clicks on app links itself; this covers new-window opens of app routes.
      if (!open(url)) void openExternal(url).catch(() => console.error("External browser unavailable"))
      return { action: "deny" }
    })
    contents.on("will-navigate", (event, url) => {
      if (internalURL(url, origin)) return
      event.preventDefault()
      if (!open(url) && !listeners.some((item) => new URL(item.server.origin).host === URL.parse(url)?.host))
        void openExternal(url).catch(() => console.error("External browser unavailable"))
    })
    contents.on("will-redirect", (event, url) => {
      if (!internalURL(url, origin)) event.preventDefault()
    })
    contents.on("will-frame-navigate", (event) => {
      // Subframes may only show Front Desk surfaces, which the server sandboxes.
      if (!event.isMainFrame && !surfaceFrameURL(event.url, origin)) event.preventDefault()
    })
    contents.on("will-attach-webview", (event) => event.preventDefault())
    // Chromium re-fires this as devices are discovered, each time with a fresh callback; only the latest one counts.
    // Exactly one callback ends the request: the matching temple, or "" (cancel) off the Glasses page or on timeout.
    let pick: { callback: (deviceId: string) => void; timer: ReturnType<typeof setTimeout> } | undefined
    // A cancel reaches the page only as "User cancelled"; the reason goes on the document first so it can say why.
    const tellPage = (reason: string) =>
      contents.mainFrame.executeJavaScript(`document.documentElement.dataset.glassesPickResult = ${JSON.stringify(reason)}`).catch(() => undefined)
    const finishPick = async (deviceId: string, reason = "") => {
      if (!pick) return
      clearTimeout(pick.timer)
      const { callback } = pick
      pick = undefined
      if (reason) await Promise.race([tellPage(reason), new Promise<void>(resolve => setTimeout(resolve, 200))])
      callback(deviceId)
    }
    // The route comes from the main frame's own location at pick time: a same-document route change (the title-bar
    // toggle opening /glasses in the click that picks) reaches the page before contents.getURL() reports it. The
    // listener's origin is still checked against contents.getURL(), so the gate stays "Glasses page, this origin".
    contents.on("select-bluetooth-device", (event, devices, callback) => {
      event.preventDefault()
      pick = pick ? { ...pick, callback } : { callback, timer: setTimeout(() => void finishPick("", "timeout"), GLASSES_PICK_MS) }
      void contents.mainFrame.executeJavaScript("({ href: location.href, side: document.documentElement.dataset.glassesSide ?? '' })").then((value: unknown) => {
        if (pick?.callback !== callback) return
        const page = value as { href?: unknown; side?: unknown } | undefined
        const decision = pickDecision({ contentsURL: contents.getURL(), pageHref: page?.href, side: page?.side, devices, origin })
        if (decision.kind === "refuse") return void finishPick("", "not-glasses-page")
        if (decision.kind === "pick") void finishPick(decision.deviceId)
      }, () => { if (pick?.callback === callback) void finishPick("", "timeout") })
    })
    showRendererLoss(contents, origin)
  }
  // A host's own served page: its origin and its sign-in flow stay in the tab; other links open externally.
  function guardPage(contents: Electron.WebContents, origin: string) {
    // A navigation that has not committed after PAGE_ANSWER_MS (a host or network that accepts and never answers) shows
    // the failure page with Try again, instead of a blank view until Chromium gives up. A commit, any failure, or a
    // navigation refused below clears it.
    const answer = watchPageAnswer(contents, PAGE_ANSWER_MS, () =>
      void contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pageFailure(origin, `no answer in ${PAGE_ANSWER_MS / 1000} s`))}`))
    contents.setWindowOpenHandler(({ url }) => {
      void openExternal(url).catch(() => console.error("External browser unavailable"))
      return { action: "deny" }
    })
    contents.on("will-navigate", (event, url) => {
      if (pageNavigation(url, origin)) return
      event.preventDefault()
      answer.refused()
      // Host only: names a sign-in step the tab does not allow yet, without its path or query.
      console.info("Editspace page tab sent a navigation to the browser", { host: URL.parse(url)?.host ?? "unknown" })
      void openExternal(url).catch(() => console.error("External browser unavailable"))
    })
    contents.on("will-attach-webview", (event) => event.preventDefault())
    // Back from a sign-in service: load the page again from its own site so its Strict session cookie
    // is sent; otherwise a paired gateway shows its pairing page (or the app sits signed out).
    const visit = { previous: undefined as string | undefined }
    contents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) visit.previous = contents.getURL() || visit.previous
    })
    contents.on("did-navigate", (_event, url) => {
      const previous = visit.previous
      visit.previous = url
      // A fresh load, not reload(): Chromium keeps a reloaded navigation's cross-site status.
      if (pageArrivedCrossSite(previous, url, origin)) void contents.loadURL(url)
    })
    // A page that cannot load, or whose renderer is gone, says so in the tab with Try again; it never stays blank.
    contents.on("did-fail-load", (_event, code, description, url, mainFrame) => {
      if (!mainFrame || code === -3 || url.startsWith("data:")) return
      void contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pageFailure(origin, description))}`)
    })
    showRendererLoss(contents, origin)
  }
  if (window instanceof BrowserWindow) guardListener(window.webContents, server.origin, true)
  // Pair a Phone: this machine's gateway, plus each host with an owner SSH destination in
  // service-origins.json "pairing". Read once at startup, like the host list.
  const pairable: { id: string; label: string; source: PairingSource }[] = await readFile(path.join(app.getPath("userData"), "service-origins.json"), "utf8")
    .then((text) => pairingSources(JSON.parse(text)), () => new Map<string, PairingSource>())
    .then((sources) => [
      { id: "local", label: "Local", source: { kind: "local" as const, dir: localStateDir({ XDG_STATE_HOME: process.env.XDG_STATE_HOME }, app.getPath("home")) } },
      ...configured.flatMap((host) => { const source = sources.get(host.id); return source ? [{ id: host.id, label: host.label, source }] : [] }),
    ])
  const pairMenu = { label: "Pair a Phone", submenu: pairable.map((host) => ({ label: `${host.label}…`, click: () => openPairPhone(host, host.source, window) })) }
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: "appMenu" },
      { role: "editMenu" },
      {
        role: "viewMenu",
        submenu: [
          // Under host tabs the window has no page of its own, so the reload roles would do nothing: reload the shown host.
          ...(tabs
            ? [{ label: "Reload", accelerator: "CommandOrControl+R", click: () => tabs.shownContents().reload() },
                { label: "Force Reload", accelerator: "Shift+CommandOrControl+R", click: () => tabs.shownContents().reloadIgnoringCache() }]
            : ([{ role: "reload" }, { role: "forceReload" }] as const)),
          // Under host tabs, zoom applies to the shown host and re-fits its header beside the tabs.
          ...(tabs
            ? ([["resetzoom", "Actual Size", "CommandOrControl+0", () => 1], ["zoomin", "Zoom In", "CommandOrControl+Plus", (z: number) => Math.min(3, z + 0.1)], ["zoomout", "Zoom Out", "CommandOrControl+-", (z: number) => Math.max(0.5, z - 0.1)]] as const).map(([id, label, accelerator, next]) => ({
                id,
                label,
                accelerator,
                click: () => {
                  const contents = tabs.shownContents()
                  contents.setZoomFactor(Math.round(next(contents.getZoomFactor()) * 100) / 100)
                  tabs.refresh()
                },
              }))
            : ([{ role: "resetZoom" }, { role: "zoomIn" }, { role: "zoomOut" }] as const)),
          { role: "togglefullscreen" },
        ],
      },
      // Host tabs: Cmd+Ctrl+1..9 selects a host; the native menu also reads hosts to VoiceOver.
      {
        label: "Hosts",
        submenu: [
          ...(tabs
            ? tabs.hosts().slice(0, 9).map((host, index) => ({
                label: host.label,
                accelerator: `${process.platform === "darwin" ? "Command+Control" : "Control+Alt"}+${index + 1}`,
                click: () => tabs.select(host.id),
              }))
            : []),
          ...(tabs ? [{ type: "separator" as const }] : []),
          pairMenu,
          // Forget pairing (h-r N3): drops this machine's gateway pairing for a bridged host; its tab then offers pairing.
          ...remotes.flatMap((host) => (host.bridge ? [{
            label: `Forget ${host.label} Pairing`,
            click: () => void host.bridge!.forget().then(() => {
              if (tabs?.selected() === host.id) void tabs.shownContents().loadURL(host.server.origin)
            }, () => undefined),
          }] : [])),
        ],
      },
      {
        role: "windowMenu",
        // Reserve Command+M for the composer's target cycle, retaining the menu action.
        submenu:
          process.platform === "darwin"
            ? [{ role: "minimize", accelerator: "" }, { role: "zoom" }, { type: "separator" }, { role: "front" }]
            : undefined,
      },
    ]),
  )
  const state = { closing: false }
  app.on("before-quit", (event) => {
    if (state.closing) return
    event.preventDefault()
    state.closing = true
    appearance.close()
    personalAppearance?.close()
    for (const look of hostLooks.values()) look.close()
    for (const partition of tabs?.sessions() ?? [isolated]) partition.flushStorageData()
    // Personal sign-in survives the restart (page-cookies.ts); every partition's cookies reach disk before quit.
    const pageSessions = pages.map((host) => session.fromPartition(`persist:editspace-host-${host.id}`))
    const cookies = Promise.allSettled(pageSessions.map((partition) => keepSessionCookies(partition)))
      .then(() => Promise.allSettled((tabs?.sessions() ?? [isolated]).concat(pageSessions).map((partition) => partition.cookies.flushStore())))
    void Promise.allSettled([cookies, voice.close()])
      .finally(() => Promise.allSettled([...listeners.map((item) => item.server.close()), ...remotes.map((item) => item.tunnel?.stop())]))
      .finally(() => app.quit())
  })
  app.on("window-all-closed", () => app.quit())
  process.on("SIGTERM", () => app.quit())
  process.on("SIGINT", () => app.quit())
  // A publisher's capture of the views open before a graceful quit: those views reopen on their routes, and the shown
  // one is selected. Drafts, receipts and preferences come back on their own (persistent partitions, stable ports).
  const restore = process.env.ES_DESKTOP_RESTORE
    ? restorePlan(await readFile(process.env.ES_DESKTOP_RESTORE, "utf8").then((text) => JSON.parse(text) as unknown).catch(() => undefined),
        [...listeners.map((item) => ({ id: item.id, origin: item.server.origin, kind: "app" as const, start: item.server.origin })),
          ...pages.map((host) => ({ id: host.id, origin: new URL(host.origin).origin, kind: "page" as const, start: `${host.origin}/` }))], shadowed)
    : undefined
  if (restore?.dropped) console.info("Editspace restore dropped views of replaced page hosts", { count: restore.dropped })
  if (process.env.ES_DESKTOP_RESTORE && !restore) console.error("Editspace restore ignored: invalid or unreadable record")
  if (tabs) {
    restore?.views.forEach((item) => tabs.open(item.id, item.url))
    tabs.select(restore?.selected ?? "local")
    // Inactive tabs show each host's open decisions from a small summary read, never a hidden page.
    const badges = watchBadges([
      { id: "local", read: (path) => fetch(`${server.origin}${path}`, { headers: { "x-editspace-key": server.key, origin: server.origin }, redirect: "error", signal: AbortSignal.timeout(10_000) }) },
      ...remotes.map((host) => ({ id: host.id, read: (path: string) => fetch(`${host.server.origin}${path}`, { headers: { "x-editspace-key": host.server.key, origin: host.server.origin }, redirect: "error", signal: AbortSignal.timeout(10_000) }) })),
      // A page host is read with its own partition (its own sign-in), on its own origin, read-only.
      ...pages.map((host) => ({ id: host.id, read: (path: string) => session.fromPartition(`persist:editspace-host-${host.id}`).fetch(`${host.origin}${path}`, { credentials: "include", redirect: "error", signal: AbortSignal.timeout(10_000) }) })),
    ], (id, badge, reason) => tabs.setBadge(id, badge, reason), undefined, () => window.isVisible() && !window.isMinimized())
    for (const event of ["show", "restore", "focus"] as const) window.on(event as "show", badges.refresh)
    app.on("before-quit", badges.stop)
  }
  // OS notifications for decisions and permission/question requests, while Editspace runs and its
  // window is not focused. Off unless ES_DESKTOP_NOTIFY=1 until the macOS permission prompt is tested.
  if (process.env.ES_DESKTOP_NOTIFY === "1" && notificationsSupported()) {
    // The listener key stays in the main process: never in the renderer or a notification.
    const listen = (id: string, listener: typeof server) => {
      const read = (path: string, signal?: AbortSignal) => fetch(`${listener.origin}${path}`, { headers: { "x-editspace-key": listener.key, origin: listener.origin }, redirect: "error", signal })
      return { id, base: listener.origin, read, events: muxEvents(listener.origin, listener.key) }
    }
    const hosts = [
      listen("local", server),
      ...remotes.map((host) => listen(host.id, host.server)),
      // A page host is read with its own partition (its own sign-in), on its own origin. A sign-in
      // redirect or refusal leaves it unavailable; a notification never follows or opens sign-in.
      ...pages.map((host) => {
        const read = (path: string, signal?: AbortSignal) => session.fromPartition(`persist:editspace-host-${host.id}`).fetch(`${host.origin}${path}`, { credentials: "include", redirect: "manual", signal })
        return { id: host.id, base: host.origin, read, events: sseEvents(read) }
      }),
    ]
    const notifications = watchNotifications(hosts, {
      focused: (host) => window.isFocused() && (!tabs || tabs.selected() === host),
      show: (notice) =>
        postNotice(notice, () => {
          const base = hosts.find((host) => host.id === notice.host)?.base
          if (!base) return
          reveal()
          tabs?.select(notice.host)
          const target = notice.route ? new URL(notice.route, base) : undefined
          if (target?.origin === new URL(base).origin) void (tabs ? tabs.contents(notice.host) : localContents).loadURL(target.href)
        }),
    })
    app.on("before-quit", notifications.stop)
  }
  // Without host tabs the window is the Work view itself: it opens on the restored route when a capture named one.
  await (tabs ? new Promise<void>((resolve) => localContents.once("did-finish-load", () => resolve()))
    : localContents.loadURL(restore?.views.find((item) => item.id === "local")?.url ?? server.origin).catch(abortedByNewerNavigation))
  opened.ready = true
  if (startup.showOnLoad) window.show()
  else if (opened.requested) reveal()
  console.info(`Editspace listening at ${server.origin} (native session only)`)
  remotes.forEach((item) => console.info(`Editspace ${item.label} listening at ${item.server.origin} (native session only)`))
  pages.forEach((item) => console.info(`Editspace ${item.label} tab shows ${item.origin}`))
}

/** The first load's outcome never fails startup. A newer navigation (a notification click or an opened route during
 * launch) replaces it, and Electron then rejects the first loadURL with ERR_ABORTED, or with the newer load's own error
 * (seen: ERR_FAILED for the newer URL). The window already shows whatever loaded or the server's offline page; a
 * startup error box here would block the main process behind a modal with a working window behind it. */
const abortedByNewerNavigation = (error: unknown) => {
  const record = error as { code?: unknown; errno?: unknown } | null
  console.error("Editspace first load did not complete; continuing", { code: typeof record?.code === "string" ? record.code : undefined })
}

void start().catch((error: unknown) => {
  console.error("Editspace startup failed", { message: error instanceof Error ? error.message : "Unknown error" })
  dialog.showErrorBox(
    "Editspace could not start",
    "Check service origins and the renderer build. If the saved loopback port is occupied, retry after it becomes free. No attached service was started or stopped.",
  )
  app.exit(1)
})

// A laptop listener's partition: requests reach only that listener, carrying its capability key.
const listenerSession = (partition: string, listener: { origin: string; key: string }) => {
  const result = session.fromPartition(partition)
  const own = (value: string) => {
    const url = URL.parse(value)
    return !!url && ["http:", "ws:"].includes(url.protocol) && url.host === new URL(listener.origin).host
  }
  // The glasses mic streams over Bluetooth, so no page needs browser microphone access.
  result.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  result.setPermissionCheckHandler(() => false)
  result.on("will-download", (event) => event.preventDefault())
  result.webRequest.onBeforeRequest((details, callback) => {
    // The failure page (main.ts showRendererLoss) is a data: document loaded by this process.
    callback({ cancel: !own(details.url) && !details.url.startsWith("data:text/html") })
  })
  result.webRequest.onBeforeSendHeaders((details, callback) => {
    // The renderer never receives the capability protecting the loopback listener.
    if (own(details.url)) details.requestHeaders["x-editspace-key"] = listener.key
    callback({ requestHeaders: details.requestHeaders })
  })
  return result
}

// A remote page's partition: secure web only, so it can never reach this machine's loopback services.
const pageSession = (partition: string) => {
  const result = session.fromPartition(partition)
  // Sign-in providers (Google) refuse embedded-framework user agents; a page tab presents as plain Chrome.
  result.setUserAgent(plainChromeUserAgent(result.getUserAgent(), app.getName()))
  result.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  result.setPermissionCheckHandler(() => false)
  result.on("will-download", (event) => event.preventDefault())
  result.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !/^(https|wss|data|blob):/.test(details.url) })
  })
  return result
}

// A view whose renderer is gone (crash, out of memory, killed) shows the failure page with Try again (a fresh load of
// its own origin) instead of a blank view; its partition, cookies and storage are untouched.
/** How long a page host's navigation may go without an answer before its tab says so. */
const PAGE_ANSWER_MS = Number(process.env.ES_DESKTOP_PAGE_ANSWER_MS) || 20_000

const showRendererLoss = (contents: Electron.WebContents, origin: string) => {
  contents.on("render-process-gone", (_event, details) => {
    if (details.reason === "clean-exit" || contents.isDestroyed()) return
    void contents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(pageFailure(origin, `renderer ${details.reason}`))}`)
  })
  // Try again on the failure page loads the view's own origin from this process: a link from a data: document would
  // arrive cross-site, which a listener refuses and which withholds a page host's Strict cookies.
  contents.on("will-navigate", (event, url) => {
    if (!contents.getURL().startsWith("data:") || URL.parse(url)?.origin !== origin) return
    event.preventDefault()
    void contents.loadURL(url)
  })
}

const pageFailure = (origin: string, reason: string) => {
  const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
  return `<!doctype html><html lang="en" dir="ltr"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Page unavailable</title><style>body{font:16px system-ui;background:#111113;color:#cdd6f4;margin:0;padding:10vh 8vw}p{color:#a6adc8;line-height:1.6}a{color:#89b4fa}code{direction:ltr;unicode-bidi:isolate}</style><h1>Page unavailable</h1><p><bdi dir="ltr">${escape(new URL(origin).host)}</bdi> did not load (<code>${escape(reason)}</code>). Nothing on this machine changed.</p><p><a href="${escape(origin)}/">Try again</a></p></html>`
}
