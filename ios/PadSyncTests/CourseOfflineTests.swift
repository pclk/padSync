import CryptoKit
import Foundation
import GRDB
import Testing
import UIKit
@testable import padSync

/// What a course keeps on this device (Library/CourseOffline.swift, plan 6.4): readiness counts what
/// this device holds, a download fetches only what was chosen and is missing, a failure and a PDF
/// still only on another device are named, and a retry gets the rest.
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
        c.hasFile = { files.have.contains($0.storedId ?? "") }
        c.fetchFile = { file in try await c.fetchPdf(file.storedId ?? "") }
        c.removeFile = { files.have.remove($0.storedId ?? "") }
        return c
    }

    private func settle(_ c: CourseOffline) async throws {
        while c.busy { try await Task.sleep(for: .milliseconds(10)) }
    }

    private func source(_ path: String, _ size: Int64, _ fingerprint: String, state: String = "new", course: String = "course") -> Entity {
        Entity(id: path, kind: .source, notebookId: course, parentId: "",
               data: .object(["path": .string(path), "origin": "folder", "state": .string(state),
                              "size": .int(size), "fingerprint": .string(fingerprint)]),
               hlc: "", deleted: false, dirty: true)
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
        await c.keepNotebooks()
        try await settle(c)
        r = try #require(c.readiness)
        #expect(files.fetched == ["doc-a"])
        #expect(r.status == .partial && r.pdfsReady == 1)
        #expect(r.missing.first { $0.documentId == "local-x" }?.reason != nil)
        #expect(r.missing.first { $0.documentId == "doc-b" }?.reason != nil)
        files.fail = [] // the Mac has since sent local-x
        c.download()
        try await settle(c)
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
    @Test func downloadsExactlyTheChosenFiles() async throws {
        let db = try seed()
        let files = Files(), a = String(repeating: "a", count: 64), b = String(repeating: "b", count: 64), v = String(repeating: "d", count: 64)
        let c = course(db, files)
        try db.save([source("L10.pdf", 49_999_999, a), source("L2.PDF", 35_000_000, b),
                     source("Slides/L2.pdf", 35_000_000, b), source("Big.pdf", 50_000_000, b),
                     source("Video.mp4", 500, v), source("Wrong.pdf", 500, a, course: "other"),
                     source("Gone.pdf", 500, a, state: "deleted"), source("../outside.pdf", 500, a)])
        await c.inspect()
        #expect(c.sources.map(\.path) == ["Big.pdf", "L2.PDF", "L10.pdf", "Slides/L2.pdf", "Video.mp4"])
        #expect(c.sources.compactMap(\.documentId) == ["source-" + b, "source-" + a, "source-" + b])
        #expect(c.readiness?.filesTotal == 5 && c.readiness?.missing.isEmpty == true, "nothing is wanted until it's chosen")
        func pick(_ paths: String...) -> [CourseSource] { c.sources.filter { paths.contains($0.path) } }

        // One file and a recording the server has no copy of; neither brings the notebooks' PDFs along.
        files.fail = ["source-" + a]
        await c.keep(pick("L10.pdf", "Video.mp4"))
        try await settle(c)
        #expect(files.fetched == ["file-" + v])
        #expect(c.readiness?.missing.map(\.name) == ["L10.pdf"] && c.failures["source-" + a] != nil)
        // Choosing another doesn't try the failed one again; asking for what's missing does.
        files.fail = []
        await c.keep(pick("L2.PDF"))
        try await settle(c)
        #expect(files.fetched == ["file-" + v, "source-" + b])
        #expect(c.here == ["L2.PDF", "Slides/L2.pdf", "Video.mp4"], "the same file in two folders is one download")
        c.download()
        try await settle(c)
        #expect(files.fetched.last == "source-" + a && c.readiness?.status == .ready && c.readiness?.pdfsReady == 0)

        // Another visit to the course remembers the choice; a replaced original is missing again.
        let later = course(db, files)
        try db.save([source("L10.pdf", 1_000, String(repeating: "c", count: 64), state: "changed")])
        await later.inspect()
        #expect(later.chosen == ["L10.pdf", "L2.PDF", "Video.mp4"] && later.readiness?.status == .partial)
        #expect(later.readiness?.missing.map(\.documentId) == ["source-" + String(repeating: "c", count: 64)])
    }

    @Test func removingKeepsWhatANotebookIsDrawnOn() async throws {
        let db = try seed()
        let files = Files(), a = String(repeating: "a", count: 64), b = String(repeating: "b", count: 64)
        let c = course(db, files)
        try db.save([source("L1.pdf", 500, a), source("L2.pdf", 500, b),
                     Entity(id: "drawn", kind: .section, notebookId: "nb1", parentId: "",
                            data: .object(["pdf": .object(["documentId": .string("source-" + a), "name": "L1.pdf", "page": 1])]), hlc: "", deleted: false, dirty: true)])
        await c.inspect()
        await c.keep(c.sources)
        try await settle(c)
        #expect(c.here == ["L1.pdf", "L2.pdf"])
        #expect(c.notebooks(on: c.sources[0]).map(\.title) == ["Week 1"])
        await c.remove(c.sources)
        #expect(c.here == ["L1.pdf"] && files.have == ["source-" + a])
        #expect(c.chosen.isEmpty && c.readiness?.status == .notDownloaded)
    }

    /// A course downloaded before files were chosen one by one keeps what it has, and its notebooks.
    @Test func anEarlierWholeCourseDownloadKeepsWhatItHas() async throws {
        let db = try seed()
        let files = Files(), a = String(repeating: "a", count: 64), b = String(repeating: "b", count: 64)
        files.have = ["source-" + a, "doc-a", "doc-b", "local-x"]
        try db.save([source("L1.pdf", 500, a), source("New.pdf", 500, b)])
        try await db.writer.write { try AppDatabase.setMeta($0, CourseOffline.recordKey("course"), .object(["state": "done", "downloadedAt": .int(1)])) }
        let c = course(db, files)
        await c.inspect()
        #expect(c.chosen == ["L1.pdf"] && c.readiness?.keepsNotebooks == true && c.readiness?.status == .ready)
        await c.keep(c.sources.filter { $0.path == "New.pdf" })
        try await settle(c)
        #expect(c.chosen == ["L1.pdf", "New.pdf"] && c.readiness?.keepsNotebooks == true)
    }

    @Test func makesANotebookOnTheDownloadedCopy() async throws {
        let db = try seed()
        let pdf = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 600, height: 800)).pdfData { context in
            for text in ["Relations", "Partitions"] {
                context.beginPage()
                (text as NSString).draw(at: CGPoint(x: 72, y: 72), withAttributes: nil)
            }
        }
        let hash = SHA256.hash(data: pdf).map { String(format: "%02x", $0) }.joined()
        try db.save([source("Week 5/Slides.PDF", Int64(pdf.count), hash), source("Notes.docx", 500, hash)])
        let sync = SyncEngine(db: db), importer = Importer(database: db, sync: sync)
        let c = CourseOffline(courseId: "course", database: db, sync: sync)
        await c.inspect()
        let slides = try #require(c.sources.first { $0.isPDF }), url = try #require(slides.localURL)
        defer { try? FileManager.default.removeItem(at: url) }
        #expect(c.sources.filter(\.canBeNotebook) == [slides])
        let made = await importer.run([slides], folder: c.courseId) { _ in try pdf.write(to: url) }
        #expect(importer.problems.isEmpty)
        let id = try #require(made.first)
        let (notebook, pages) = try await db.writer.read { (try Entity.fetchOne($0, key: id), try AppDatabase.liveSections($0, notebookId: id)) }
        #expect(notebook?.data["title"]?.string == "Slides" && notebook?.data["folderId"]?.string == "course")
        #expect(pages.map { $0.data["pdf"]?["documentId"]?.string } == [slides.documentId, slides.documentId])
        #expect(pages.first?.data["pdf"]?["text"]?.string?.contains("Relations") == true)
        await c.inspect()
        #expect(c.notebooks(on: slides) == [.init(id: id, title: "Slides")])

        // A file that can't be had is named, and leaves no notebook.
        let none = await importer.run([slides], folder: c.courseId) { _ in throw URLError(.notConnectedToInternet) }
        #expect(none.isEmpty && importer.problems.first?.hasPrefix("Slides.PDF: ") == true)
    }
}
