#if DEBUG
import Foundation
import GRDB
import CryptoKit
import UIKit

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
        if ProcessInfo.processInfo.arguments.contains("-seedCoursePDF") {
            try? coursePDF(course, database: database)
        }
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

    /// A scanned PDF already on this device. The UI test opens it without a network.
    private static func coursePDF(_ id: String, database: AppDatabase) throws {
        let pdf = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792)).pdfData { context in
            context.beginPage()
            ("Equivalence relations" as NSString).draw(at: CGPoint(x: 72, y: 72), withAttributes: nil)
        }
        let hash = SHA256.hash(data: pdf).map { String(format: "%02x", $0) }.joined()
        try pdf.write(to: PDFFiles.localURL("source-" + hash), options: .atomic)
        let course = Entity(id: id, kind: .folder, notebookId: id, parentId: "",
                            data: .object(["name": "CS1231S", "course": .object(["code": "CS1231S"])]),
                            hlc: "", deleted: false, dirty: true)
        let source = Entity(id: "seed-slides", kind: .source, notebookId: id, parentId: "",
                            data: .object(["path": "Week 5/Slides.pdf", "size": .int(Int64(pdf.count)), "fingerprint": .string(hash),
                                           "state": "new", "origin": "folder"]), hlc: "", deleted: false, dirty: true)
        try database.save([course, source])
    }

    /// `-seedCards`: a deck of three cards to review (one with maths, one cloze) and two waiting
    /// for approval, in a "Deck" notebook, into a store without cards.
    static func cards(_ library: LibraryModel, database: AppDatabase) {
        let none = (try? database.writer.read { try Int.fetchOne($0, sql: "SELECT count(*) FROM entity WHERE kind = 'card'") ?? 0 }) == 0
        guard none, let deck = try? library.createNotebook(title: "Deck", folder: nil, paper: nil) else { return }
        let t = Int64(Date.now.timeIntervalSince1970 * 1000)
        let cards: [(String, [String: JSONValue])] = [
            ("seed-1", ["type": .string("basic"), "front": .string("What is an **equivalence relation**?"),
                        "back": .string("A relation that is reflexive, symmetric and transitive: $a \\sim a$, and $a \\sim b \\Rightarrow b \\sim a$."), "status": .string("approved")]),
            ("seed-2", ["type": .string("cloze"), "front": .string("The derivative of $x^2$ is {{c1::$2x$::a function of x}}."), "back": .string(""), "status": .string("approved")]),
            ("seed-3", ["type": .string("basic"), "front": .string("Euler’s identity?"), "back": .string("$$e^{i\\pi} + 1 = 0$$\n\n:::tip Remember\nIt links [five]{.red} constants, $\\red{e}$ among them.\n:::")]),
            ("seed-4", ["type": .string("basic"), "front": .string("What is a partition of a set?"), "back": .string("Non-empty disjoint subsets whose union is the set."),
                        "status": .string("pending"), "concept": .string("partitions"), "why": .string("Tests the definition.")]),
            ("seed-5", ["type": .string("basic"), "front": .string("Name the three properties of an equivalence relation."), "back": .string("Reflexive, symmetric, transitive."),
                        "status": .string("pending"), "concept": .string("relations")]),
        ]
        let rows = cards.enumerated().map { i, c in
            var data = c.1
            data["createdAt"] = .int(t + Int64(i))
            return Entity(id: c.0, kind: .card, notebookId: deck, parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)
        }
        _ = try? database.save(rows)
    }
}
#endif
