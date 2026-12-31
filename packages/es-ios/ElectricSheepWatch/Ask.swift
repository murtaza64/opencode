import AVFoundation
import SwiftUI
import WatchKit
import SheepKit

/// How the ask screen reaches Porter: through the iPhone (WatchConnectivity), or, in Debug builds,
/// straight to a fixture gateway so the simulator can run the whole flow.
@MainActor
protocol PorterLink: AnyObject {
    var status: PorterStatus? { get }
    var onReply: ((WatchReply) -> Void)? { get set }
    func refresh() async
    func transcribe(id: String, clip: URL) async -> WatchReceipt
    func ask(id: String, text: String) async -> WatchReceipt
}

enum AskState: Equatable {
    case idle
    case listening(since: Date)
    case transcribing
    case heard(text: String, token: Int)
    case dictation(note: String)
    case waiting(since: Date, note: String)
    case answered(text: String, waited: Int)
    case failed(String)

    var name: String {
        switch self {
        case .idle: "idle"; case .listening: "listening"; case .transcribing: "transcribing"; case .heard: "heard"
        case .dictation: "dictation"; case .waiting: "waiting"; case .answered: "answered"; case .failed: "failed"
        }
    }
}

@MainActor
@Observable
final class AskModel {
    /// What was heard stays up this long with Cancel before it is sent.
    static var cancelWindow: Duration {
        #if DEBUG
        let ms = UserDefaults.standard.integer(forKey: "sheep.cancelMs")   // simulator journeys only: time to press Cancel
        if ms > 0 { return .milliseconds(ms) }
        #endif
        return .milliseconds(1500)
    }
    var state: AskState = .idle
    var level: Float = 0
    private(set) var currentAsk: String?
    private var token = 0
    let link: PorterLink
    let recorder = WatchRecorder()
    let speaker = Speaker()

    init(link: PorterLink) {
        self.link = link
        link.onReply = { [weak self] reply in self?.receive(reply) }
        recorder.onLevel = { [weak self] in self?.level = $0 }
        recorder.onFinish = { [weak self] clip in self?.recorded(clip) }
    }

    /// The main button: listen, or stop listening, or cancel what was heard.
    func primary() {
        switch state {
        case .listening: recorder.stop()
        case .heard: cancel()
        case .transcribing, .waiting: break
        case .dictation: break   // the button is a TextFieldLink in this state
        default: listen()
        }
    }

    func listen() {
        if case .listening = state { return }
        if let p = link.status, p.reachable, !p.canTranscribe { state = .dictation(note: PorterFailure.transcribeUnavailable.message); return }
        speaker.stop()
        Task {
            do { try await recorder.start(); state = .listening(since: .now) }
            catch { state = .failed("Can't use the microphone. \(error.localizedDescription)") }
        }
    }

    private func recorded(_ clip: URL?) {
        guard case .listening = state else { return }
        guard let clip else { state = .failed("Didn't hear anything. Nothing was sent."); return }
        state = .transcribing
        let id = UUID().uuidString
        Task {
            let r = await link.transcribe(id: id, clip: clip)
            try? FileManager.default.removeItem(at: clip)
            guard case .transcribing = state else { return }
            if r.ok, let text = r.text { heard(text) }
            else if r.code == "transcribe-unavailable" { state = .dictation(note: r.message) }
            else { state = .failed(r.message) }
        }
    }

    /// Show what was heard for 1.5 s with Cancel, then send.
    func heard(_ text: String) {
        token += 1
        let mine = token
        state = .heard(text: text, token: mine)
        Task {
            try? await Task.sleep(for: Self.cancelWindow)
            guard case .heard(_, let t) = state, t == mine else { return }
            await send(text)
        }
    }

    func cancel() { token += 1; state = .idle }

    private func send(_ text: String) async {
        let id = "watch-\(UUID().uuidString)"   // fixed for this request: the iPhone and Core never admit it twice
        currentAsk = id
        state = .waiting(since: .now, note: "")
        let r = await link.ask(id: id, text: text)
        guard currentAsk == id, case .waiting(let since, _) = state else { return }
        if r.ok { state = .waiting(since: since, note: r.message) }
        else if r.code == "queued" { state = .waiting(since: since, note: r.message) }
        else { currentAsk = nil; state = .failed(r.message) }
    }

    /// Only the reply to this screen's current request is shown; anything else is ignored.
    func receive(_ reply: WatchReply) {
        guard reply.commandID == currentAsk else { return }
        currentAsk = nil
        if let failure = reply.failure { state = .failed(PorterFailure(code: failure, message: reply.text).message); return }
        state = .answered(text: reply.text, waited: reply.waitedSeconds)
        WKInterfaceDevice.current().play(.notification)
        speaker.speak(reply.text)
    }
}

/// Records small AAC in the app itself (not the keyboard or system dictation). Stops on a second
/// press, or after 2 s of silence once speech was heard; gives up after 6 s of nothing, or 60 s in all.
@MainActor
final class WatchRecorder: NSObject, AVAudioRecorderDelegate {
    var onLevel: ((Float) -> Void)?
    var onFinish: ((URL?) -> Void)?
    private var recorder: AVAudioRecorder?
    private var timer: Timer?
    private var started = Date(), lastVoice: Date?
    static let silence: TimeInterval = 2, nothing: TimeInterval = 6, longest: TimeInterval = 60, voiceDB: Float = -38

    func start() async throws {
        #if DEBUG
        if let clip = UserDefaults.standard.string(forKey: "sheep.clip") { try startFixture(clip); return }
        #endif
        guard await AVAudioApplication.requestRecordPermission() else { throw CocoaError(.userCancelled) }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default)
        try session.setActive(true)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("ask-\(UUID().uuidString).m4a")
        let r = try AVAudioRecorder(url: url, settings: VoiceClip.recordSettings)
        r.isMeteringEnabled = true
        r.delegate = self
        guard r.record() else { throw CocoaError(.fileWriteUnknown) }
        recorder = r
        started = .now; lastVoice = nil
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.tick() } }
    }

    private func tick() {
        guard let r = recorder else { return }
        r.updateMeters()
        let db = r.averagePower(forChannel: 0)
        onLevel?(max(0, min(1, (db + 60) / 60)))
        if db > Self.voiceDB { lastVoice = .now }
        let now = Date()
        if let v = lastVoice, now.timeIntervalSince(v) >= Self.silence { stop() }
        else if lastVoice == nil, now.timeIntervalSince(started) >= Self.nothing { stop(heard: false) }
        else if now.timeIntervalSince(started) >= Self.longest { stop() }
    }

    func stop(heard: Bool = true) {
        timer?.invalidate(); timer = nil
        #if DEBUG
        if let clip = fixtureClip { fixtureClip = nil; onFinish?(clip); return }
        #endif
        guard let r = recorder else { return }
        recorder = nil
        let url = r.url
        r.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        onFinish?(heard || lastVoice != nil ? url : nil)
    }

    #if DEBUG
    /// Simulator journeys: "records" a spoken fixture clip, then stops as if 2 s of silence followed.
    private var fixtureClip: URL?
    private func startFixture(_ path: String) throws {
        let copy = FileManager.default.temporaryDirectory.appendingPathComponent("ask-\(UUID().uuidString).m4a")
        try FileManager.default.copyItem(at: URL(fileURLWithPath: path), to: copy)
        fixtureClip = copy
        var t = 0.0
        timer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                t += 0.1
                self?.onLevel?(Float(0.35 + 0.3 * sin(t * 9)))
                if t >= (UserDefaults.standard.double(forKey: "sheep.clipSeconds").nonZero ?? 2.5) { self?.stop() }
            }
        }
    }
    #endif
}

private extension Double { var nonZero: Double? { self == 0 ? nil : self } }

@MainActor
final class Speaker {
    private let synth = AVSpeechSynthesizer()
    func speak(_ text: String) {
        #if DEBUG
        if UserDefaults.standard.bool(forKey: "sheep.mute") { return }
        #endif
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .spokenAudio)
        try? AVAudioSession.sharedInstance().setActive(true)
        let u = AVSpeechUtterance(string: String(text.prefix(1200)))
        u.rate = AVSpeechUtteranceDefaultSpeechRate
        synth.speak(u)
    }
    func stop() { synth.stopSpeaking(at: .immediate) }
}

extension View {
    /// Double pinch presses this control (watchOS 11 and later). Exactly one control per state carries it.
    @ViewBuilder func pinch() -> some View {
        if #available(watchOS 11.0, *) { handGestureShortcut(.primaryAction) } else { self }
    }
}

struct AskView: View {
    @Bindable var model: AskModel
    @State private var trigger = ListenTrigger.shared

    var body: some View {
        Group {
            if case .answered(let text, let waited) = model.state { answer(text, waited) } else { ask }
        }
        .onChange(of: trigger.token) { _, _ in model.listen() }
        .onOpenURL { url in if url.host == "listen" { model.listen() } }
        .task { await model.link.refresh() }
    }

    // No scroll view until there is an answer.
    private var ask: some View {
        VStack(spacing: 6) {
            Text(header).font(.caption2).foregroundStyle(.secondary).lineLimit(2).multilineTextAlignment(.center).accessibilityIdentifier("ask-header")
            Spacer(minLength: 0)
            middle
            Spacer(minLength: 0)
            button
        }
        .padding(.horizontal, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("state-\(model.state.name)")
    }

    private var header: String {
        guard let p = model.link.status else { return "Porter" }
        return p.reachable ? "Porter · \(p.host)" : "Porter isn't reachable"
    }

    @ViewBuilder private var middle: some View {
        switch model.state {
        case .idle:
            Text(model.link.status.map { $0.reachable ? "Double pinch and talk." : $0.note } ?? "Double pinch and talk.")
                .font(.footnote).multilineTextAlignment(.center).foregroundStyle(.secondary).accessibilityIdentifier("ask-note")
        case .listening(let since):
            VStack(spacing: 4) {
                Text("Listening").font(.headline).foregroundStyle(WInk.green)
                LevelBar(level: model.level).frame(height: 6).padding(.horizontal, 16)
                TimelineView(.periodic(from: since, by: 1)) { ctx in
                    Text("\(Int(ctx.date.timeIntervalSince(since)))s · pinch to stop").font(.caption2).foregroundStyle(.secondary)
                }
            }
        case .transcribing:
            VStack(spacing: 4) { ProgressView(); Text("Transcribing on your host…").font(.caption2).foregroundStyle(.secondary) }
        case .heard(let text, let token):
            VStack(spacing: 4) {
                Text("“\(text)”").font(.footnote).multilineTextAlignment(.center).lineLimit(5).accessibilityIdentifier("ask-heard")
                CancelCountdown(token: token).frame(height: 3).padding(.horizontal, 20)
                Text("Sending…").font(.caption2).foregroundStyle(.secondary)
            }
        case .dictation(let note):
            Text(note).font(.caption2).multilineTextAlignment(.center).foregroundStyle(WInk.amber).accessibilityIdentifier("ask-note")
        case .waiting(let since, _):
            TimelineView(.periodic(from: since, by: 1)) { ctx in
                VStack(spacing: 2) {
                    Text("Porter is on it").font(.headline)
                    Text("\(Int(ctx.date.timeIntervalSince(since)))s").font(.title3.monospacedDigit()).foregroundStyle(WInk.blue).accessibilityIdentifier("ask-elapsed")
                }
            }
        case .failed(let why):
            Text(why).font(.footnote).multilineTextAlignment(.center).foregroundStyle(WInk.red).accessibilityIdentifier("ask-error")
        case .answered: EmptyView()
        }
    }

    @ViewBuilder private var button: some View {
        switch model.state {
        case .dictation:
            // The host can't transcribe: the watch's own dictation (Scribble or voice), then the same flow.
            TextFieldLink(prompt: Text("Ask Porter")) {
                Label("Dictate", systemImage: "mic.badge.plus").labelStyle(.iconOnly).font(.title3)
            } onSubmit: { text in
                let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !t.isEmpty { model.heard(t) }
            }
            .frame(width: 56, height: 56).background(Circle().fill(WInk.amber.opacity(0.3))).clipShape(Circle())
            .buttonStyle(.plain).pinch().accessibilityIdentifier("ask-dictate")
        default:
            Button(action: model.primary) {
                Image(systemName: icon).font(.title3.weight(.semibold)).frame(width: 56, height: 56)
                    .background(Circle().fill(tint.opacity(0.3)))
            }
            .buttonStyle(.plain).disabled(busy).pinch()
            .accessibilityLabel(label).accessibilityIdentifier("ask-button")
        }
    }

    private var busy: Bool { if case .transcribing = model.state { return true }; if case .waiting = model.state { return true }; return false }
    private var icon: String {
        switch model.state { case .listening: "stop.fill"; case .heard: "xmark"; case .transcribing, .waiting: "ellipsis"; default: "mic.fill" }
    }
    private var label: String {
        switch model.state { case .listening: "Stop"; case .heard: "Cancel"; case .transcribing: "Transcribing"; case .waiting: "Waiting"; default: "Talk" }
    }
    private var tint: Color {
        switch model.state { case .listening: WInk.red; case .heard: .gray; case .failed: WInk.amber; default: WInk.blue }
    }

    private func answer(_ text: String, _ waited: Int) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                Text("PORTER").font(.caption2.monospaced()).foregroundStyle(WInk.blue)
                Text(text).font(.body).accessibilityIdentifier("ask-reply")
                Text("Waited \(waited) s").font(.caption2).foregroundStyle(.secondary).accessibilityIdentifier("ask-waited")
                Button(action: model.listen) { Label("Talk", systemImage: "mic.fill").frame(maxWidth: .infinity) }
                    .tint(WInk.blue).pinch().accessibilityIdentifier("ask-again")
            }
        }
        .accessibilityIdentifier("state-answered")
    }
}

struct LevelBar: View {
    var level: Float
    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(.white.opacity(0.15))
                Capsule().fill(WInk.green).frame(width: g.size.width * CGFloat(level))
            }
        }
    }
}

/// The 1.5 s Cancel window, drawn as a bar that empties.
struct CancelCountdown: View {
    let token: Int
    @State private var progress: CGFloat = 1
    var body: some View {
        GeometryReader { g in
            ZStack(alignment: .leading) {
                Capsule().fill(.white.opacity(0.15))
                Capsule().fill(WInk.amber).frame(width: g.size.width * progress)
            }
        }
        .onAppear { progress = 1; withAnimation(.linear(duration: Double(AskModel.cancelWindow.components.seconds) + Double(AskModel.cancelWindow.components.attoseconds) / 1e18)) { progress = 0 } }
        .id(token)
    }
}
