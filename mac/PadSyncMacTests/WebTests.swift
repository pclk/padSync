import CoreGraphics
import PadData
import PadModel
import UniformTypeIdentifiers
import XCTest
@testable import padSync

final class WebTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            (Data("{}".utf8), 200)
        }
    }

    func testPageNoticesAreChecked() {
        let ok = PageNotice(["kind": "reply", "id": "reply-j1", "title": "Lecture 4", "body": "Because.", "path": "/cards"])
        XCTAssertEqual(ok?.path, "/cards")
        XCTAssertNil(PageNotice(["kind": "spam", "id": "x", "title": "t", "body": "b"]))
        XCTAssertNil(PageNotice(["kind": "reply", "id": "", "title": "t", "body": "b"]))
        XCTAssertNil(PageNotice(["kind": "reply", "id": "x", "title": "t", "body": "b", "path": "//evil"])?.path)
        XCTAssertEqual(PageNotice(["kind": "notice", "id": "x", "title": String(repeating: "t", count: 500), "body": "b"])?.title.count, 120)
    }

    func testDownloadsNeverOverwrite() {
        let folder = URL(fileURLWithPath: "/d")
        let taken: Set<String> = ["/d/Notes.pdf", "/d/Notes 2.pdf"]
        XCTAssertEqual(WebController.unusedURL(in: folder, name: "Notes.pdf", exists: { taken.contains($0) }).path, "/d/Notes 3.pdf")
        XCTAssertEqual(WebController.unusedURL(in: folder, name: "a/b:c", exists: { _ in false }).path, "/d/a-b-c")
        XCTAssertEqual(WebController.unusedURL(in: folder, name: "", exists: { _ in false }).path, "/d/download")
    }

    @MainActor
    func testStateUpdatesDoNotEagerlyInstantiateWebView() {
        let controller = WebController()
        XCTAssertNil(controller.loadedWebView)
        controller.setCovered(true)
        controller.setFocused(false)
        controller.setCovered(false)
        controller.setFocused(true)
        controller.reload()
        XCTAssertNil(controller.loadedWebView)
    }

    @MainActor
    func testLibraryLocalMutationsBypassRemoteThrottleBacklog() async throws {
        let db = try AppDatabase.inMemory()
        let sync = SyncEngine(db: db, transport: StubTransport())
        let lib = MacLibraryModel(database: db, sync: sync)

        var bookIds: [String] = []
        for i in 0..<10 {
            let id = try lib.createNotebook(title: "Book \(i)")
            var e = try XCTUnwrap(try lib.fetchEntity(id))
            e.data["reading"] = .object(["shelf": .bool(true)])
            try db.save([e])
            bookIds.append(id)
        }
        // Wait for initial observation to settle
        for _ in 0..<60 where lib.snapshot.notebooks.count < 10 {
            try await Task.sleep(for: .milliseconds(10))
        }

        // Batch shelf move + immediate rename must reflect well under the old 500 ms × N throttle backlog.
        let t0 = ContinuousClock.now
        _ = lib.setShelf(bookIds, false)
        try lib.renameNotebook(id: bookIds[0], title: "Renamed Immediately")
        for _ in 0..<50 {
            if lib.snapshot.notebookMap[bookIds[0]]?.title == "Renamed Immediately" &&
               lib.snapshot.notebookMap[bookIds[9]]?.onShelf == false { break }
            try await Task.sleep(for: .milliseconds(5))
        }
        let elapsed = t0.duration(to: .now)
        XCTAssertEqual(lib.snapshot.notebookMap[bookIds[0]]?.title, "Renamed Immediately")
        XCTAssertEqual(lib.snapshot.notebookMap[bookIds[9]]?.onShelf, false)
        XCTAssertLessThan(elapsed, .milliseconds(250), "Local mutations must not sit behind the 500 ms remote throttle")
    }

    @MainActor
    func testCardsAnswerAndDecideUpdateSnapshotOptimistically() async throws {
        let db = try AppDatabase.inMemory()
        let sync = SyncEngine(db: db, transport: StubTransport())
        let cards = MacCardsModel(database: db, sync: sync)
        let nbId = "nb-opt"
        let cardId = try cards.createCard(notebookId: nbId, front: "Q1", back: "A1")
        XCTAssertEqual(cards.snapshot.reviewCards.first?.id, cardId, "createCard must update snapshot synchronously")
        let item = try XCTUnwrap(cards.queueResult.queue.first)
        try cards.answer(item, grade: .good)
        XCTAssertNotNil(cards.snapshot.schedules[item.stateId], "answer must update schedule synchronously")
        let rc = try XCTUnwrap(cards.snapshot.reviewCards.first)
        try cards.decide(rc, status: "excluded")
        XCTAssertEqual(cards.snapshot.reviewCards.first?.status, "excluded", "decide must update snapshot synchronously")
    }

    @MainActor
    func testMacFileCodecPerformanceRunsWithoutWebKit() async throws {
        let result = try await MacFileCodec.convert(.object([
            "op": .string("performance"),
            "timings": .object(["debounceMs": .int(1500)]),
        ]))
        XCTAssertGreaterThan(result["resources"]?.array?.count ?? 0, 0)
        XCTAssertEqual(result["samples"]?.array?.count, 4)
    }

    @MainActor
    func testChatAttachPreservesJPEGBytesWithoutReencoding() throws {
        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let ctx = try XCTUnwrap(CGContext(
            data: nil, width: 64, height: 64, bitsPerComponent: 8, bytesPerRow: 0,
            space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ))
        ctx.setFillColor(CGColor(srgbRed: 0.2, green: 0.4, blue: 0.8, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: 64, height: 64))
        let img = try XCTUnwrap(ctx.makeImage())
        let jpeg = try XCTUnwrap(QuartzRenderer.encodeImage(img, type: UTType.jpeg.identifier as CFString, quality: 0.85))
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("test-\(UUID().uuidString).jpg")
        try jpeg.write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        let chat = MacChatModel(scopeId: "nb-attach")
        chat.attach([url])
        XCTAssertEqual(chat.attachments.count, 1)
        XCTAssertEqual(chat.attachments[0]["mime"]?.string, "image/jpeg")
        XCTAssertEqual(chat.attachments[0]["base64"]?.string, jpeg.base64EncodedString())
    }
}
