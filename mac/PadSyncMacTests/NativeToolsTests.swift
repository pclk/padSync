import Foundation
import GRDB
import PadData
import PadModel
import XCTest
@testable import padSync

@MainActor
final class NativeToolsTests: XCTestCase {
    private struct Offline: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { (Data("{}".utf8), 200) }
    }
    private func row(_ id: String, _ kind: Entity.Kind, _ data: JSONValue, book: String = "math") -> Entity {
        Entity(id: id, kind: kind, notebookId: book, parentId: "", data: data, hlc: "", deleted: false, dirty: false)
    }

    func testNativeDestinationsDoNotStartWebShell() throws {
        let defaults = UserDefaults.standard, key = MacAppModel.lastRouteKey
        let old = defaults.string(forKey: key)
        defer { defaults.set(old, forKey: key) }
        let db = try AppDatabase.inMemory()
        let app = MacAppModel(store: MacStore(database: db, transport: Offline()), webController: WebController())
        app.navigate(to: "/cards?notebook=math&tab=cards&card=two&chat=1&thread=abc")
        XCTAssertEqual(app.route, .cards(.browse))
        XCTAssertEqual(app.cardThread, "abc")
        XCTAssertEqual(app.cards.selectedID, "two")
        XCTAssertTrue(app.cardChatVisible)
        app.navigate(to: "/settings#devices")
        XCTAssertEqual(app.tool?.title, "Manage devices")
        app.tool = nil
        app.goBack()
        XCTAssertEqual(app.cards.deckNotebookId, "math")
        XCTAssertEqual(app.cardThread, "abc")
        app.importOptions(folder: "math")
        XCTAssertEqual(app.tool?.title, "Import options")
        app.tool = nil
        app.navigate(to: "/review?job=one&notebook=math")
        XCTAssertEqual(app.tool?.title, "Review AI results")
        app.tool = nil
        app.openCitation(.object(["kind":"pdf", "label":"Lecture notes", "page":1]))
        XCTAssertEqual(app.tool?.title, "Lecture notes")
        app.tool = nil
        app.navigate(to: "/doc#md-the-mac-app")
        XCTAssertEqual(app.route, .guide("md-the-mac-app"))
        XCTAssertNotNil(Bundle.main.url(forResource: "06-mac-app", withExtension: "md", subdirectory: "developer"))
        XCTAssertFalse(app.webController.hasStarted)
    }

    func testGuideFiguresKeepSurroundingTextAndLoadOffline() throws {
        let blocks = MacGuideFigure.blocks("""
        # Guide

        ## Live ink

        Before

        ![Pencil → Mac](figures/ink-sync.svg)

        After
        """)
        guard blocks.count == 4, case .markdown("# Guide") = blocks[0],
              case .markdown("## Live ink\n\nBefore") = blocks[1], case .figure(let figure) = blocks[2],
              case .markdown("After") = blocks[3] else { return XCTFail("Unexpected guide blocks") }
        XCTAssertEqual(figure.description, "Pencil → Mac")
        XCTAssertEqual(figure.id, "ink-sync")
        let root = try XCTUnwrap(Bundle.main.resourceURL?.appendingPathComponent("developer"))
        let urls = try FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)
        var names = Set<String>()
        for file in urls where file.pathExtension == "md" {
            for block in MacGuideFigure.blocks(try String(contentsOf: file, encoding: .utf8)) {
                if case .figure(let item) = block {
                    names.insert(item.id + ".svg")
                    let image = try XCTUnwrap(item.image, item.id)
                    XCTAssertGreaterThan(image.size.width, 0)
                    XCTAssertGreaterThan(image.size.height, 0)
                }
            }
        }
        let bundled = try FileManager.default.contentsOfDirectory(atPath: root.appendingPathComponent("figures").path)
        XCTAssertEqual(names, Set(bundled.filter { $0.hasSuffix(".svg") }))
    }

    func testCardChatUsesCurrentDeckAndNotes() async throws {
        let db = try AppDatabase.inMemory()
        try db.save([row("math", .notebook, .object(["title":"Series"])),
                     row("page", .section, .object(["order":1, "title":"Ratios", "blocks":.array([.object(["type":"markdown", "text":"Test the ratio."])])])),
                     row("a", .card, .object(["type":"basic","front":"First","back":"One"])),
                     row("b", .card, .object(["type":"basic","front":"Second","back":"Two"])),
                     row("x", .card, .object(["front":"Unrelated"]), book: "other")])
        let context = try await db.writer.read { db in
            try MacCardsConversation.context(db, deck: "math", current: "b", title: "Series", notes: true)
        }
        let output = try await MacFileCodec.convert(.object(["op":"bundle", "bundle":context]))
        let files = try XCTUnwrap(output.array)
        let text = try XCTUnwrap(files.first { $0.str("path") == "cards.md" }?.str("text"))
        XCTAssertTrue(text.contains("Second"))
        XCTAssertTrue(text.contains("The card on screen"))
        XCTAssertFalse(text.contains("Unrelated"))
        XCTAssertTrue(files.contains { $0.str("path") == "notebook.md" && $0.str("text").contains("Test the ratio.") })
        let plain = try await db.writer.read { db in try MacCardsConversation.context(db, deck: "math", current: nil, title: "Series", notes: false) }
        XCTAssertNil(plain["notes"])
    }

    func testProposalsAreAtomicAndIdempotent() async throws {
        let db = try AppDatabase.inMemory()
        let rows = try db.save([row("math", .notebook, .object(["title":"Series"])),
            row("page", .section, .object(["order":1,"template":"dots","title":"Old","blocks":.array([])])),
            row("card", .card, .object(["front":"Old","back":"Answer"]))])
        let files: [JSONValue] = [
            .object(["path":"cards.json", "text":.string(#"{"cards":[{"id":"card","front":"Updated"},{"front":"New","back":"Answer"}]}"#)]),
            .object(["path":"notebook.json","text":.string(#"{"sections":[{"id":"page","title":"Changed"}]}"#)]),
        ]
        let (changes, issues) = try await MacProposal.parse(job: "job", files: files, cards: [rows[2]], pages: [rows[1]])
        XCTAssertEqual(changes.count, 3)
        XCTAssertEqual(issues, [])
        var page = rows[1]
        page.data["title"] = "Remote edit"
        let fresh = try db.save([page])
        XCTAssertThrowsError(try MacProposal.apply(changes, job: "job", notebook: "math", parent: "", database: db))
        let saved = try await db.writer.read { db in try Entity.fetchOne(db, key: "card") }
        XCTAssertEqual(saved?.data.str("front"), "Old")
        let (next, _) = try await MacProposal.parse(job: "job", files: files, cards: [rows[2]], pages: fresh)
        for _ in 0..<2 { try MacProposal.apply(next, job: "job", notebook: "math", parent: "", database: db) }
        let current = try await db.writer.read { db in (try MacCardsModel.read(db).cards, try AppDatabase.liveSections(db, notebookId: "math")) }
        XCTAssertEqual(current.0.count, 2)
        XCTAssertTrue(current.0.contains { $0.id == "card-job-1" })
        XCTAssertEqual(current.1.first?.data.str("title"), "Changed")
        XCTAssertEqual(current.1.first?.data.str("template"), "dots")
    }

    func testOfflineHTMLImportAndProblemSheet() async throws {
        let db = try AppDatabase.inMemory()
        let library = MacLibraryModel(database: db, sync: SyncEngine(db: db, transport: Offline()))
        let sample = Data("<title>Calculus</title><section data-concept='c'><h1>Sequences</h1><p>Limits</p><script>bad()</script></section>".utf8)
        let result = await library.importFile(url: URL(fileURLWithPath: "/tmp/notes.html"), folderId: "course", prepared: sample)
        let id = try XCTUnwrap(result, library.importError ?? "")
        let pages = try await db.writer.read { db in try AppDatabase.liveSections(db, notebookId: id) }
        let body = try XCTUnwrap(pages.first?.data["html"]?.str("body"))
        XCTAssertTrue(body.contains("Limits"))
        XCTAssertFalse(body.contains("bad()"))
        let split = try await MacFileCodec.convert(.object(["op":"split", "pages":.array([.object(["text":"1. First question\n2. Second question"])]),
            "answers":.array([.object(["text":"1. First solution\n2. Second solution"])])]))
        XCTAssertEqual(split.array?.count, 2)
        let sections = try await MacFileCodec.convert(.object(["op":"sheet","drafts":split,"source":.object(["attachmentId":"local-test","name":"Sheet"])]))
        XCTAssertTrue(sections.array?.first?.str("solution").contains("First solution") == true)
    }

    func testFailedUploadAbortsWithoutPublishing() async throws {
        let id = UUID().uuidString
        let calls = Calls()
        let client = MacChatClient(transport: { request in
            if request.httpMethod == "PUT" {
                await calls.add("put")
                return (Data(), 500)
            }
            let json = try JSONValue.parse(request.httpBody ?? Data())
            await calls.add(json.str("action"))
            return (JSONValue.object(["id":.string(id), "urls":.array([.string("/api/pdfs/\(id)/parts/1")])]).serialized(), 200)
        })
        let pdf = NativeBridge.ExtractedPDF(sha256: "test", pages: [.init(width: 10, height: 20, text: "A")], preview: nil)
        do {
            _ = try await MacImportFile.upload(Data([1,2,3]), pdf, name: "A.pdf", notebook: "math", client: client) { _ in }
            XCTFail("Failed part accepted")
        } catch { XCTAssertTrue(error.localizedDescription.contains("500")) }
        let actual = await calls.events
        XCTAssertEqual(actual, ["create", "put", "abort"])
    }
    private actor Calls {
        var events: [String] = []
        func add(_ event: String) { events.append(event) }
    }

    func testPassageSelectsOnlyTheSavedInkAndChecksPaths() {
        let selected = QuartzRenderer.StrokeSpec(tool: "pen", color: "#000000", size: 2, pts: [10,10,1,0,14,14,1,0], stride: 4)
        let neighbor = QuartzRenderer.StrokeSpec(tool: "pen", color: "#ff0000", size: 2, pts: [11,11,1,0,13,13,1,0], stride: 4)
        var options = NotebookContextOptions()
        options.restoredIDs = ["a"]
        XCTAssertEqual(options.inkSelection([selected,neighbor], ids: ["a","b"])?.0.strokes, [selected])
        XCTAssertNil(options.inkSelection([neighbor], ids: ["b"]))
        XCTAssertNil(MacReference.components("week/../private"))
        XCTAssertNil(MacReference.components("/absolute"))
        XCTAssertEqual(MacRecording.anchor(.object(["module":"CS","id":"one","t":25]))?["t"]?.jsNumber, 25)
        XCTAssertFalse(MacAccountTool.active(.object(["id":"lost","expiresAt":"2020-01-01T00:00:00Z"]), now: .now))
    }
}
