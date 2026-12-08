import Foundation
import GRDB
import Testing
import WebKit
@testable import padSync

@MainActor
struct LegacyMigrationTests {
    private func entity(_ id: String, hlc: String, title: String) -> Entity {
        Entity(id: id, kind: .notebook, notebookId: id, parentId: "", data: .object(["title": .string(title)]), hlc: hlc, deleted: false, dirty: true)
    }

    @Test func takesNewerRowsWithTheirStampsAndSkipsOlderOnes() throws {
        let db = try AppDatabase.inMemory()
        // Already here and newer than the web's copy: kept.
        try db.writer.write { d in try self.entity("a", hlc: "1765000000000-0000-native", title: "native").save(d) }
        let export = LegacyMigration.Export(
            entities: [entity("a", hlc: "1764000000000-0000-web", title: "older"),
                       entity("b", hlc: "1766000000000-0003-web.ab12", title: "only on the web"),
                       entity("c", hlc: "garbage", title: "bad stamp")],
            events: [PadEvent(id: "e1", notebookId: "b", sectionId: nil, type: "rename", t: 1, device: "web", data: .object([:]), synced: true)],
            asks: [], collectors: [:], databaseFound: true)
        let receipt = try LegacyMigration.merge(export, into: db)
        #expect(receipt == LegacyMigration.Receipt(entities: 1, events: 1, asks: 0, skipped: 1))
        let rows = try db.writer.read { try Entity.fetchAll($0) }.sorted { $0.id < $1.id }
        #expect(rows.map(\.id) == ["a", "b"])
        #expect(rows[0].data["title"]?.string == "native")
        // The web's stamp is kept and the row goes out with the next sync: the room sees the same write.
        #expect(rows[1].hlc == "1766000000000-0003-web.ab12")
        #expect(rows[1].dirty)
        // The native clock moved past what came in, so the next local write wins over it.
        #expect(db.hlc.now() > "1766000000000-0003-web.ab12")
        // The event goes out too.
        #expect(try db.writer.read { try PadEvent.filter(key: "e1").fetchOne($0) }?.synced == false)
        #expect(LegacyMigration.lastReceipt(db)?["entities"]?.int == 1)
    }

    @Test func runningTwiceTakesNothingTwice() throws {
        let db = try AppDatabase.inMemory()
        let export = LegacyMigration.Export(entities: [entity("b", hlc: "1766000000000-0003-web", title: "x")],
                                            events: [PadEvent(id: "e1", notebookId: "b", sectionId: nil, type: "t", t: 1, device: "w", data: .object([:]), synced: false)],
                                            asks: [], collectors: [:], databaseFound: true)
        _ = try LegacyMigration.merge(export, into: db)
        #expect(try LegacyMigration.merge(export, into: db) == LegacyMigration.Receipt())
    }

    @Test func keepsTheWebsPageHistoryOnce() throws {
        let db = try AppDatabase.inMemory()
        let rev: JSONValue = .object(["entityId": .string("s1"), "hlc": .string("1766000000000-0001-web"), "kind": .string("stroke"),
                                      "notebookId": .string("nb"), "parentId": .string("sec"), "data": .object(["w": .int(3)]),
                                      "deleted": .int(0), "savedAt": .double(1766000000500)])
        let bad: JSONValue = .object(["entityId": .string("s2"), "hlc": .string("nope"), "kind": .string("stroke")])
        let export = LegacyMigration.Export(entities: [], events: [], asks: [], collectors: [:], databaseFound: true, revisions: [rev, bad])
        let receipt = try LegacyMigration.merge(export, into: db)
        #expect(receipt.revisions == 1)
        #expect(receipt.skipped == 1)
        let row = try #require(try db.writer.read { try Row.fetchOne($0, sql: "SELECT * FROM revision") })
        let entityId: String = row["entityId"], parentId: String = row["parentId"], data: Data = row["data"]
        #expect(entityId == "s1")
        #expect(parentId == "sec")
        let width = try JSONValue.parse(data)["w"]?.int
        #expect(width == 3)
        #expect(try LegacyMigration.merge(export, into: db).revisions == 0)
    }

    @Test func theSourceStampIsTheNewestChangeAndNilWithoutStorage() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("stamp-\(UUID().uuidString)")
        #expect(LegacyMigration.sourceStamp(root: dir) == nil)
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("a/b"), withIntermediateDirectories: true)
        let file = dir.appendingPathComponent("a/b/x.sqlite3")
        try Data("x".utf8).write(to: file)
        try FileManager.default.setAttributes([.modificationDate: Date(timeIntervalSince1970: 2_000_000_000)], ofItemAtPath: file.path)
        #expect(LegacyMigration.sourceStamp(root: dir) == 2_000_000_000)
        try? FileManager.default.removeItem(at: dir)
    }

    @Test func turnsWebOfflineQuestionsIntoNativeOnesWithTheSameIds() throws {
        let db = try AppDatabase.inMemory()
        let ask: JSONValue = .object([
            "clientRequestId": .string("ask-1"), "notebookId": .string("nb"), "sectionId": .string("s1"), "threadId": .null,
            "threadClientId": .string("thread-1"), "agent": .string("codex"), "threadOptions": .object(["model": .string("m")]),
            "question": .string("Why?"), "files": .array([.object(["path": .string("README.md")])]), "createdAt": .int(5), "status": .string("queued"),
        ])
        let receipt = try LegacyMigration.merge(.init(entities: [], events: [], asks: [ask], collectors: [:], databaseFound: true), into: db)
        #expect(receipt.asks == 1)
        let item = try #require(try AskOutbox.items(in: db).first)
        #expect(item.clientRequestId == "ask-1")
        #expect(item.threadClientId == "thread-1")
        #expect(item.body["question"]?.string == "Why?")
        #expect(item.body["clientRequestId"]?.string == "ask-1")
        #expect(item.newThread["agent"]?.string == "codex")
        // Not queued twice.
        #expect(try LegacyMigration.merge(.init(entities: [], events: [], asks: [ask], collectors: [:], databaseFound: true), into: db).asks == 0)
    }
}

/// The reader against real WebKit storage, seeded the way Dexie lays the web's database out
/// (src/lib/db.ts: `entities` with a `dirty` index, `events` with `synced`, `meta` by key).
@MainActor
struct LegacyReaderTests {
    @Test func readsDirtyRowsUnsentEventsAndQueuedAsksFromIndexedDB() async throws {
        let seed = """
        await new Promise(r => { const d = indexedDB.deleteDatabase("padsync"); d.onsuccess = d.onerror = d.onblocked = () => r(); });
        const db = await new Promise((resolve, reject) => {
          const req = indexedDB.open("padsync", 60);
          req.onupgradeneeded = () => {
            const d = req.result;
            const e = d.createObjectStore("entities", { keyPath: "id" }); e.createIndex("dirty", "dirty");
            const v = d.createObjectStore("events", { keyPath: "id" }); v.createIndex("synced", "synced");
            d.createObjectStore("meta", { keyPath: "key" });
            d.createObjectStore("revisions", { keyPath: ["entityId", "hlc"] });
          };
          req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        });
        const tx = db.transaction(["entities", "events", "meta", "revisions"], "readwrite");
        tx.objectStore("revisions").put({ entityId: "st1", hlc: "1765000000000-0001-web.abcd", kind: "stroke", notebookId: "n1", parentId: "sec1", data: { w: 2 }, deleted: 0, savedAt: 1765000000001 });
        // 5 MB, so it crosses a chunk boundary.
        const pdf = new Uint8Array(5 * 1024 * 1024 + 17); pdf.set(new TextEncoder().encode("%PDF-1.7 ")); pdf[pdf.length - 1] = 42;
        tx.objectStore("meta").put({ key: "pdf-bytes:local-migr8", value: new Blob([pdf], { type: "application/pdf" }) });
        tx.objectStore("entities").put({ id: "n1", kind: "notebook", notebookId: "n1", parentId: "", data: { title: "Web only" }, hlc: "1766000000000-0001-web.abcd", deleted: 0, dirty: 1 });
        tx.objectStore("entities").put({ id: "n2", kind: "notebook", notebookId: "n2", parentId: "", data: { title: "Synced" }, hlc: "1766000000000-0002-web.abcd", deleted: 0, dirty: 0 });
        tx.objectStore("events").put({ id: "ev1", notebookId: "n1", sectionId: null, type: "rename", t: 5, device: "web", data: {}, synced: 0 });
        tx.objectStore("events").put({ id: "ev2", notebookId: "n1", sectionId: null, type: "rename", t: 6, device: "web", data: {}, synced: 1 });
        tx.objectStore("meta").put({ key: "ask-outbox:ask-9", value: { clientRequestId: "ask-9", notebookId: "n1", question: "Q?", files: [], createdAt: 1, status: "queued" } });
        tx.objectStore("meta").put({ key: "cursor", value: 42 });
        await new Promise(r => { tx.oncomplete = r; });
        db.close();
        localStorage.setItem("padsync.conceptCards.job.j1", JSON.stringify({ id: "j1" }));
        return "ok";
        """
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.limitsNavigationsToAppBoundDomains = true
        let view = WKWebView(frame: .zero, configuration: config)
        view.loadHTMLString("<!doctype html>", baseURL: Server.baseURL)
        for _ in 0..<100 where view.isLoading { try await Task.sleep(for: .milliseconds(50)) }
        #expect(try await view.callAsyncJavaScript(seed, contentWorld: .defaultClient) as? String == "ok")

        let export = try #require(await LegacyReader().read())
        #expect(export.databaseFound)
        #expect(export.entities.map(\.id) == ["n1"])
        #expect(export.entities.first?.hlc == "1766000000000-0001-web.abcd")
        #expect(export.events.map(\.id) == ["ev1"])
        #expect(export.asks.compactMap { $0["clientRequestId"]?.string } == ["ask-9"])
        #expect(export.collectors["padsync.conceptCards.job.j1"]?["id"]?.string == "j1")
        #expect(export.revisions.first?["entityId"]?.string == "st1")
        #expect(export.pdfs.map(\.id) == ["local-migr8"])

        // The whole run: the PDF lands in the native folder, byte for byte; a second run with the
        // storage unchanged doesn't start the reader at all.
        let file = try #require(PDFFiles.fileURL(for: "local-migr8"))
        try? FileManager.default.removeItem(at: file)
        let db = try AppDatabase.inMemory()
        let receipt = try #require(await LegacyMigration.run(database: db))
        #expect(receipt.pdfs == 1)
        #expect(receipt.revisions == 1)
        let copied = try Data(contentsOf: file)
        let expectedSize = 5 * 1024 * 1024 + 17
        #expect(copied.count == expectedSize)
        #expect(copied.prefix(5) == Data("%PDF-".utf8))
        #expect(copied.last == 42)
        let stamp = LegacyMigration.lastReceipt(db)?["sourceStamp"]?.double
        #expect(stamp != nil)
        let again = await LegacyMigration.run(database: db)
        #expect(again == nil)
        try? FileManager.default.removeItem(at: file)

        _ = try await view.callAsyncJavaScript("""
        localStorage.removeItem("padsync.conceptCards.job.j1");
        await new Promise(r => { const d = indexedDB.deleteDatabase("padsync"); d.onsuccess = d.onerror = d.onblocked = () => r(); });
        return "ok";
        """, contentWorld: .defaultClient)
    }
}
