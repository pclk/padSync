import Foundation

/// How a shared PDF is named in the App Group inbox, shared by the Share extension (which writes
/// them) and the app (which lists and imports them).
///
/// `<ms>_<32 hex>-<name>.pdf`: the time keeps the inbox in sharing order, the hex (a UUID without
/// its hyphens) keeps two shares of "notes.pdf" in one millisecond apart, and the first hyphen
/// still ends the prefix, so the name after it may hold hyphens of its own. Older files are
/// `<ms>-<name>.pdf`, which reads the same way.
enum InboxNames {
    static func make(suggestedName: String?, fallback: String, timestampMs: Int64, uniqueId: String = UUID().uuidString) -> String {
        let token = uniqueId.replacingOccurrences(of: "-", with: "")
        return "\(timestampMs)_\(token)-\(sanitized(suggestedName ?? fallback))"
    }

    /// A plain file name ending in .pdf: no folders, no leading dots, never empty.
    static func sanitized(_ raw: String) -> String {
        var name = (raw as NSString).lastPathComponent.replacingOccurrences(of: "/", with: "-")
        while name.hasPrefix(".") { name.removeFirst() }
        name = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty { name = "document" }
        return name.lowercased().hasSuffix(".pdf") ? name : name + ".pdf"
    }

    /// The name to show (and title the notebook with): what follows the first hyphen.
    static func displayName(for id: String) -> String {
        id.firstIndex(of: "-").map { String(id[id.index(after: $0)...]) } ?? id
    }

    /// What the Share sheet says once it has copied what it could.
    static func status(saved: Int, attempted: Int) -> String {
        if saved == 0 { return attempted > 1 ? "Couldn't save those PDFs to padSync." : "Couldn't save that to padSync." }
        if saved < attempted {
            return "Saved \(saved) of \(attempted) PDFs (\(attempted - saved) couldn't be copied). Open padSync to import them."
        }
        return "Saved \(saved == 1 ? "the PDF" : "\(saved) PDFs"). Open padSync and it imports \(saved == 1 ? "it" : "them") as notebooks."
    }
}
