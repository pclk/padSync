import AppIntents
import Foundation

// System entry points (plan 10.5): App Shortcuts and the Control Center capture button. Each opens
// padSync at a padsync:// link, so they go through the app's one route (AppModel.route) and need no
// App Group or shared state (free signing team, D12).

/// Opens padSync at one of its links.
private func open(_ link: String) -> OpenURLIntent { OpenURLIntent(URL(string: link)!) }

struct ReviewCardsIntent: AppIntent {
    static let title: LocalizedStringResource = "Review cards"
    static let description = IntentDescription("Opens padSync's cards at the next question.")
    static let openAppWhenRun = true
    func perform() async throws -> some IntentResult & OpensIntent { .result(opensIntent: open("padsync://cards")) }
}

struct TakePhotoIntent: AppIntent {
    static let title: LocalizedStringResource = "Take a photo for a page"
    static let description = IntentDescription("Opens padSync's capture with the camera ready.")
    static let openAppWhenRun = true
    func perform() async throws -> some IntentResult & OpensIntent { .result(opensIntent: open("padsync://capture")) }
}

struct RecordVoiceNoteIntent: AppIntent {
    static let title: LocalizedStringResource = "Record a voice note for a page"
    static let description = IntentDescription("Opens padSync's capture and starts recording.")
    static let openAppWhenRun = true
    func perform() async throws -> some IntentResult & OpensIntent { .result(opensIntent: open("padsync://capture?mode=voice")) }
}
