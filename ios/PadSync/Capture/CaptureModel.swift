import Foundation
import GRDB
import UIKit

/// Phone captures (FT-033, plan 10.2), ported from src/lib/phone-capture.ts: a whiteboard photo or
/// a voice note goes to the page the iPad or Mac is on, or one picked here, fixed when the capture
/// is made. It is written to this phone's store at once under an id made from the capture's own id,
/// so however often sync retries it lands once, in that section, even if the iPad turned the page.
struct CaptureTarget: Equatable, Sendable {
    enum From: String, Sendable { case ipad, desktop, picked, inbox }
    var notebookId: String
    var sectionId: String
    var notebookTitle: String
    var sectionTitle: String
    var from: From
    /// When the device suggesting it was last there (ms), for "last seen".
    var seenAt: Int64?
}

enum Capture {
    static let pageWidth: Double = 1376
    /// The largest picture or recording a row carries (page-images.ts MAX_IMAGE_SRC, MAX_VOICE_SRC).
    static let maxSrc = 1_100_000
    static let maxImagePx: Double = 2400
    static let pasteMaxW: Double = 900

    static func imageId(_ capture: String) -> String { "capture-img-\(capture)" }
    static func voiceId(_ capture: String) -> String { "capture-voice-\(capture)" }
    static func newId() -> String { String(padSync.newId().prefix(16)) }

    /// The page another device is on now (its presence), newest first.
    static func activeTarget(_ db: Database, me: String) throws -> CaptureTarget? {
        let rows = try Entity.filter(sql: "kind = 'presence' AND deleted = 0").fetchAll(db)
            .filter { r in
                let kind = r.data["deviceKind"]?.string
                return r.data["device"]?.string != me && (kind == "ipad" || kind == "desktop") && !(r.data["sectionId"]?.string ?? "").isEmpty && !r.notebookId.isEmpty
            }
            .sorted { ($0.data["at"]?.jsNumber ?? 0) > ($1.data["at"]?.jsNumber ?? 0) }
        for r in rows {
            let from: CaptureTarget.From = r.data["deviceKind"]?.string == "ipad" ? .ipad : .desktop
            if var t = try describe(db, notebookId: r.notebookId, sectionId: r.data["sectionId"]!.string!, from: from) {
                t.seenAt = r.data["at"]?.jsNumber.map { Int64($0) }
                return t
            }
        }
        return nil
    }

    /// A target from a notebook and section, with their titles; nil when either is gone.
    static func describe(_ db: Database, notebookId: String, sectionId: String, from: CaptureTarget.From = .picked) throws -> CaptureTarget? {
        guard let nb = try Entity.filter(key: notebookId).fetchOne(db), !nb.deleted, nb.kind == .notebook,
              let s = try Entity.filter(key: sectionId).fetchOne(db), !s.deleted, s.kind == .section else { return nil }
        let order = try AppDatabase.liveSections(db, notebookId: notebookId)
        let n = order.firstIndex { $0.id == sectionId } ?? -1
        return CaptureTarget(notebookId: notebookId, sectionId: sectionId, notebookTitle: nb.data["title"]?.string ?? "Untitled notebook",
                             sectionTitle: s.data["title"]?.string ?? "Page \(n + 1)", from: from)
    }

    /// Below what's on the section already (pictures and notes), so a capture doesn't cover them.
    static func freeY(_ db: Database, sectionId: String) throws -> Double {
        let kids = try Entity.filter(sql: "parentId = ? AND kind IN ('image', 'textbox') AND deleted = 0", arguments: [sectionId]).fetchAll(db)
        return kids.reduce(40.0) { m, k in max(m, (k.data["y"]?.jsNumber ?? 0) + (k.data["h"]?.jsNumber ?? 120)) } + 40
    }

    /// `placeImage`: at half its pixel size, at most 900 wide, centred on (x, y), on the page.
    static func place(width: Double, height: Double, x: Double, y: Double) -> (x: Double, y: Double, w: Double, h: Double) {
        let w = max(24, min(pasteMaxW, width / 2))
        let h = w * height / max(1, width)
        return ((min(max(0, x - w / 2), pageWidth - w)).rounded(), max(0, y - h / 2).rounded(), w.rounded(), h.rounded())
    }

    /// `encodeImage`: at most 2400 px on its long side, then PNG, or JPEG at falling quality, until
    /// its data URL fits a row.
    static func encode(_ image: UIImage) -> (src: String, width: Double, height: Double)? {
        let px = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
        guard px.width > 0, px.height > 0 else { return nil }
        let k = min(1, maxImagePx / max(px.width, px.height))
        let size = CGSize(width: max(1, (px.width * k).rounded()), height: max(1, (px.height * k).rounded()))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let scaled = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        // Encode lazily: stop at the first format that fits instead of running PNG + 3x JPEG upfront.
        // Large camera photos (>800k px) almost always exceed the 1.1 MB cap as PNG, so start with JPEG.
        var encoders: [(String, () -> Data?)] = []
        if size.width * size.height <= 800_000 {
            encoders.append(("image/png", { scaled.pngData() }))
        }
        encoders.append(("image/jpeg", { scaled.jpegData(compressionQuality: 0.85) }))
        encoders.append(("image/jpeg", { scaled.jpegData(compressionQuality: 0.7) }))
        encoders.append(("image/jpeg", { scaled.jpegData(compressionQuality: 0.5) }))
        for (type, makeData) in encoders {
            guard let data = makeData() else { continue }
            // Fast raw-size pre-check before allocating the base64 String.
            let estBase64 = ((data.count + 2) / 3) * 4 + type.utf8.count + 13
            if estBase64 > maxSrc { continue }
            let src = "data:\(type);base64,\(data.base64EncodedString())"
            if src.utf8.count <= maxSrc { return (src, Double(size.width), Double(size.height)) }
        }
        return nil
    }

    struct TooLarge: LocalizedError {
        var errorDescription: String?
    }

    /// A photo as a picture on the target section, below what's there, under the capture's own id.
    static func photo(_ image: UIImage, to target: CaptureTarget, capture: String, database: AppDatabase) throws -> Entity {
        guard let pic = encode(image) else { throw TooLarge(errorDescription: "That photo couldn't be made small enough to send. Try again closer up.") }
        let id = imageId(capture)
        if let existing = try database.writer.read({ try Entity.filter(key: id).fetchOne($0) }) { return existing }
        let top = try database.writer.read { try freeY($0, sectionId: target.sectionId) }
        let p = place(width: pic.width, height: pic.height, x: pageWidth * 0.66, y: top)
        let row = Entity(id: id, kind: .image, notebookId: target.notebookId, parentId: target.sectionId,
                         data: .object(["src": .string(pic.src), "x": .number(p.x), "y": .number(top), "w": .number(p.w), "h": .number(p.h)]),
                         hlc: "", deleted: false, dirty: true)
        return try database.save([row])[0]
    }

    /// "Dec 7, 10:30 AM", as `toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })`.
    static func when(_ date: Date) -> String {
        let f = DateFormatter()
        f.setLocalizedDateFormatFromTemplate("MMMdjmm")
        return f.string(from: date)
    }

    /// A voice note as a note on the target section, its recording playable in it, under the capture's id.
    static func voice(_ audio: Data, type: String = "audio/mp4", to target: CaptureTarget, durationMs: Int64, capture: String,
                      database: AppDatabase, now: Date = .now) throws -> Entity {
        let id = voiceId(capture)
        if let existing = try database.writer.read({ try Entity.filter(key: id).fetchOne($0) }) { return existing }
        let src = "data:\(type);base64,\(audio.base64EncodedString())"
        if src.utf8.count > maxSrc { throw TooLarge(errorDescription: "That voice note is too long to send. Keep it under about four minutes.") }
        let secs = Int((Double(durationMs) / 1000).rounded())
        let y = try database.writer.read { try freeY($0, sectionId: target.sectionId) }
        let text = "Voice note · \(secs / 60):\(String(format: "%02d", secs % 60)) · \(when(now))"
        let row = Entity(id: id, kind: .textbox, notebookId: target.notebookId, parentId: target.sectionId,
                         data: .object(["x": .number((pageWidth * 0.55).rounded()), "y": .number(y), "w": .int(360), "text": .string(text),
                                        "fontSize": .int(16), "color": .string("#334155"), "audio": .string(src)]),
                         hlc: "", deleted: false, dirty: true)
        return try database.save([row])[0]
    }

    /// The Quick captures notebook's last page (H-093): where a capture goes when no page is open on
    /// the iPad or Mac and none was picked, so the shutter never waits on a choice. Made on first use.
    static let inboxTitle = "Quick captures"

    @MainActor static func inbox(library: LibraryModel, database: AppDatabase, known: String?) -> CaptureTarget? {
        let live = { (id: String) in library.snapshot.notebooks.contains { $0.id == id } }
        let id = known.flatMap { live($0) ? $0 : nil }
            ?? library.snapshot.notebooks.first { $0.title == inboxTitle }?.id
            ?? (try? library.createNotebook(title: inboxTitle, folder: nil, paper: nil))
        guard let id else { return nil }
        return try? database.writer.read { db in
            guard let page = try AppDatabase.liveSections(db, notebookId: id).last else { return nil }
            var t = try describe(db, notebookId: id, sectionId: page.id)
            t?.from = .inbox
            return t
        }
    }

    /// Moves a capture to another page: a copy there under a new id, below what's on it, and the
    /// original deleted, so sync carries both. Returns the copy's id.
    static func move(_ id: String, to target: CaptureTarget, database: AppDatabase) throws -> String {
        guard var row = try database.writer.read({ try Entity.filter(key: id).fetchOne($0) }), !row.deleted else { return id }
        let capture = newId()
        let moved = row.kind == .image ? imageId(capture) : voiceId(capture)
        let y = try database.writer.read { try freeY($0, sectionId: target.sectionId) }
        var copy = Entity(id: moved, kind: row.kind, notebookId: target.notebookId, parentId: target.sectionId, data: row.data,
                          hlc: "", deleted: false, dirty: true)
        copy.data["y"] = .number(y)
        row.deleted = true
        row.dirty = true
        _ = try database.save([copy, row])
        return moved
    }

    /// Captures this phone made that sync hasn't sent yet.
    static func pending(_ db: Database) throws -> Int {
        try Int.fetchOne(db, sql: "SELECT count(*) FROM entity WHERE dirty = 1 AND id GLOB 'capture-*'") ?? 0
    }
}
