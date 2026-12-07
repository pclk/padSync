import Foundation
import GRDB
import Testing
@testable import padSync

/// EPUB import on the device (Library/Epub.swift): the corpus book becomes a notebook on the
/// Books shelf with its chapters as margin-ruled sections, and a damaged file says why.
@MainActor
struct EpubImportTests {
    /// The repo's tests/fixtures/corpus/<name> zipped (stored entries, mimetype first).
    static func corpusEpub(_ name: String) throws -> URL {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("tests/fixtures/corpus/\(name)")
        var files: [(String, Data)] = []
        let walker = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isDirectoryKey])!
        for case let url as URL in walker where (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == false {
            files.append((String(url.path.dropFirst(root.path.count + 1)), try Data(contentsOf: url)))
        }
        files.sort { $0.0 == "mimetype" ? true : $1.0 == "mimetype" ? false : $0.0 < $1.0 }
        var local = Data(), central = Data()
        func u16(_ d: inout Data, _ v: Int) { d.append(UInt8(v & 0xff)); d.append(UInt8((v >> 8) & 0xff)) }
        func u32(_ d: inout Data, _ v: Int) { for s in [0, 8, 16, 24] { d.append(UInt8((v >> s) & 0xff)) } }
        for (name, data) in files {
            let nameBytes = Data(name.utf8), offset = local.count
            u32(&local, 0x04034b50); u16(&local, 20); u16(&local, 0); u16(&local, 0); u16(&local, 0); u16(&local, 0)
            u32(&local, 0); u32(&local, data.count); u32(&local, data.count); u16(&local, nameBytes.count); u16(&local, 0)
            local.append(nameBytes); local.append(data)
            u32(&central, 0x02014b50); u16(&central, 20); u16(&central, 20); u16(&central, 0); u16(&central, 0); u16(&central, 0); u16(&central, 0)
            u32(&central, 0); u32(&central, data.count); u32(&central, data.count); u16(&central, nameBytes.count); u16(&central, 0); u16(&central, 0)
            u16(&central, 0); u16(&central, 0); u32(&central, 0); u32(&central, offset)
            central.append(nameBytes)
        }
        var end = Data()
        u32(&end, 0x06054b50); u16(&end, 0); u16(&end, 0); u16(&end, files.count); u16(&end, files.count); u32(&end, central.count); u32(&end, local.count); u16(&end, 0)
        let out = FileManager.default.temporaryDirectory.appendingPathComponent("\(name)-\(UUID().uuidString).epub")
        try (local + central + end).write(to: out)
        return out
    }

    @Test func aBookLandsOnTheShelf() async throws {
        let db = try AppDatabase.inMemory()
        let importer = Importer(database: db, sync: SyncEngine(db: db))
        let made = await importer.run([try Self.corpusEpub("epub-clean")], folder: nil)
        #expect(importer.problems.isEmpty, "\(importer.problems)")
        let id = try #require(made.first)
        let nb = try #require(try await db.writer.read { try Entity.filter(key: id).fetchOne($0) })
        #expect(nb.data["title"]?.string == "Signals Primer")
        #expect(nb.data["reading"]?["format"]?.string == "epub" && nb.data["reading"]?["shelf"]?.bool == true)
        let sections = try await db.writer.read { try AppDatabase.liveSections($0, notebookId: id) }
        #expect(sections.count == 2)
        #expect(sections.allSatisfy { $0.data["margin"]?["side"]?.string == "right" && $0.data["chapter"]?.string != nil })
    }

    @Test func aDamagedFileSaysWhy() async throws {
        let db = try AppDatabase.inMemory()
        let importer = Importer(database: db, sync: SyncEngine(db: db))
        let bad = FileManager.default.temporaryDirectory.appendingPathComponent("bad-\(UUID().uuidString).epub")
        try Data("PK\u{3}\u{4}not really".utf8).write(to: bad)
        let made = await importer.run([bad], folder: nil)
        #expect(made.isEmpty)
        #expect(importer.problems.first?.contains("Not a ZIP file") == true, "\(importer.problems)")
    }
}
