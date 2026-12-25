import Foundation
import PadModel

/// A classic novel the Books shelf offers, from the folder of ordinary EPUBs both apps carry
/// (public/books, made by scripts/build-classics.mjs; src/lib/classics.ts on the web). Adding one
/// imports it like a file of your own, without a connection.
struct ClassicBook: Codable, Identifiable, Sendable {
    let id: String
    let title: String
    let author: String
    let year: Int

    static let all: [ClassicBook] = {
        guard let list = Bundle.main.url(forResource: "classics", withExtension: "json", subdirectory: "books"),
              let data = try? Data(contentsOf: list) else { return [] }
        return (try? JSONDecoder().decode([ClassicBook].self, from: data)) ?? []
    }()

    /// Those not on the shelf already.
    static func toAdd(_ books: [LibraryNotebook]) -> [ClassicBook] {
        let have = Set(books.map { $0.title.trimmingCharacters(in: .whitespaces).lowercased() })
        return all.filter { !have.contains($0.title.lowercased()) }
    }

    var file: URL? { Bundle.main.url(forResource: id, withExtension: "epub", subdirectory: "books") }
    var cover: URL? { Bundle.main.url(forResource: id, withExtension: "jpg", subdirectory: "books") }
}
