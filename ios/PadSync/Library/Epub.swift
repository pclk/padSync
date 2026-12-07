import Foundation

/// EPUB import (plan 3.8, port of src/lib/epub.ts and src/lib/zip.ts). Work order W-3.8b.
enum EpubImport {
    @MainActor
    static func importBook(_ url: URL, into importer: Importer) async throws -> String {
        throw Importer.Failure.message("EPUB import isn't in this build yet: import it on the Mac for now.")
    }
}
