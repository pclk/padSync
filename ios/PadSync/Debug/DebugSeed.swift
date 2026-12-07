#if DEBUG
import Foundation
import GRDB

/// Sample library content for the simulator (`-seedLibrary`), only into an empty store.
@MainActor
enum DebugSeed {
    static func library(_ library: LibraryModel, database: AppDatabase) {
        // Only a store with no notebooks or folders at all, read from the database (the library's
        // own snapshot may not have loaded yet).
        let empty = (try? database.writer.read { try Int.fetchOne($0, sql: "SELECT count(*) FROM entity WHERE kind IN ('notebook', 'folder')") ?? 0 }) == 0
        guard empty,
              let course = try? library.createFolder(name: "CS1231S", parent: nil),
              let week = try? library.createFolder(name: "Week 5", parent: course) else { return }
        _ = try? library.createFolder(name: "Personal", parent: nil)
        let papers: [(String, String?, JSONValue?)] = [
            ("Equivalence relations", week, .object(["template": .string("college"), "color": .string("ivory")])),
            ("Tutorial 5", week, .object(["template": .string("grid")])),
            ("Lecture 9 notes", course, nil),
            ("Reading list", nil, .object(["template": .string("checklist")])),
            ("Sketches", nil, .object(["template": .string("plain"), "color": .string("ivory")])),
            ("Problem set 3", nil, .object(["template": .string("graph"), "color": .string("green")])),
        ]
        for (title, folder, paper) in papers { _ = try? library.createNotebook(title: title, folder: folder, paper: paper) }
    }
}
#endif
