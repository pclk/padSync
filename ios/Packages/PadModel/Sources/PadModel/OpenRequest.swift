import Foundation

/// "Open on the iPad" from the Mac's ⌘K: a presence row the iPad acts on once. Its `deviceKind` is
/// "open", so nothing that reads where the iPad or the Mac is (resuming, capture, following) sees it.
public struct OpenRequest: Equatable, Sendable {
    public static let prefix = "ipadopen-"
    /// An iPad that comes back later than this keeps the page it was on.
    public static let lifetime: Int64 = 5 * 60_000
    /// Device clocks may differ this much.
    static let skew: Int64 = 60_000

    public let notebookId: String
    public let sectionId: String?
    public let offsetY: Double
    public let at: Int64

    /// One row per sending device: a newer request replaces the one before.
    public static func row(device: String, notebook: String, section: String?, offset: Double, now: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)) -> Entity {
        var data: [String: JSONValue] = ["device": .string(device), "deviceKind": "open", "at": .int(now), "offsetY": .double(offset.rounded())]
        if let section { data["sectionId"] = .string(section) }
        return Entity(id: prefix + device, kind: .presence, notebookId: notebook, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)
    }

    /// The newest request from another device that this one hasn't acted on (`handled` is the last one's time).
    public static func pending(_ rows: [Entity], me: String, handled: Int64, now: Int64) -> OpenRequest? {
        rows.compactMap { row -> OpenRequest? in
            guard !row.deleted, row.id.hasPrefix(prefix), row.data["deviceKind"]?.string == "open", row.data["device"]?.string != me,
                  !row.notebookId.isEmpty, let at = row.data["at"]?.int, at > handled, at <= now + skew, now - at < lifetime else { return nil }
            return OpenRequest(notebookId: row.notebookId, sectionId: row.data["sectionId"]?.string, offsetY: row.data["offsetY"]?.double ?? 0, at: at)
        }.max { $0.at < $1.at }
    }
}
