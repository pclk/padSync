import Foundation
import GRDB
import WebKit

/// Moves what the web screens kept only on this device into the native store (plan step 1.6,
/// §7.12): before native screens replace them, nothing written in the web view may be stranded.
///
/// The web view's copy of the data is a Dexie database (`padsync`, src/lib/db.ts) in this app's
/// WebKit storage for the deployment's origin. A hidden reader opens that origin with no app code
/// (a blank page, no sync, no UI) and exports, with raw IndexedDB:
/// - entities still marked dirty (changes the server may never have received),
/// - events not yet sent,
/// - questions asked offline (meta `ask-outbox:…`, src/lib/offline-ask.ts),
/// - the AI jobs the web's collectors were waiting on (concept cards, mistake drafts).
///
/// The native store takes each row only where it's newer than its own (same stamp: already here),
/// keeps the web's stamp and marks it dirty, so sync sends it exactly once whichever side sends
/// it first: the room treats an equal stamp as the same write. A receipt in meta records each run.
/// It is the one place WebKit runs outside the screens, once at launch, and goes when every
/// install has a receipt (plan 12.2).
@MainActor
enum LegacyMigration {
    static let receiptKey = "legacyMigration"
    nonisolated static let collectorsKey = "legacy:collectors"

    struct Export: Sendable {
        var entities: [Entity]
        var events: [PadEvent]
        var asks: [JSONValue]
        var collectors: [String: JSONValue]
        var databaseFound: Bool
    }

    struct Receipt: Equatable, Sendable {
        var entities = 0
        var events = 0
        var asks = 0
        var skipped = 0
    }

    /// Reads the web view's storage and merges it; returns what was taken (nil: couldn't read it).
    @discardableResult
    static func run(database: AppDatabase) async -> Receipt? {
        guard let export = await LegacyReader().read() else { return nil }
        return try? merge(export, into: database)
    }

    /// Merges an export into the native store, in one transaction, and records the receipt.
    static func merge(_ export: Export, into database: AppDatabase, now: Date = .now) throws -> Receipt {
        try database.writer.write { db in
            var receipt = Receipt()
            for var e in export.entities {
                guard HLC.isValid(e.hlc) else { receipt.skipped += 1; continue }
                database.hlc.observe(e.hlc)
                if let local = try String.fetchOne(db, sql: "SELECT hlc FROM entity WHERE id = ?", arguments: [e.id]),
                   !HLC.supersedes(e.hlc, local) { continue }
                e.dirty = true
                try e.save(db)
                receipt.entities += 1
            }
            for var ev in export.events {
                ev.synced = false
                try ev.insert(db, onConflict: .ignore)
                if db.changesCount > 0 { receipt.events += 1 }
            }
            for ask in export.asks {
                guard let item = AskOutbox.Item.fromWeb(ask) else { receipt.skipped += 1; continue }
                let key = AskOutbox.prefix + item.clientRequestId
                if try AppDatabase.meta(db, key) == nil {
                    try AppDatabase.setMeta(db, key, item.json)
                    receipt.asks += 1
                }
            }
            if !export.collectors.isEmpty {
                var stored = try AppDatabase.meta(db, collectorsKey)?.object ?? [:]
                for (k, v) in export.collectors { stored[k] = v }
                try AppDatabase.setMeta(db, collectorsKey, .object(stored))
            }
            try AppDatabase.setMeta(db, receiptKey, .object([
                "version": .int(1), "at": .int(Int64(now.timeIntervalSince1970 * 1000)), "found": .bool(export.databaseFound),
                "entities": .int(Int64(receipt.entities)), "events": .int(Int64(receipt.events)), "asks": .int(Int64(receipt.asks)),
                "skipped": .int(Int64(receipt.skipped)),
            ]))
            return receipt
        }
    }

    /// The last run's receipt, if any.
    static func lastReceipt(_ database: AppDatabase) -> JSONValue? {
        try? database.writer.read { try AppDatabase.meta($0, receiptKey) }
    }
}

extension AskOutbox.Item {
    /// A question the web view queued offline (`QueuedAsk` in src/lib/offline-ask.ts), as the native
    /// outbox sends it: the same request ids, so the server still makes one turn.
    static func fromWeb(_ v: JSONValue) -> AskOutbox.Item? {
        guard let id = v["clientRequestId"]?.string, let nb = v["notebookId"]?.string, let question = v["question"]?.string else { return nil }
        var body: [String: JSONValue] = ["question": .string(question), "files": v["files"] ?? .array([]), "uploads": .array([]),
                                         "clientRequestId": .string(id)]
        if let c = v["context"], c != .null { body["context"] = c }
        if let o = v["options"], o != .null { body["options"] = o }
        return AskOutbox.Item(clientRequestId: id, notebookId: nb, sectionId: v["sectionId"]?.string, threadId: v["threadId"]?.string,
                  threadClientId: v["threadClientId"]?.string ?? "thread-\(newId())", body: .object(body),
                  newThread: .object(["agent": v["agent"] ?? .string("claude"), "options": v["threadOptions"] ?? .object([:])]),
                  createdAt: v["createdAt"]?.int ?? 0, status: v["status"]?.string == "failed" ? "failed" : "queued", error: v["error"]?.string)
    }
}

/// The hidden reader: a WKWebView with no app code, on the deployment's origin, reading IndexedDB.
@MainActor
final class LegacyReader {
    private var view: WKWebView?

    func read() async -> LegacyMigration.Export? {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        // The same origin as the web screens (WKAppBoundDomains allows it), so the same storage.
        config.limitsNavigationsToAppBoundDomains = true
        let view = WKWebView(frame: .zero, configuration: config)
        self.view = view
        defer { self.view = nil }
        view.loadHTMLString("<!doctype html><title>padSync</title>", baseURL: Server.baseURL)
        for _ in 0..<100 where view.isLoading { try? await Task.sleep(for: .milliseconds(50)) }
        do {
            let raw = try await view.callAsyncJavaScript(Self.script, contentWorld: .defaultClient)
            guard let text = raw as? String, let data = text.data(using: .utf8) else { return nil }
            let json = try JSONValue.parse(data)
            return LegacyMigration.Export(
                entities: (json["entities"]?.array ?? []).compactMap { Entity(wire: $0.any as? [String: Any] ?? [:]) },
                events: (json["events"]?.array ?? []).compactMap { PadEvent(wire: $0.any as? [String: Any] ?? [:]) },
                asks: json["asks"]?.array ?? [],
                collectors: json["collectors"]?.object ?? [:],
                databaseFound: json["found"]?.bool ?? false)
        } catch {
            return nil
        }
    }

    /// Reads without Dexie and without creating or upgrading anything: a store that isn't there is
    /// simply an empty export.
    static let script = """
    const found = typeof indexedDB.databases === "function" ? (await indexedDB.databases()).some(d => d.name === "padsync") : true;
    const out = { found, entities: [], events: [], asks: [], collectors: {} };
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      // Concept-card jobs the web's collector was waiting on (src/lib/concept-cards.ts PREFIX).
      // Mistake drafts are pending cards in the store itself, so they come with the entities.
      if (k && k.startsWith("padsync.conceptCards.job.")) { try { out.collectors[k] = JSON.parse(localStorage.getItem(k) ?? "null"); } catch {} }
    }
    if (!found) return JSON.stringify(out);
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open("padsync");
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
      // A version change here would mean the database wasn't there after all: leave it alone.
      req.onupgradeneeded = () => { req.transaction.abort(); };
    }).catch(() => null);
    if (!db) return JSON.stringify(out);
    const all = (store, index, key) => new Promise((resolve) => {
      if (!db.objectStoreNames.contains(store)) return resolve([]);
      const s = db.transaction(store, "readonly").objectStore(store);
      const req = index ? (s.indexNames.contains(index) ? s.index(index).getAll(key) : s.getAll()) : s.getAll();
      req.onsuccess = () => resolve(req.result ?? []);
      req.onerror = () => resolve([]);
    });
    out.entities = (await all("entities", "dirty", 1)).filter(e => e.dirty === 1).map(({ dirty, ...e }) => e);
    out.events = (await all("events", "synced", 0)).filter(e => !e.synced).map(({ synced, ...e }) => e);
    out.asks = (await all("meta")).filter(m => typeof m.key === "string" && m.key.startsWith("ask-outbox:")).map(m => m.value);
    db.close();
    return JSON.stringify(out);
    """
}
