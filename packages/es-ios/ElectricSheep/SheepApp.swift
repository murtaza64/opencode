import SwiftUI
import BackgroundTasks
import UserNotifications
import SheepKit

@main
struct SheepApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var delegate
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView(store: AppDelegate.store)
                .onOpenURL { url in if url.scheme == "sheep", url.host == "pair", PairingLink(url.absoluteString) != nil { AppDelegate.store.pendingLink = url.absoluteString } }
                .preferredColorScheme(.dark)
                .tint(Ink.blue)
        }
        .onChange(of: phase) { _, now in
            if now == .active { AppDelegate.store.nudgeNow() }
            if now == .background { AppDelegate.scheduleRefresh() }
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    @MainActor static let store: Store = {
        let s = Store()
        // Debug-only: pair a fixture gateway from launch arguments (simulator journeys).
        #if DEBUG
        let args = UserDefaults.standard
        if args.bool(forKey: "sheep.reset") { for origin in s.origins { s.forget(origin) } }
        if let origin = args.string(forKey: "sheep.origin"), let code = args.string(forKey: "sheep.code"), !s.origins.contains(Origin.normalize(origin)) {
            Task { _ = await s.pair(origin: origin, code: code, token: nil) }
        }
        if let link = args.string(forKey: "sheep.link"), let code = args.string(forKey: "sheep.code"), let parsed = PairingLink(link), !s.origins.contains(parsed.canonical) {
            let token = args.string(forKey: "sheep.clientID").map { AccessToken(clientID: $0, secret: args.string(forKey: "sheep.secret") ?? "") }
            Task { _ = await s.pair(link: link, code: code, token: token) }
        }
        #endif
        return s
    }()
    static let refreshID = "ai.opencode.sheep.refresh"

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.refreshID, using: nil) { task in
            Self.scheduleRefresh()
            let work = Task { @MainActor in PorterFollower.shared.resume(); await Self.store.refresh(); task.setTaskCompleted(success: true) }
            task.expirationHandler = { work.cancel() }
        }
        Task { @MainActor in WatchBridge.shared.start(Self.store) }
        return true
    }

    static func scheduleRefresh() {
        let request = BGAppRefreshTaskRequest(identifier: refreshID)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(request)
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [.banner, .sound] }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let key = response.notification.request.content.userInfo["record"] as? String
        await MainActor.run { Self.store.openRecordKey = key }
    }
}

struct RootView: View {
    @Bindable var store: Store
    @State private var tab = Tab.work
    enum Tab: Hashable { case work, agents, decisions, prs }

    var body: some View {
        if store.origins.isEmpty {
            NavigationStack { ConnectView(store: store, adding: false) }
        } else {
            TabView(selection: $tab) {
                NavigationStack { WorkView(store: store, showDecisions: { tab = .decisions }).sheepRoutes(store) }
                    .tabItem { Label("Work", systemImage: "house") }.tag(Tab.work)
                NavigationStack { AgentsView(store: store).sheepRoutes(store) }
                    .tabItem { Label("Agents", systemImage: "person.3") }.tag(Tab.agents)
                NavigationStack { DecisionsView(store: store).sheepRoutes(store) }
                    .tabItem { Label("Decisions", systemImage: "bell") }.tag(Tab.decisions)
                    .badge(store.open.count)
                NavigationStack { PRsView(store: store).sheepRoutes(store) }
                    .tabItem { Label("PRs", systemImage: "arrow.triangle.pull") }.tag(Tab.prs)
            }
            .onChange(of: store.openRecordKey) { _, key in if key != nil { tab = .decisions } }
            .sheet(isPresented: Binding(get: { store.pendingLink != nil }, set: { if !$0 { store.pendingLink = nil } })) {
                NavigationStack { ConnectView(store: store, adding: true) }
            }
        }
    }
}

/// The connection state, honest while offline; doubles as the entry to Hosts.
struct LinkStatus: View {
    let store: Store
    var body: some View {
        NavigationLink(value: Route.hosts) {
            switch store.link {
            case .online: Meta("updated \(Time.age(now: store.now, at: store.updatedAt))")
            case .connecting: Meta("connecting", color: Ink.amber)
            case .offline: Meta("offline · \(store.lastError?.prefix(30) ?? "retrying")", color: Ink.red)
            case .access: Meta("behind cloudflare access", color: Ink.red)
            case .unpaired: Meta("unpaired", color: Ink.red)
            }
        }
        .accessibilityIdentifier("link")
    }
}

struct ConnectView: View {
    let store: Store
    let adding: Bool
    @Environment(\.dismiss) private var dismiss
    @State private var nearby: [NearbyMac] = []
    @State private var denied = false
    @State private var picked: NearbyMac?
    @State private var pairCode = ""
    @State private var origin = ""
    @State private var code = ""
    @State private var clientID = ""
    @State private var secret = ""
    @State private var showOther = false
    @State private var busy = false
    @State private var error: String?
    @State private var browser = NearbyBrowser()

    private func run(_ work: @escaping () async -> String?) {
        busy = true; error = nil
        Task {
            error = await work()
            busy = false
            if error == nil && adding { dismiss() }
        }
    }
    private func takeLink(_ link: String?) {
        guard let link, let parsed = PairingLink(link) else { return }
        if parsed.code != nil { run { await store.pair(link: link, code: "", token: nil) } }
        else { origin = link; showOther = true }
    }

    var body: some View {
        Form {
            Section {
                Text("On the Mac, run **sheep-pair**. Scan the QR code it shows with the Camera, or pick the Mac below and type its code.").font(.footnote).foregroundStyle(.secondary)
            }
            if busy, let link = store.pendingLink, let parsed = PairingLink(link) {
                Section { HStack { ProgressView(); Text("Pairing with \(parsed.hostID)…") } }
            }
            Section("Nearby") {
                if denied {
                    Text("Sheep can't look on this network. Turn on Settings › Privacy & Security › Local Network › Sheep.").foregroundStyle(Ink.amber)
                } else if nearby.isEmpty {
                    HStack { ProgressView(); Text("Looking for a Mac running sheep-pair…").foregroundStyle(.secondary) }
                }
                ForEach(nearby) { mac in
                    Button { picked = mac; pairCode = ""; error = nil } label: {
                        HStack { Label(mac.label, systemImage: "desktopcomputer"); Spacer(); if picked == mac { Image(systemName: "checkmark") } }
                    }
                    .accessibilityIdentifier("nearby-\(mac.host)")
                }
                if let mac = picked {
                    TextField("Code shown on \(mac.label)", text: $pairCode).textInputAutocapitalization(.characters).autocorrectionDisabled().font(.body.monospaced()).accessibilityIdentifier("pair-code")
                    Button(busy ? "Pairing…" : "Pair with \(mac.label)") { run { await store.pairLocal(lan: mac.lan, pin: nil, code: pairCode, expectHost: mac.host) } }
                        .disabled(busy || LocalPairing.normalize(pairCode).count < 10).accessibilityIdentifier("pair-nearby")
                }
            }
            if let error { Section { Text(error).foregroundStyle(Ink.red).accessibilityIdentifier("pair-error") } }
            Section {
                DisclosureGroup("Other address", isExpanded: $showOther) {
                    TextField("sheep://pair… or http://100.64.0.2:47120", text: $origin).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("origin")
                    TextField("Pairing code", text: $code).textInputAutocapitalization(.characters).autocorrectionDisabled().accessibilityIdentifier("code")
                    TextField("Cloudflare Access client ID", text: $clientID).textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField("Cloudflare Access client secret", text: $secret)
                    Button(busy ? "Pairing…" : "Pair") {
                        let token = clientID.isEmpty || secret.isEmpty ? nil : AccessToken(clientID: clientID, secret: secret)
                        run { await store.pair(origin: origin, code: code, token: token) }
                    }
                    .disabled(busy || origin.isEmpty).accessibilityIdentifier("pair")
                }
            } footer: { Text("For a tailnet or Cloudflare address. An Access token stays in this iPhone's Keychain and goes only to the Cloudflare address.") }
        }
        .navigationTitle(adding ? "Add a host" : "Electric Sheep")
        .onAppear {
            browser.start(onChange: { macs in Task { @MainActor in nearby = macs; if let p = picked, !macs.contains(p) { picked = macs.first { $0.host == p.host } } } },
                          onDenied: { Task { @MainActor in denied = true } })
            takeLink(store.pendingLink)
        }
        .onDisappear { browser.stop() }
        .onChange(of: store.pendingLink) { _, l in takeLink(l) }
    }
}
