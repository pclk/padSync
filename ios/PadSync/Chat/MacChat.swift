import Foundation

/// Whether a computer has this notebook's chat open, from its `chatfocus-` row (src/lib/chat-handoff.ts):
/// where an iPad prompt's reply will show, and whether anything can listen in dialogue mode (the
/// Mac's dialogue runs in its chat panel). The iPad has no chat of its own, so its notes say this.
enum MacChat {
    /// The Mac republishes its focus every 5 minutes while the panel shows the chat (useChat.ts,
    /// FOCUS_REFRESH_MS in src/lib/chat-handoff.ts); twice that, for a sync in between.
    static let freshMs: Double = 10 * 60 * 1000

    /// The freshest focus another device published on the notebook, if it is still fresh.
    static func openFocus(_ rows: [Entity], notebookId: String, device: String, now: Double = Date.now.timeIntervalSince1970 * 1000) -> (device: String, at: Double)? {
        rows.filter { $0.id.hasPrefix("chatfocus-") && $0.notebookId == notebookId && !$0.deleted && $0.data["device"]?.string != device }
            .compactMap { r in r.data["at"]?.double.map { (device: r.data["device"]?.string ?? "", at: $0) } }
            .filter { now - $0.at < freshMs }
            .max { $0.at < $1.at }
    }

    /// The note after a prompt is sent: what was sent, and where its reply is.
    static func receipt(_ label: String, macOpen: Bool) -> String {
        macOpen ? "Sent: \(label) · reply on the Mac"
            : "Sent: \(label) · no Mac open on this notebook — it’s in the notebook’s chat"
    }

    /// The note when the dialogue circle turns dialogue on.
    static func dialogueOn(macOpen: Bool) -> String {
        macOpen ? "Dialogue on: talk to the Mac" : "Dialogue on, but no Mac has this notebook’s chat open to listen"
    }

    /// The subtitle while dialogue is on: who is listening, or why nothing is.
    static func dialogueWaiting(macOpen: Bool) -> String {
        macOpen ? "Starting dialogue on the Mac…"
            : "Nothing is listening: no Mac has this notebook’s chat open. Open it on the Mac, with the dialogue mic on there."
    }

    /// The subtitle for a listening device's phase, naming it when it is the Mac with the chat open.
    static func phaseLabel(_ phase: String, isMac: Bool) -> String {
        let who = isMac ? "The Mac" : "Another device"
        return switch phase {
        case "hearing": "\(who) is hearing you…"
        case "thinking": "Thinking…"
        case "speaking": "Speaking…"
        default: "\(who) is listening…"
        }
    }
}
