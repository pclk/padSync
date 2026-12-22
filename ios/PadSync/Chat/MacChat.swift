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

    /// The note after a prompt is sent: where it went, by name (L-044). The Mac marks the turn
    /// "From your iPad" where it lands (P-46).
    static func receipt(_ label: String, macOpen: Bool, chat: String? = nil) -> String {
        let name = chat.map { short($0) }.flatMap { $0.isEmpty ? nil : $0 }
        return macOpen ? "Sent to your Mac · \(name ?? label)"
            : "Sent to \(name.map { "“\($0)”" } ?? "the notebook’s chat") · no Mac has it open"
    }

    /// A chat's name cut to one short line for a passing note; the reply viewer shows it whole (L-048).
    static func short(_ name: String, max: Int = 28) -> String {
        let t = name.trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: .newlines).first ?? ""
        return t.count > max ? String(t.prefix(max - 1)).trimmingCharacters(in: .whitespaces) + "…" : t
    }

    /// The note when the tool circle's Dialogue turns dialogue on.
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
