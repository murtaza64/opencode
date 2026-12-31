import AppIntents

/// Siri: "Porter" (the app's alternative name, INAlternativeAppNames) opens the ask screen listening.
/// No phrase starts with "Tell", so the existing "Tell Instinct" shortcut is left alone.
struct SheepShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: ListenIntent(), phrases: [
            "\(.applicationName)",
            "Talk to \(.applicationName)",
            "Ask \(.applicationName)",
        ], shortTitle: "Talk to Porter", systemImageName: "mic.fill")
    }
}
