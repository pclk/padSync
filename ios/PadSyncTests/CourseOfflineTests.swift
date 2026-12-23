import Foundation
import GRDB
import Testing
@testable import padSync

/// A course downloaded for offline study (Library/CourseOffline.swift, plan 6.4): readiness counts
/// what this device holds, a download fetches only what's missing, a failure and a PDF still only
/// on another device are named, and a retry gets the rest.
@MainActor
struct CourseOfflineTests {
    final class Files: @unchecked Sendable { var have: Set<String> = []; var fail: Set<String> = []; var fetched: [String] = [] }

    private func seed() throws -> AppDatabase {
        let db = try AppDatabase.inMemory()
        func e(_ id: String, _ kind: Entity.Kind, _ nb: String, _ data: [String: JSONValue], parent: String = "") -> Entity {
            Entity(id: id, kind: kind, notebookId: nb, parentId: parent, data: .object(data), hlc: "", deleted: false, dirty: true)
        }
        try db.save([
            e("course", .folder, "course", ["name": "Algebra", "course": .object(["code": "MA201"])]),
            e("nb1", .notebook, "nb1", ["title": "Week 1", "folderId": "course", "createdAt": 1]),
            e("nb2", .notebook, "nb2", ["title": "Week 2", "folderId": "course", "createdAt": 1]),
            e("s1", .section, "nb1", ["pdf": .object(["documentId": "doc-a", "name": "a.pdf", "page": 1])]),
            e("s2", .section, "nb1", ["pdf": .object(["documentId": "doc-a", "name": "a.pdf", "page": 2])]),
            e("s3", .section, "nb2", ["pdf": .object(["documentId": "doc-b", "name": "b.pdf", "page": 1])]),
            e("s4", .section, "nb2", ["pdf": .object(["documentId": "local-x", "name": "phone.pdf", "page": 1])]),
            e("k1", .card, "nb1", ["type": "basic", "front": "Q", "back": "A", "createdAt": 1]),
            e("k1:0", .cardstate, "nb1", ["due": 1, "reps": 1], parent: "k1"),
            e("k2", .card, "course", ["type": "basic", "front": "Q", "back": "A", "createdAt": 1]),
        ])
        return db
    }

    private func course(_ db: AppDatabase, _ files: Files) -> CourseOffline {
        let c = CourseOffline(courseId: "course", database: db, sync: SyncEngine(db: db))
        c.hasPdf = { files.have.contains($0) }
        c.fetchPdf = { id in
            if files.fail.contains(id) { throw URLError(.timedOut) }
            files.fetched.append(id)
            files.have.insert(id)
        }
        return c
    }

    @Test func readinessThenDownloadThenRetry() async throws {
        let db = try seed()
        let files = Files()
        files.fail = ["doc-b", "local-x"]
        let c = course(db, files)
        await c.inspect()
        var r = try #require(c.readiness)
        #expect(r.status == .notDownloaded && r.notebooksTotal == 2 && r.pdfsTotal == 3 && r.pdfsReady == 0)
        #expect(r.cardsTotal == 2 && r.cardsReady == 1)
        c.download()
        while c.busy { try await Task.sleep(for: .milliseconds(10)) }
        r = try #require(c.readiness)
        #expect(files.fetched == ["doc-a"])
        #expect(r.status == .partial && r.pdfsReady == 1)
        #expect(r.missing.first { $0.documentId == "local-x" }?.reason != nil)
        #expect(r.missing.first { $0.documentId == "doc-b" }?.reason != nil)
        files.fail = [] // the Mac has since sent local-x
        c.download()
        while c.busy { try await Task.sleep(for: .milliseconds(10)) }
        #expect(files.fetched.first == "doc-a" && Set(files.fetched) == ["doc-a", "doc-b", "local-x"] && files.fetched.count == 3, "a retry fetches only what's missing")
        #expect(c.readiness?.status == .ready)
    }
}

extension CourseOfflineTests {
    /// A download also fetches the printed pages' canonical layouts (plan 4.3): one revision per
    /// printed page, numbered as the editor numbers them; PDF pages alone have none.
    @Test func namesThePrintedPagesLayouts() throws {
        let db = try AppDatabase.inMemory()
        let printed: JSONValue = .object(["order": .int(1), "blocks": .array([.object(["type": .string("markdown"), "text": .string("x")])])])
        try db.save([
            Entity(id: "nb", kind: .notebook, notebookId: "nb", parentId: "", data: .object(["title": .string("N")]), hlc: "", deleted: false, dirty: true),
            Entity(id: "p0", kind: .section, notebookId: "nb", parentId: "", data: .object(["order": .int(0), "pdf": .object(["documentId": .string("d"), "page": .int(1)])]), hlc: "", deleted: false, dirty: true),
            Entity(id: "p1", kind: .section, notebookId: "nb", parentId: "", data: printed, hlc: "", deleted: false, dirty: true),
        ])
        let revs = try db.writer.read { try CourseOffline.printedRevisions($0, notebookIds: ["nb"]) }
        #expect(revs == [LayoutRevision.revision(printed, index: 1)])
    }
}

extension CourseOfflineTests {
    @Test func scannedOriginalsUsePerFileLimitAndShareOfflineCopies() async throws {
        let db = try seed()
        let files = Files(), hash = String(repeating: "a", count: 64), next = String(repeating: "b", count: 64)
        let c = course(db, files)
        func source(_ path: String, _ size: Int64, _ fingerprint: String, state: String = "new", course: String = "course") -> Entity {
            Entity(id: path, kind: .source, notebookId: course, parentId: "",
                   data: .object(["path": .string(path), "origin": "folder", "state": .string(state),
                                  "size": .int(size), "fingerprint": .string(fingerprint)]),
                   hlc: "", deleted: false, dirty: true)
        }
        try db.save([source("L10.pdf", 49_999_999, hash), source("L2.PDF", 35_000_000, next),
                     source("Slides/L2.pdf", 35_000_000, next), source("Big.pdf", 50_000_000, next),
                     source("Video.mp4", 500, hash), source("Wrong.pdf", 500, hash, course: "other"),
                     source("Gone.pdf", 500, hash, state: "deleted"), source("../outside.pdf", 500, hash)])
        await c.inspect()
        #expect(c.sources.map(\.path) == ["Big.pdf", "L2.PDF", "L10.pdf", "Slides/L2.pdf", "Video.mp4"])
        #expect(c.sources.compactMap(\.documentId) == ["source-" + next, "source-" + hash, "source-" + next])
        #expect(c.readiness?.pdfsTotal == 5)
        files.fail = ["source-" + hash]
        c.download()
        while c.busy { try await Task.sleep(for: .milliseconds(10)) }
        #expect(c.readiness?.missing.map(\.name) == ["L10.pdf"])
        #expect(files.fetched.filter { $0 == "source-" + next }.count == 1)
        files.fail = []
        c.download()
        while c.busy { try await Task.sleep(for: .milliseconds(10)) }
        #expect(c.readiness?.status == .ready)
        try db.save([source("L10.pdf", 1_000, String(repeating: "c", count: 64), state: "changed")])
        await c.inspect()
        #expect(c.readiness?.status == .partial)
        #expect(c.readiness?.missing.first?.documentId == "source-" + String(repeating: "c", count: 64))
    }
}
