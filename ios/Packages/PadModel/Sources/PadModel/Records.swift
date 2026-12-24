import Foundation

/// Everything that syncs: a small JSON document stamped with a hybrid logical clock. Mirrors
/// `Entity` in src/lib/types.ts; conflicts resolve per entity, highest hlc wins.
public struct Entity: Sendable, Hashable, Identifiable {
    public init(id: String, kind: Kind, notebookId: String, parentId: String, data: JSONValue, hlc: String, deleted: Bool, dirty: Bool) {
        self.id = id; self.kind = kind; self.notebookId = notebookId; self.parentId = parentId
        self.data = data; self.hlc = hlc; self.deleted = deleted; self.dirty = dirty
    }

    public enum Kind: String, Sendable {
        case notebook, section, stroke, textbox, image, presence, folder
        /// Flashcards and their review state (src/lib/cards.ts); kept and synced, not shown natively yet.
        case card, cardstate
        /// A course's source files (src/lib/sources.ts) and its study records (src/lib/study.ts);
        /// kept and synced, shown by the web screens.
        case source, study, mathreview
        /// One of a page's drop-downs, open or closed (PadData.PageOpening); the parent of what's written on what it opened.
        case fold
    }

    public var id: String
    public var kind: Kind
    public var notebookId: String
    /// Section id for strokes and text boxes, or the fold row's for ones on what a drop-down opened; empty otherwise.
    public var parentId: String
    public var data: JSONValue
    public var hlc: String
    /// Soft delete: nothing is removed, for analytics and undo.
    public var deleted: Bool
    /// The server hasn't acknowledged this version yet.
    public var dirty: Bool
}

extension Entity {
    /// The shape /api/sync accepts and returns (deleted as 0/1, no dirty flag).
    public var wire: [String: Any] {
        ["id": id, "kind": kind.rawValue, "notebookId": notebookId, "parentId": parentId,
         "data": data.any, "hlc": hlc, "deleted": deleted ? 1 : 0]
    }

    public init?(wire: [String: Any]) {
        guard let id = wire["id"] as? String, let kindRaw = wire["kind"] as? String, let kind = Kind(rawValue: kindRaw),
              let hlc = wire["hlc"] as? String else { return nil }
        self.init(id: id, kind: kind, notebookId: wire["notebookId"] as? String ?? "", parentId: wire["parentId"] as? String ?? "",
                  data: JSONValue(any: wire["data"] ?? NSNull()), hlc: hlc,
                  deleted: (wire["deleted"] as? NSNumber)?.intValue == 1, dirty: false)
    }
}

/// Append-only analytics log (`PadEvent` in src/lib/types.ts). Never updated except `synced`.
public struct PadEvent: Sendable, Hashable, Identifiable {
    public init(id: String, notebookId: String, sectionId: String?, type: String, t: Int64, device: String, data: JSONValue, synced: Bool) {
        self.id = id; self.notebookId = notebookId; self.sectionId = sectionId; self.type = type
        self.t = t; self.device = device; self.data = data; self.synced = synced
    }

    public var id: String
    public var notebookId: String
    public var sectionId: String?
    public var type: String
    /// ms since 1970.
    public var t: Int64
    public var device: String
    public var data: JSONValue
    public var synced: Bool
}

extension PadEvent {
    public var wire: [String: Any] {
        ["id": id, "notebookId": notebookId, "sectionId": sectionId ?? NSNull(), "type": type, "t": t,
         "device": device, "data": data.any]
    }

    /// An event the web screens logged (StoreBridge `log`), not yet sent.
    public init?(wire: [String: Any]) {
        guard let id = wire["id"] as? String, let type = wire["type"] as? String,
              let t = (wire["t"] as? NSNumber)?.int64Value else { return nil }
        self.init(id: id, notebookId: wire["notebookId"] as? String ?? "", sectionId: wire["sectionId"] as? String, type: type, t: t,
                  device: wire["device"] as? String ?? "", data: JSONValue(any: wire["data"] ?? [String: Any]()), synced: false)
    }
}

extension Entity {
    /// A section emptied by removing its source waits in the course's orphan tray
    /// (src/lib/sources.ts, src/lib/pipeline.ts). Truthy as in JavaScript: a cleared mark is null,
    /// missing, false, 0 or "".
    public var isOrphaned: Bool {
        // A section whose replaced PDF page didn't match waits in the web's placement tray too (src/lib/pdf-migration.ts).
        if let m = data["migrationPending"], m != .null { return true }
        return switch data["orphaned"] {
        case nil, .null?, .bool(false)?, .int(0)?, .string("")?: false
        case .double(let d)?: d != 0 && !d.isNaN
        default: true
        }
    }
}
