import AppIntents
import Foundation

/// "Porter": opens the watch app on the ask screen, already listening. Shared by the watch app
/// (Siri, App Shortcuts) and its Smart Stack widget (the widget's main button runs it).
struct ListenIntent: AppIntent {
    static var title: LocalizedStringResource = "Talk to Porter"
    static var description = IntentDescription("Opens Electric Sheep on the ask screen and starts listening.")
    static var openAppWhenRun = true

    @MainActor
    func perform() async throws -> some IntentResult {
        ListenTrigger.shared.request()
        return .result()
    }
}

/// One request to start listening, consumed by the ask screen (from Siri, the widget or a sheep://listen link).
@MainActor
@Observable
final class ListenTrigger {
    static let shared = ListenTrigger()
    private(set) var token = 0
    func request() { token += 1 }
}
