import Foundation
import GRDB
import Testing
@testable import padSync

/// PS-008, PS-063, PS-064: the share inbox read one file at a time, the library shown for pending
/// shares, and share names that never collide.
@MainActor
struct ShareInboxTests {
    private func folder() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("padsync-inbox-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        return url
    }

    @Test func namesNeverCollideAndReadBackAsTheOriginal() throws {
        let a = InboxNames.make(suggestedName: "notes.pdf", fallback: "x.pdf", timestampMs: 1_700_000_000_000)
        let b = InboxNames.make(suggestedName: "notes.pdf", fallback: "x.pdf", timestampMs: 1_700_000_000_000)
        #expect(a != b)
        #expect(InboxNames.displayName(for: a) == "notes.pdf")
        #expect(InboxNames.displayName(for: InboxNames.make(suggestedName: "lec-1-final.pdf", fallback: "", timestampMs: 1)) == "lec-1-final.pdf")
        #expect(InboxNames.displayName(for: "1700000000000-old-style.pdf") == "old-style.pdf")
        #expect(InboxNames.sanitized("Scan.PDF") == "Scan.PDF")
        #expect(InboxNames.sanitized("a/b") == "b.pdf")
        #expect(InboxNames.sanitized(".hidden") == "hidden.pdf")
        #expect(InboxNames.sanitized("") == "document.pdf")

        // Two "notes.pdf" in the same millisecond both land, each with its own bytes.
        let inbox = try folder()
        for (name, bytes) in [(a, "first"), (b, "second")] { try Data(bytes.utf8).write(to: inbox.appendingPathComponent(name)) }
        let entries = Inbox.entries(in: inbox)
        #expect(entries.map(\.name) == ["notes.pdf", "notes.pdf"])
        let read = entries.compactMap { Inbox.read($0.id, in: inbox) }.map { String(decoding: Data(base64Encoded: $0.base64)!, as: UTF8.self) }
        #expect(Set(read) == ["first", "second"])
    }

    @Test func listsWithoutReadingAndReadsOneSafely() throws {
        let inbox = try folder()
        try Data("PDF".utf8).write(to: inbox.appendingPathComponent("1_ab-one.pdf"))
        try Data("x".utf8).write(to: inbox.appendingPathComponent("notes.txt"))
        let entries = Inbox.entries(in: inbox)
        #expect(entries.map(\.id) == ["1_ab-one.pdf"])
        #expect(entries[0].size == 3)
        #expect(Inbox.read("1_ab-one.pdf", in: inbox)?.base64 == Data("PDF".utf8).base64EncodedString())
        #expect(Inbox.read("missing.pdf", in: inbox) == nil)
        for bad in ["../secret.pdf", ".hidden.pdf", "a/b.pdf", ""] { #expect(Inbox.read(bad, in: inbox) == nil, "\(bad)") }
    }

    @Test func theShareSheetSaysWhatDidntCopy() {
        #expect(InboxNames.status(saved: 2, attempted: 2).hasPrefix("Saved 2 PDFs"))
        #expect(InboxNames.status(saved: 1, attempted: 2) == "Saved 1 of 2 PDFs (1 couldn't be copied). Open padSync to import them.")
        #expect(InboxNames.status(saved: 0, attempted: 2) == "Couldn't save those PDFs to padSync.")
    }

    @Test func pendingSharesShowTheLibraryWhereverTheWebViewWas() throws {
        // The previous web screens (Settings → Native screens off): the web library imports them.
        UserDefaults.standard.set(false, forKey: NativeShell.key)
        defer { UserDefaults.standard.removeObject(forKey: NativeShell.key) }
        let model = AppModel(openDatabase: { try AppDatabase.inMemory() })
        model.openWeb("/settings")
        #expect(!model.checkInbox(waiting: []))
        #expect(model.webRoute?.path == "/settings")
        model.open(notebook: "nb")
        #expect(model.checkInbox(waiting: [URL(fileURLWithPath: "/tmp/1-a.pdf")]))
        #expect(model.openNotebook == nil)
        let route = try #require(model.webRoute)
        #expect(route.path == "/")
        #expect(route.needsLoad(from: Server.url("/settings")))
        #expect(route.needsLoad(from: Server.url("/cards")))
        #expect(!route.needsLoad(from: Server.url("/")))
        model.sync.stop()
    }

    @Test func nativeScreensImportSharesThemselves() async throws {
        UserDefaults.standard.set(true, forKey: NativeShell.key)
        defer { UserDefaults.standard.removeObject(forKey: NativeShell.key) }
        let model = AppModel(openDatabase: { try AppDatabase.inMemory() })
        model.openWeb("/settings")
        let route = model.webRoute
        #expect(model.checkInbox(waiting: [URL(fileURLWithPath: "/tmp/1-a.pdf")]))
        // No web library is loaded for it: the native importer takes it.
        #expect(model.webRoute == route)
        model.sync.stop()
    }
}
