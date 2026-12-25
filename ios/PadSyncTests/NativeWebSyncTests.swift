import Foundation
import GRDB
import PencilKit
import PDFKit
import QuickLook
import Testing
@testable import padSync

/// The native half of scripts/two-device/native-web.mjs (PS-014): a real PencilKit stroke written
/// here, through StrokeCodec, SQLite, SyncEngine and the sync socket, reaches the web app on a local
/// Worker; then its erase does. Runs only when the script sets PADSYNC_TEST_BASE_URL (and the rest),
/// so the ordinary unit suite never touches the network.
///
/// Environment: PADSYNC_TEST_BASE_URL, PADSYNC_TEST_SESSION (Server.swift), PADSYNC_NOTEBOOK_ID,
/// PADSYNC_SECTION_ID, and PADSYNC_COORD_DIR, a folder the script and this test take turns in:
/// this writes `stroke-id`, waits for `seen`, then writes `erased`.
@MainActor
struct NativeWebSyncTests {
    nonisolated static let env = ProcessInfo.processInfo.environment
    nonisolated static var enabled: Bool { Server.testBase != nil && env["PADSYNC_COORD_DIR"] != nil }

    @Test(.enabled(if: NativeWebSyncTests.enabled, "set by scripts/two-device/native-web.mjs"))
    func aStrokeAndItsEraseReachTheWeb() async throws {
        let notebook = try #require(Self.env["PADSYNC_NOTEBOOK_ID"])
        let sectionId = try #require(Self.env["PADSYNC_SECTION_ID"])
        let coord = URL(fileURLWithPath: try #require(Self.env["PADSYNC_COORD_DIR"]))
        // A store on disk of its own (the next run could reopen it), not the app's.
        let file = coord.appendingPathComponent("native.sqlite").path
        let db = try AppDatabase(DatabasePool(path: file))
        let sync = SyncEngine(db: db)
        let socket = SyncSocket()
        sync.socket = socket
        socket.onRows = { [sync] rows in Task { await sync.applyRows(rows) } }
        socket.active = true
        defer { socket.active = false }

        // Pull until the notebook the web imported is here.
        try await pump(sync) { try db.writer.read { try Entity.fetchOne($0, key: sectionId) } != nil }
        let pulled = try await db.writer.read { try Entity.fetchOne($0, key: notebook) }
        #expect(pulled?.kind == .notebook)

        // A scan synced from the Mac. Open the original from the Worker, then
        // check the same file the Sources reader and offline status will use.
        let course = CourseOffline(courseId: "course-" + notebook, database: db, sync: sync)
        await course.inspect()
        let original = try #require(course.sources.first)
        let doc = try #require(original.documentId)
        let url = PDFFiles.localURL(doc)
        defer { try? FileManager.default.removeItem(at: url) }
        #expect(course.readiness?.missing.isEmpty == true && course.here.isEmpty)
        await course.keep([original])
        while course.busy { try await Task.sleep(for: .milliseconds(20)) }
        #expect(QLPreviewController.canPreview(url as NSURL))
        #expect(PDFDocument(url: url)?.string?.contains("Server original \(notebook.suffix(8))") == true)
        await course.inspect()
        #expect(course.readiness?.filesReady == 1 && course.readiness?.status == .ready)

        // A notebook made from it uses the server's copy, so the other devices can open it.
        let importer = Importer(database: db, sync: sync)
        let made = await importer.run([original], folder: course.courseId, fetch: course.fetchFile)
        let fromSource = try #require(made.first)
        try await pump(sync) { try db.writer.read { try Entity.fetchOne($0, key: fromSource) }?.dirty == false }

        // Draw: a real PencilKit stroke, encoded as the editor does.
        let points = (0..<24).map { i in
            PKStrokePoint(location: CGPoint(x: 700 + Double(i) * 12, y: 300 + sin(Double(i) / 3) * 20), timeOffset: Double(i) * 0.012,
                          size: CGSize(width: 3.4, height: 3.4), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        let stroke = PKStroke(ink: PKInk(.pen, color: UIColor(red: 0x1d / 255, green: 0x4e / 255, blue: 0xd8 / 255, alpha: 1)),
                              path: PKStrokePath(controlPoints: points, creationDate: .now))
        let id = newId()
        _ = try db.save([Entity(id: id, kind: .stroke, notebookId: notebook, parentId: sectionId,
                                data: StrokeCodec.data(for: stroke, device: db.device), hlc: "", deleted: false, dirty: true)])
        try await pump(sync) { try !Self.dirty(db, id) }
        try id.write(to: coord.appendingPathComponent("stroke-id"), atomically: true, encoding: .utf8)

        // The web has it: erase it here.
        try await waitFor(coord.appendingPathComponent("seen"), seconds: 120)
        let stored = try await db.writer.read { try Entity.fetchOne($0, key: id) }
        var gone = try #require(stored)
        gone.deleted = true
        _ = try db.save([gone])
        try await pump(sync) { try !Self.dirty(db, id) }
        try "1".write(to: coord.appendingPathComponent("erased"), atomically: true, encoding: .utf8)
        #expect(socket.status == .live, "the socket carried the sync")

        try await checkParity(db, fixture: coord.appendingPathComponent("parity.json"))
    }

    /// The same examples as tests/device-parity.test.ts, through the signed-in store and Jobs API.
    private func checkParity(_ db: AppDatabase, fixture: URL) async throws {
        let data = try JSONValue.parse(Data(contentsOf: fixture))
        let files = try await db.writer.read { try PhoneCourseFile.load($0, course: "course") }
        let pending = try #require(data["pending"]?.array).compactMap(\.string)
        let rereads = try #require(data["rereads"]?.array).compactMap(\.string)
        #expect(files.filter(\.needsProcessing).map(\.id).sorted() == pending)
        #expect(files.map(\.id).sorted() == (pending + rereads).sorted())
        let picks = try #require(data["picks"]?.object).compactMapValues(\.string)
        let payload = try #require(PhoneCourseSelection(files, picked: picks).payload)
        for (id, version) in [("replacement", "v1"), ("book", "v5"), ("extra", "v7"), ("missing", "v10")] {
            var stale = picks
            stale[id] = version
            #expect(PhoneCourseSelection(files, picked: stale).payload == nil)
        }
        #expect(PhoneCourseSelection(files, picked: [:]).payload == nil)

        let suite = "parity-\(UUID())"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let store = DeviceSettingsStore(defaults: defaults)
        await store.refresh()
        #expect(store.settings.prompts.map(\.json) == data["normalized"]?.array)
        let limit = Int(try #require(store.stored(CardReminders.newPerDayKey)?.int))
        #expect(Int64(limit) == data["newPerDay"]?.int)
        let now = try #require(data["now"]?.int)
        let snapshot = try await db.writer.read { try CardsModel.read($0) }
        let introduced = Cards.introducedToday(snapshot.schedules.values, now: now)
        let review = Cards.queue(snapshot.reviewCards, states: snapshot.schedules, now: now, newPerDay: limit, introducedToday: introduced)
        #expect(review.queue.map(\.stateId) == data["queue"]?.array?.compactMap(\.string))
        let reminders = CardReminders.prompts(cards: snapshot.cards, states: snapshot.states)
        let date = Date(timeIntervalSince1970: Double(now) / 1000)
        #expect(reminders.unseen == review.counts.unseen)
        #expect(CardReminders.waiting(reminders, at: date, now: date, newPerDay: limit) == review.queue.count)

        // Let the real desktop browser prepare the exact picks. No bridge or model runs here.
        let board = PhoneJobs()
        await board.refresh()
        let request = UUID().uuidString.lowercased()
        let id = "job_" + request
        try await board.send("/api/jobs/course-requests", ["requestId": request, "courseId": "course",
                                                            "target": "browser", "action": "process", "files": payload])
        let deadline = Date.now.addingTimeInterval(30)
        while board.jobs.first(where: { $0.id == id })?.status == "uploading", Date.now < deadline {
            try await Task.sleep(for: .milliseconds(250))
            await board.refresh()
        }
        let job = try #require(board.jobs.first { $0.id == id })
        try #require(job.canDirect && job.status == "queued", "\(job.error ?? job.state)")
        #expect(job.selectedCount == picks.count)
        let activity = try await board.activity(id: id, includeFiles: true)
        #expect(activity.selection == picks)
        try await board.send("/api/jobs/\(id)/workspace", ["paused": true, "priority": 1])
        try await board.send("/api/jobs/\(id)/workspace", ["weekChange": ["week": 1, "skip": true] as [String: Any]])
        let paused = try #require(board.jobs.first { $0.id == id })
        #expect(paused.state == "Paused" && paused.skip == [1] && paused.priority == nil)
        try await board.send("/api/jobs/\(id)/cancel")
    }

    static func dirty(_ db: AppDatabase, _ id: String) throws -> Bool {
        try db.writer.read { try Entity.fetchOne($0, key: id) }?.dirty ?? true
    }

    /// Sync rounds (snapshot first, as a new store needs) until `done`, or fail after 60 s.
    private func pump(_ sync: SyncEngine, until done: () throws -> Bool) async throws {
        let deadline = Date.now.addingTimeInterval(60)
        while Date.now < deadline {
            if let more = try await sync.snapshotOnce(), more { continue }
            _ = try await sync.syncOnce()
            if [.needsLogin, .error, .localOnly].contains(sync.status) { Issue.record("sync stopped: \(sync.status)"); return }
            if try done() { return }
            try await Task.sleep(for: .milliseconds(25))
        }
        Issue.record("timed out syncing with the local Worker")
    }

    private func waitFor(_ file: URL, seconds: Double) async throws {
        let deadline = Date.now.addingTimeInterval(seconds)
        while !FileManager.default.fileExists(atPath: file.path) {
            guard Date.now < deadline else { throw CancellationError() }
            try await Task.sleep(for: .milliseconds(25))
        }
    }
}
