import AppIntents

/// App Shortcuts (plan 10.5): Siri, Spotlight and the Action button reach these without setup.
struct PadSyncShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(intent: ReviewCardsIntent(), phrases: ["Review cards in \(.applicationName)", "\(.applicationName) cards"],
                    shortTitle: "Review cards", systemImageName: "rectangle.on.rectangle.angled")
        AppShortcut(intent: TakePhotoIntent(), phrases: ["Take a photo with \(.applicationName)", "\(.applicationName) capture"],
                    shortTitle: "Take a photo", systemImageName: "camera")
        AppShortcut(intent: RecordVoiceNoteIntent(), phrases: ["Record a voice note in \(.applicationName)"],
                    shortTitle: "Voice note", systemImageName: "mic")
    }
}
