import Foundation
import GRDB
import Testing
import PadModel
@testable import PadData

/// Plan 1.1e: a store written by the app before PadData existed (Fixtures/store-v6.sqlite, made by
/// the hybrid build's AppDatabase with migrations v1–v6) opens in place, and nothing in it is lost:
/// rows with their stamps and dirty flags, events, kept revisions, ink text, the device id and the
/// sync cursor, generation, quarantine and snapshot progress.
struct StoreUpgradeTests {
    func openFixture() throws -> (AppDatabase, URL) {
        let fixture = try #require(Bundle.module.url(forResource: "store-v6", withExtension: "sqlite", subdirectory: "Fixtures"))
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("padsync-upgrade-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let file = dir.appendingPathComponent(AppDatabase.fileName)
        try FileManager.default.copyItem(at: fixture, to: file)
        return (try AppDatabase.open(at: file), dir)
    }

    @Test func theFileNameIsUnchanged() {
        #expect(AppDatabase.fileName == "padsync.sqlite")
    }

    @Test func migrationsAreTheSameIdentifiers() throws {
        let (db, dir) = try openFixture()
        defer { try? FileManager.default.removeItem(at: dir) }
        let applied = try db.writer.read { try String.fetchAll($0, sql: "SELECT identifier FROM grdb_migrations ORDER BY identifier") }
        #expect(applied == ["v1", "v2", "v3", "v4", "v5", "v6", "v7"])
    }

    @Test func everyRowSurvivesWithItsStampAndDirtyFlag() throws {
        let (db, dir) = try openFixture()
        defer { try? FileManager.default.removeItem(at: dir) }
        let rows = try db.writer.read { try Entity.fetchAll($0).sorted { $0.id < $1.id } }
        #expect(rows.map(\.id) == ["card-1", "nb-1", "sec-1", "st-1", "st-2", "tb-1"])
        let byId = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        #expect(byId["sec-1"]?.dirty == true && byId["nb-1"]?.dirty == false)
        #expect(byId["st-2"]?.deleted == true && byId["st-2"]?.dirty == true)
        #expect(byId["st-1"]?.hlc == "1732000000002-0003-other99")
        // Unknown fields, nested ones and explicit nulls are kept as they were written.
        #expect(byId["sec-1"]?.data["unknownField"] == .array([.null, .object(["nested": .bool(true)])]))
        #expect(byId["sec-1"]?.data["order"] == .double(1.5))
        #expect(byId["card-1"]?.data["explicitNull"] == .null)
        #expect(byId["tb-1"]?.data["text"]?.string == "héllo ∑ 𝑥")
    }

    @Test func eventsRevisionsAndInkTextSurvive() throws {
        let (db, dir) = try openFixture()
        defer { try? FileManager.default.removeItem(at: dir) }
        let events = try db.writer.read { try PadEvent.fetchAll($0).sorted { $0.id < $1.id } }
        #expect(events.map(\.id) == ["ev-1", "ev-2"])
        #expect(events.map(\.synced) == [false, true])
        #expect(events.first?.sectionId == "sec-1" && events.last?.sectionId == nil)
        let history = try db.localHistory(notebookId: "nb-1", sectionId: "sec-1")
        #expect(history.contains { $0.id == "tb-1" && $0.hlc == "1731999999999-0000-fixture1" && $0.data["text"]?.string == "old" })
        let ink = try db.writer.read { try String.fetchOne($0, sql: "SELECT text FROM inkText WHERE sectionId = 'sec-1'") }
        #expect(ink == "hello world")
    }

    @Test func theDeviceAndSyncStateSurvive() throws {
        let (db, dir) = try openFixture()
        defer { try? FileManager.default.removeItem(at: dir) }
        #expect(db.device == "fixture1")
        #expect(try db.cursor() == 4242)
        #expect(try db.roomGeneration() == "gen-7")
        #expect(try db.quarantinedCount() == 1)
        #expect(try db.snapshotProgress() == AppDatabase.SnapshotProgress(after: 100, upto: 5000, fresh: false))
        let lastOpen = try db.writer.read { try AppDatabase.lastOpenNotebookId($0) }
        #expect(lastOpen == "nb-1")
        // The next push carries the dirty rows and unsent events, as before the upgrade.
        let batch = try db.pendingBatch(entityLimit: 100, eventLimit: 100)
        #expect(Set(batch.entities.map(\.id)) == ["sec-1", "st-2", "tb-1"])
        #expect(batch.events.map(\.id) == ["ev-1"])
        #expect(batch.since == 4242)
        // The clock starts past every stored stamp.
        #expect(HLC.isNewer(db.hlc.now(), than: "1732000000005-0000-fixture1"))
    }
}
