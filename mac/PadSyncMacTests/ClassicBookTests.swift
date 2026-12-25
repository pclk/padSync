import AppKit
import PadData
import PadModel
import XCTest
@testable import padSync

/// The classic novels the Books shelf offers, from the folder in the app.
@MainActor
final class ClassicBookTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { (Data("{}".utf8), 200) }
    }

    func testChoosingOnePutsItOnTheShelfWithItsCover() async throws {
        XCTAssertEqual(ClassicBook.all.count, 8)
        for book in ClassicBook.all {
            XCTAssertNotNil(book.file, book.title)
            XCTAssertNotNil(book.cover.flatMap(NSImage.init(contentsOf:)), book.title)
        }
        let app = MacAppModel(store: MacStore(database: try AppDatabase.inMemory(), transport: StubTransport()), webController: WebController())
        let gatsby = try XCTUnwrap(ClassicBook.all.first { $0.id == "the-great-gatsby" })
        let added = await app.library.importFile(url: try XCTUnwrap(gatsby.file), asBook: true)
        let id = try XCTUnwrap(added, app.library.importError ?? "")
        for _ in 0..<300 where app.library.snapshot.books.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
        let book = try XCTUnwrap(app.library.snapshot.notebookMap[id])
        XCTAssertTrue(book.onShelf)
        XCTAssertEqual(book.title, gatsby.title)
        XCTAssertEqual(book.reading?["author"]?.string, gatsby.author)
        XCTAssertEqual(book.reading?["cover"]?.string?.hasPrefix("data:image/jpeg;base64,"), true)
        XCTAssertGreaterThan(app.library.snapshot.pages[id] ?? 0, 9)
        XCTAssertEqual(ClassicBook.toAdd(app.library.snapshot.books).count, 7, "it isn't offered again")
    }
}
