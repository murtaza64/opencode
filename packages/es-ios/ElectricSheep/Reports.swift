import SwiftUI
import WebKit
import PDFKit
import SheepKit

struct ReportsView: View {
    @Bindable var store: Store
    var body: some View {
        let reports = store.surfaces
        let byHost = Dictionary(grouping: reports) { Origin.normalize($0.origin) }
        List {
            if store.multiHost {
                ForEach(store.origins.filter { byHost[$0] != nil }, id: \.self) { o in
                    Section("\(store.hostLabel(o)) · \(byHost[o]!.count)") { ForEach(byHost[o]!, id: \.key) { s in NavigationLink(value: Route.report(s.key)) { SurfaceRow(store: store, surface: s) } } }
                }
            } else {
                ForEach(reports, id: \.key) { s in NavigationLink(value: Route.report(s.key)) { SurfaceRow(store: store, surface: s) } }
            }
            if reports.isEmpty { Text(store.home.flatMap { store.hosts[$0]?.surfacesError }.map { "Reports are not available from this host: \($0)" } ?? "No reports published yet.").foregroundStyle(.secondary) }
            let silent = store.fleet.filter { $0.reach != .ok && $0.reach != .unknown }
            if !silent.isEmpty { Meta("not answering: \(silent.map { "\($0.label) (\($0.reach.rawValue))" }.joined(separator: ", ")); their reports are missing here", color: Ink.amber) }
        }
        .accessibilityIdentifier("reports")
        .navigationTitle("Reports")
    }
}

/// One report, read-only: opening never marks it seen. Navigation stays inside the report's own
/// capability prefix; other http(s) links open in Safari after confirmation; PDFs render natively.
struct ReportView: View {
    let store: Store
    let key: String
    @State private var scope: URL?
    @State private var error: String?
    @State private var notice: String?
    @State private var pdf: Data?
    @State private var title: String?
    @State private var external: URL?
    @State private var reload = 0
    @Environment(\.openURL) private var openURL

    var body: some View {
        let (origin, id) = Reports.parse(key, primary: store.home ?? "")
        let surface = store.surfaces.first { $0.key == key }
        let host = store.hostLabel(origin)
        VStack(spacing: 0) {
            Meta([host, title, surface?.owner, surface?.purpose, surface.map { "rev \($0.revision)" }].compactMap { $0 }.joined(separator: " · ")).padding(.vertical, 4)
            if let h = surface?.health, h.state == "error" || h.state == "unreachable" {
                Text("The host reports this as \(h.state)\(h.detail.map { ": \($0)" } ?? ""). What it last served may still open.").font(.footnote).foregroundStyle(Ink.amber).padding(.horizontal)
            }
            if let notice { Text(notice).font(.footnote).foregroundStyle(Ink.amber).padding(.horizontal) }
            if let error { Text(error).foregroundStyle(Ink.red).padding().accessibilityIdentifier("report-error"); Spacer() }
            else if let pdf { PDFRepresentable(data: pdf).accessibilityIdentifier("report-pdf") }
            else if let scope {
                ReportWeb(scope: scope, reload: reload, title: $title, onPDF: { url in Task { await openPDF(url, origin: origin) } }, onExternal: { external = $0 }, onBlocked: { notice = "Blocked: \($0.host ?? $0.absoluteString)" })
                    .accessibilityIdentifier("report")
            } else { ProgressView("Opening…").frame(maxHeight: .infinity) }
        }
        .navigationTitle(surface?.title ?? title ?? id).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if pdf != nil { ToolbarItem { Button("Back to report") { pdf = nil } } }
            ToolbarItem { Button("Reload", systemImage: "arrow.clockwise") { if scope == nil || error != nil { Task { await resolve(origin, id) } } else { reload += 1 } }.accessibilityIdentifier("report-reload") }
        }
        .task(id: key) { await resolve(origin, id) }
        .confirmationDialog("Open in Safari?", isPresented: Binding(get: { external != nil }, set: { if !$0 { external = nil } }), titleVisibility: .visible) {
            Button("Open \(external?.host ?? "")") { if let u = external { openURL(u) }; external = nil }
            Button("Stay", role: .cancel) { external = nil }
        } message: { Text(external?.absoluteString ?? "") }
    }

    private func resolve(_ origin: String, _ id: String) async {
        error = nil
        let api = store.api(origin)
        do {
            let src = try await api.surfaceAddress(id)
            guard let s = Reports.scope(origin: api.origin, src: src) else { error = "The host returned an unexpected report address"; return }
            // The gateway serves reports under CSP sandbox (no downloads): a PDF entry is fetched and shown natively.
            var head = try api.gateway.makeRequest("HEAD", "/"); head.url = s
            let type = try? await api.gateway.send(head).1.value(forHTTPHeaderField: "Content-Type")
            if Reports.isPDF(scope: s, url: s, mime: type), type != nil { await openPDF(s, origin: origin) }
            scope = s
        } catch { self.error = Reports.failure(error, host: store.hostLabel(origin)) }
    }

    private func openPDF(_ url: URL, origin: String) async {
        do {
            let (data, _) = try await store.api(origin).gateway.bytes(url)
            pdf = data
        } catch { notice = "Could not open the PDF: \(error.localizedDescription)" }
    }
}

struct ReportWeb: UIViewRepresentable {
    let scope: URL
    let reload: Int
    @Binding var title: String?
    let onPDF: (URL) -> Void
    let onExternal: (URL) -> Void
    let onBlocked: (URL) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }
    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()       // no cookies or storage shared with anything
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        let web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = context.coordinator
        web.allowsBackForwardNavigationGestures = true   // slides and fragments go back first
        web.isOpaque = false; web.backgroundColor = .black
        web.load(URLRequest(url: scope))
        context.coordinator.observe(web)
        return web
    }
    func updateUIView(_ web: WKWebView, context: Context) {
        if context.coordinator.reloads != reload { context.coordinator.reloads = reload; web.reload() }
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        let parent: ReportWeb
        var reloads = 0
        private var titleObservation: NSKeyValueObservation?
        init(_ parent: ReportWeb) { self.parent = parent; self.reloads = parent.reload }
        func observe(_ web: WKWebView) { titleObservation = web.observe(\.title) { [weak self] w, _ in DispatchQueue.main.async { self?.parent.title = w.title.flatMap { $0.isEmpty ? nil : $0 } } } }
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let url = action.request.url else { return .cancel }
            if action.targetFrame?.isMainFrame == false { return Reports.navigation(scope: parent.scope, to: url) == .allow ? .allow : .cancel }
            switch Reports.navigation(scope: parent.scope, to: url) {
            case .allow:
                if Reports.isPDF(scope: parent.scope, url: url, mime: nil) { await MainActor.run { parent.onPDF(url) }; return .cancel }
                return .allow
            case .external(let u): await MainActor.run { parent.onExternal(u) }; return .cancel
            case .block: await MainActor.run { parent.onBlocked(url) }; return .cancel
            }
        }
        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
            if let url = response.response.url, Reports.isPDF(scope: parent.scope, url: url, mime: response.response.mimeType) { await MainActor.run { parent.onPDF(url) }; return .cancel }
            return .allow
        }
    }
}

struct PDFRepresentable: UIViewRepresentable {
    let data: Data
    func makeUIView(context: Context) -> PDFView {
        let v = PDFView(); v.autoScales = true; v.displayMode = .singlePageContinuous; v.backgroundColor = .black
        v.document = PDFDocument(data: data)
        return v
    }
    func updateUIView(_ v: PDFView, context: Context) {}
}

struct HostsView: View {
    @Bindable var store: Store
    @State private var adding = false
    @State private var forgetting: String?
    var body: some View {
        List {
            Section {
                ForEach(store.fleet) { h in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            StatusDot(status: h.reach == .ok ? "idle" : "error", size: 7)
                            if let s = Hosts.symbol(h.verifiedID) { Image(systemName: s) }
                            Text(h.label)
                            if h.origin == store.home { Meta("home · front desk", color: Ink.blue) }
                        }
                        Meta(h.origin)
                        Meta(h.reach == .ok ? "reachable · seen \(Time.age(now: store.now, at: h.lastSeen))" : "\(h.reach.rawValue)\(h.error.map { " · \($0)" } ?? "")", color: h.reach == .ok ? Ink.muted : Ink.amber)
                    }
                    .swipeActions {
                        Button("Forget", role: .destructive) { forgetting = h.origin }
                        if h.origin != store.home { Button("Make home") { store.makeHome(h.origin) }.tint(Ink.blue) }
                    }
                }
                Button("Add a host", systemImage: "plus") { adding = true }.accessibilityIdentifier("add-host")
            } header: { Text("Hosts") } footer: { Text("Every paired host is read on its own; an unreachable host only dims its own row. Front Desk lives on the home host.") }
            Section {
                Toggle("Notify me about new decisions", isOn: Binding(get: { store.notificationsOn }, set: { on in Task { await store.setNotifications(on) } })).accessibilityIdentifier("toggle-notifications")
            } footer: { Text("Checked while the app is open and during background refresh. Permission is asked only when you turn this on.") }
            Section { Button("Refresh now") { Task { await store.refresh() } } }
            Section { Meta("Electric Sheep \(Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "") (\(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? ""))") }
        }
        .navigationTitle("Hosts")
        .sheet(isPresented: $adding) { NavigationStack { ConnectView(store: store, adding: true) } }
        .confirmationDialog("Forget \(forgetting.map(store.hostLabel) ?? "")?", isPresented: Binding(get: { forgetting != nil }, set: { if !$0 { forgetting = nil } }), titleVisibility: .visible) {
            Button("Forget host", role: .destructive) { if let o = forgetting { store.forget(o) }; forgetting = nil }
        } message: { Text("This phone's pairing for that host is deleted. Other hosts stay paired.") }
    }
}
