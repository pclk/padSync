import Foundation
import PadModel

/// A section's canonical layout (docs/native-app-plan.md §6.2, step 4.3): the vector PDF of its
/// printed content as its first producer drew it, and the geometry that goes with it. Every device
/// with ink on that layout revision (PadModel.LayoutRevision) draws this one.
public struct ArtifactGeometry: Sendable, Equatable {
    public struct Block: Sendable, Equatable {
        public var i: Int; public var y: Double; public var h: Double
        public init(i: Int, y: Double, h: Double) { self.i = i; self.y = y; self.h = h }
    }
    public struct Action: Sendable, Equatable {
        public var kind: String
        public var x: Double, y: Double, w: Double, h: Double
        public var data: JSONValue
        public init(kind: String, x: Double, y: Double, w: Double, h: Double, data: JSONValue = .null) {
            self.kind = kind; self.x = x; self.y = y; self.w = w; self.h = h; self.data = data
        }
    }
    public struct TextRun: Sendable, Equatable {
        public var x: Double, y: Double, w: Double, h: Double
        public var t: String
        public init(x: Double, y: Double, w: Double, h: Double, t: String) { self.x = x; self.y = y; self.w = w; self.h = h; self.t = t }
    }

    public var producer: String
    public var width: Double
    public var contentHeight: Double
    public var snapshotHeight: Double
    public var blocks: [Block]
    public var actions: [Action]
    public var text: [TextRun]

    public init(producer: String, width: Double, contentHeight: Double, snapshotHeight: Double,
                blocks: [Block] = [], actions: [Action] = [], text: [TextRun] = []) {
        self.producer = producer; self.width = width; self.contentHeight = contentHeight; self.snapshotHeight = snapshotHeight
        self.blocks = blocks; self.actions = actions; self.text = text
    }

    /// Reads the Worker's JSON (worker/src/api/artifacts.ts `artifactGeometry`); nil if it isn't one.
    public init?(json: JSONValue) {
        guard json["v"]?.int == 1, let producer = json["producer"]?.string, let width = json["width"]?.double,
              let content = json["contentHeight"]?.double, let snap = json["snapshotHeight"]?.double else { return nil }
        self.producer = producer; self.width = width; contentHeight = content; snapshotHeight = snap
        blocks = (json["blocks"]?.array ?? []).compactMap { b in
            guard let i = b["i"]?.int, let y = b["y"]?.double, let h = b["h"]?.double else { return nil }
            return Block(i: Int(i), y: y, h: h)
        }
        actions = (json["actions"]?.array ?? []).compactMap { a in
            guard let kind = a["kind"]?.string, let x = a["x"]?.double, let y = a["y"]?.double, let w = a["w"]?.double, let h = a["h"]?.double else { return nil }
            return Action(kind: kind, x: x, y: y, w: w, h: h, data: a["data"] ?? .null)
        }
        text = (json["text"]?.array ?? []).compactMap { r in
            guard let x = r["x"]?.double, let y = r["y"]?.double, let w = r["w"]?.double, let h = r["h"]?.double, let t = r["t"]?.string else { return nil }
            return TextRun(x: x, y: y, w: w, h: h, t: t)
        }
    }

    /// A drop-down on the page: where its summary is, and which of the page's drop-downs it is.
    public struct Fold: Sendable, Equatable {
        public var x: Double, y: Double, w: Double, h: Double
        /// Its place among the page's `<summary>`s (PageFold.read, src/lib/page-folds.ts `foldAt`).
        public var n: Int
        public var title: String
    }

    /// The drop-downs that show on the page. Every summary was measured, in the page's order; one
    /// inside a closed drop-down has no size, and opens inside the other's card.
    public var folds: [Fold] {
        actions.filter { $0.kind == "fold" }.enumerated().compactMap { n, a in
            a.w > 0 && a.h > 0 ? Fold(x: a.x, y: a.y, w: a.w, h: a.h, n: n, title: a.data["text"]?.string ?? "") : nil
        }
    }

    public var json: JSONValue {
        func n(_ d: Double) -> JSONValue { d.rounded() == d && abs(d) < 1e15 ? .int(Int64(d)) : .double(d) }
        var actionsJSON: [JSONValue] = []
        for a in actions {
            var o: [String: JSONValue] = ["kind": .string(a.kind), "x": n(a.x), "y": n(a.y), "w": n(a.w), "h": n(a.h)]
            if a.data != .null { o["data"] = a.data }
            actionsJSON.append(.object(o))
        }
        return .object([
            "v": .int(1), "producer": .string(producer), "width": n(width), "contentHeight": n(contentHeight), "snapshotHeight": n(snapshotHeight),
            "blocks": .array(blocks.map { .object(["i": .int(Int64($0.i)), "y": n($0.y), "h": n($0.h)]) }),
            "actions": .array(actionsJSON),
            "text": .array(text.map { .object(["x": n($0.x), "y": n($0.y), "w": n($0.w), "h": n($0.h), "t": .string($0.t)]) }),
        ])
    }
}

/// An artifact on this device: its geometry, and its PDF on disk.
public struct LayoutArtifact: Sendable {
    public var revision: String
    public var geometry: ArtifactGeometry
    public var pdf: URL
}

/// Artifacts kept on this device and fetched from or sent to the Worker (`/api/artifacts`). Kept in
/// Application Support, not Caches: an annotated page must stay drawable offline, and they're small.
/// A revision's artifact never changes once made, so a copy here is never stale.
public enum LayoutArtifacts {
    public static let folder: URL = {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("artifacts", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    public static func validRevision(_ rev: String) -> Bool {
        rev.count == 32 && rev.allSatisfy { ("0"..."9").contains($0) || ("a"..."f").contains($0) }
    }

    private static func pdfURL(_ rev: String) -> URL { folder.appendingPathComponent("\(rev).pdf") }
    private static func geometryURL(_ rev: String) -> URL { folder.appendingPathComponent("\(rev).json") }

    /// Parsed artifacts, so a page mounting while scrolling never parses geometry on the main thread
    /// (`warm` fills it ahead, off the main thread). Small: geometry, and a file URL.
    nonisolated(unsafe) private static var parsed: [String: LayoutArtifact] = [:]

    /// At most this many parsed artifacts stay in memory (plan 4.9): a few long notebooks' worth.
    static let parsedLimit = 2_000

    /// The artifact kept here, if any.
    public static func cached(_ rev: String) -> LayoutArtifact? {
        if let hit = lock.withLock({ parsed[rev] }) { return hit }
        guard let read = readCached(rev) else { return nil }
        remember(read)
        return read
    }

    private static func remember(_ art: LayoutArtifact) {
        lock.withLock {
            // Past the bound, start again: anything still in view is read again off its file.
            if parsed.count >= parsedLimit, parsed[art.revision] == nil { parsed.removeAll(keepingCapacity: true) }
            parsed[art.revision] = art
        }
    }

    /// Forgets the parsed artifacts (a memory warning); the files stay, and are read again as needed.
    public static func purgeParsed() { lock.withLock { parsed.removeAll() } }

    /// How many parsed artifacts are in memory (tests).
    public static var parsedCount: Int { lock.withLock { parsed.count } }

    /// Reads these revisions' artifacts into memory (off the main thread), so drawing them later is instant.
    public static func warm(_ revs: [String]) {
        for rev in revs where lock.withLock({ parsed[rev] }) == nil { _ = cached(rev) }
    }

    private static func readCached(_ rev: String) -> LayoutArtifact? {
        guard validRevision(rev), FileManager.default.fileExists(atPath: pdfURL(rev).path),
              let data = try? Data(contentsOf: geometryURL(rev)), let json = try? JSONValue.parse(data),
              let geometry = ArtifactGeometry(json: json) else { return nil }
        return LayoutArtifact(revision: rev, geometry: geometry, pdf: pdfURL(rev))
    }

    /// Keeps an artifact: the PDF first, the geometry last, so a half-written one is never read.
    @discardableResult
    public static func store(_ rev: String, pdf: Data, geometry: ArtifactGeometry) throws -> LayoutArtifact {
        guard validRevision(rev) else { throw CocoaError(.fileWriteInvalidFileName) }
        try pdf.write(to: pdfURL(rev), options: .atomic)
        try geometry.json.serialized().write(to: geometryURL(rev), options: .atomic)
        let art = LayoutArtifact(revision: rev, geometry: geometry, pdf: pdfURL(rev))
        remember(art)
        return art
    }

    /// Revisions asked for and not found, so a page scrolled past again doesn't ask again at once.
    nonisolated(unsafe) private static var missing: [String: Date] = [:]
    private static let lock = NSLock()
    private static let missingFor: TimeInterval = 120

    public static func recentlyMissing(_ rev: String) -> Bool {
        lock.withLock { missing[rev].map { Date().timeIntervalSince($0) < missingFor } ?? false }
    }

    public static func forgetMissing(_ rev: String) { lock.withLock { _ = missing.removeValue(forKey: rev) } }

    /// This device's copy, or the Worker's (kept here then). Nil when there is none yet (or offline).
    public static func load(_ rev: String, transport: SyncTransport) async -> LayoutArtifact? {
        if let here = cached(rev) { return here }
        guard validRevision(rev), !recentlyMissing(rev) else { return nil }
        do {
            let (geometryData, status) = try await transport.get("/api/artifacts/\(rev)", timeout: 20)
            if status == 404 { lock.withLock { missing[rev] = Date() } }
            guard status == 200, let json = try? JSONValue.parse(geometryData), let geometry = ArtifactGeometry(json: json) else { return nil }
            let (pdf, pdfStatus) = try await transport.get("/api/artifacts/\(rev)/pdf", timeout: 60)
            guard pdfStatus == 200, pdf.starts(with: Data("%PDF-".utf8)) else { return nil }
            return try store(rev, pdf: pdf, geometry: geometry)
        } catch {
            return nil
        }
    }

    public enum UploadResult: Sendable, Equatable {
        /// Ours is the revision's artifact now.
        case stored
        /// Another producer's came first: draw that one (`load` fetches it).
        case existing(producer: String)
        /// Not sent (offline, refused): try again later.
        case failed(String)
    }

    /// Offers this device's layout as the revision's artifact. Kept here either way when it's ours.
    public static func upload(_ rev: String, pdf: Data, geometry: ArtifactGeometry, transport: SyncTransport) async -> UploadResult {
        guard validRevision(rev) else { return .failed("invalid revision") }
        let body: JSONValue = .object(["geometry": geometry.json, "pdf": .string(pdf.base64EncodedString())])
        do {
            let (data, status) = try await transport.send("PUT", "/api/artifacts/\(rev)", body: body.serialized())
            switch status {
            case 201:
                try? store(rev, pdf: pdf, geometry: geometry)
                forgetMissing(rev)
                return .stored
            case 409:
                forgetMissing(rev)
                let producer = (try? JSONValue.parse(data))?["producer"]?.string ?? "another device"
                return .existing(producer: producer)
            default:
                return .failed("HTTP \(status)")
            }
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    // This device's own layouts of pages that have no canonical artifact yet (the native fallback):
    // drawn the same way, but never taken for the canonical one. Offered as it when someone writes on
    // the page (`upload`), until then replaced by any canonical artifact that appears.
    private static var ownFolder: URL {
        let dir = folder.appendingPathComponent("own", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// This device's own layout of a revision, if made.
    public static func own(_ rev: String) -> LayoutArtifact? {
        guard validRevision(rev), let data = try? Data(contentsOf: ownFolder.appendingPathComponent("\(rev).json")),
              let json = try? JSONValue.parse(data), let geometry = ArtifactGeometry(json: json) else { return nil }
        let pdf = ownFolder.appendingPathComponent("\(rev).pdf")
        guard FileManager.default.fileExists(atPath: pdf.path) else { return nil }
        return LayoutArtifact(revision: rev, geometry: geometry, pdf: pdf)
    }

    @discardableResult
    public static func storeOwn(_ rev: String, pdf: Data, geometry: ArtifactGeometry) throws -> LayoutArtifact {
        guard validRevision(rev) else { throw CocoaError(.fileWriteInvalidFileName) }
        let url = ownFolder.appendingPathComponent("\(rev).pdf")
        try pdf.write(to: url, options: .atomic)
        try geometry.json.serialized().write(to: ownFolder.appendingPathComponent("\(rev).json"), options: .atomic)
        return LayoutArtifact(revision: rev, geometry: geometry, pdf: url)
    }

    // Artifacts this device made while it couldn't send them (offline, signed out): drawn from here
    // meanwhile, offered when it can. If another producer's arrived first, theirs replaces ours.
    private static func pendingURL(_ rev: String) -> URL { folder.appendingPathComponent("\(rev).pending") }

    /// Keeps this device's layout to draw now and offer later.
    @discardableResult
    public static func storePending(_ rev: String, pdf: Data, geometry: ArtifactGeometry) throws -> LayoutArtifact {
        let kept = try store(rev, pdf: pdf, geometry: geometry)
        try Data().write(to: pendingURL(rev), options: .atomic)
        return kept
    }

    public static func pendingRevisions() -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        return names.filter { $0.hasSuffix(".pending") }.map { String($0.dropLast(".pending".count)) }.filter(validRevision).sorted()
    }

    public static func isPending(_ rev: String) -> Bool { FileManager.default.fileExists(atPath: pendingURL(rev).path) }

    /// Drops this device's copy (another producer's came first): the next `load` fetches theirs.
    public static func discard(_ rev: String) {
        lock.withLock { _ = parsed.removeValue(forKey: rev) }
        for url in [pendingURL(rev), pdfURL(rev), geometryURL(rev)] { try? FileManager.default.removeItem(at: url) }
    }

    /// Removes every copy of a revision on this device, its own layout too (profiling's scratch
    /// pages, which no notebook refers to).
    public static func removeAll(_ rev: String) {
        discard(rev)
        guard validRevision(rev) else { return }
        for ext in ["pdf", "json"] { try? FileManager.default.removeItem(at: ownFolder.appendingPathComponent("\(rev).\(ext)")) }
    }

    /// Offers each artifact made offline. Returns the revisions whose drawing changed (another
    /// producer's came first), so open pages can draw that one instead.
    public static func sendPending(transport: SyncTransport) async -> [String] {
        var replaced: [String] = []
        for rev in pendingRevisions() {
            guard let mine = cached(rev), let pdf = try? Data(contentsOf: mine.pdf) else { discard(rev); continue }
            switch await upload(rev, pdf: pdf, geometry: mine.geometry, transport: transport) {
            case .stored: try? FileManager.default.removeItem(at: pendingURL(rev))
            case .existing:
                discard(rev)
                replaced.append(rev)
                _ = await load(rev, transport: transport)
            case .failed: return replaced
            }
        }
        return replaced
    }

    /// Which of these revisions have an artifact on the Worker, and whose.
    public static func have(_ revs: [String], transport: SyncTransport) async -> [String: String]? {
        let valid = revs.filter(validRevision)
        guard !valid.isEmpty else { return [:] }
        var out: [String: String] = [:]
        for start in stride(from: 0, to: valid.count, by: 1000) {
            let part = Array(valid[start..<min(valid.count, start + 1000)])
            let body: JSONValue = .object(["revs": .array(part.map(JSONValue.string))])
            guard let (data, status) = try? await transport.send("POST", "/api/artifacts/have", body: body.serialized()), status == 200,
                  let have = (try? JSONValue.parse(data))?["have"]?.object else { return nil }
            for (k, v) in have { if let p = v.string { out[k] = p } }
        }
        return out
    }
}
