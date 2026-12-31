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
    @State private var origin = ""
    @State private var code = ""
    @State private var clientID = ""
    @State private var secret = ""
    @State private var showAccess = false
    @State private var busy = false
    @State private var error: String?

    var body: some View {
        Form {
            Section {
                Text("Pair this phone with an Electric Sheep host. Run the gateway on the host and read the pairing code from its owner-only state file.").font(.footnote).foregroundStyle(.secondary)
            }
            Section("Host") {
                TextField("sheep://pair… or http://100.64.0.2:47120", text: $origin).keyboardType(.URL).textInputAutocapitalization(.never).autocorrectionDisabled().accessibilityIdentifier("origin")
                TextField("Pairing code", text: $code).textInputAutocapitalization(.characters).autocorrectionDisabled().accessibilityIdentifier("code")
            }
            Section {
                DisclosureGroup("Cloudflare Access service token", isExpanded: $showAccess) {
                    TextField("Client ID", text: $clientID).textInputAutocapitalization(.never).autocorrectionDisabled()
                    SecureField("Client secret", text: $secret)
                }
            } footer: { Text("Only for a host behind Access. Stored in this iPhone's Keychain and sent only to the Cloudflare address, never on the home network and never to the watch.") }
            if let error { Section { Text(error).foregroundStyle(Ink.red).accessibilityIdentifier("pair-error") } }
            Section {
                Button(busy ? "Pairing…" : "Pair") {
                    busy = true; error = nil
                    Task {
                        let token = clientID.isEmpty || secret.isEmpty ? nil : AccessToken(clientID: clientID, secret: secret)
                        error = await store.pair(origin: origin, code: code, token: token)
                        busy = false
                        if error == nil { store.pendingLink = nil }
                        if error == nil && adding { dismiss() }
                    }
                }
                .disabled(busy || code.isEmpty).accessibilityIdentifier("pair")
            }
        }
        .navigationTitle(adding ? "Add a host" : "Electric Sheep")
        .onAppear { if let l = store.pendingLink { origin = l } }
        .onChange(of: store.pendingLink) { _, l in if let l { origin = l } }
    }
}
