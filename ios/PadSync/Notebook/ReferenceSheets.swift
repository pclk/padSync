import Foundation
import GRDB

/// A Reference page's problems that are on an imported problem sheet (FT-035/036, plan 7.5): each is
/// worked on its sheet's page, so the page offers "Work on it on its sheet" in the problem's corner,
/// as the web does (src/lib/reference-practice.ts). The problems come from the page's canonical
/// artifact; the sheets are the problem pages of the course's other notebooks.
enum ReferenceSheets {
    /// The course folder a notebook is in (any depth), unless the notebook is a book (`courseOf`).
    static func courseId(_ db: Database, notebookId: String) throws -> String? {
        guard let nb = try Entity.fetchOne(db, key: notebookId), !nb.deleted,
              !LibraryNotebook(id: nb.id, data: nb.data).onShelf else { return nil }
        var at = nb.data["folderId"]?.string, seen = Set<String>()
        while let id = at, !id.isEmpty, !seen.contains(id) {
            seen.insert(id)
            guard let f = try Entity.fetchOne(db, key: id), !f.deleted, f.kind == .folder else { return nil }
            if f.data["course"]?.object != nil { return f.id }
            at = f.data["folderId"]?.string
        }
        return nil
    }

    /// The problem pages of the course's notebooks other than this one (`courseSheetProblems`).
    static func sheetProblems(_ db: Database, notebookId: String) throws -> [ReferencePractice.SheetProblem] {
        guard let course = try courseId(db, notebookId: notebookId) else { return [] }
        var parents: [String: String] = [:]
        for f in try Entity.filter(Column("kind") == "folder" && Column("deleted") == false).fetchAll(db) { parents[f.id] = f.data["folderId"]?.string ?? "" }
        var notebooks: [String] = []
        for nb in try Entity.filter(Column("kind") == "notebook" && Column("deleted") == false).fetchAll(db) where nb.id != notebookId {
            guard !LibraryNotebook(id: nb.id, data: nb.data).onShelf else { continue }
            var at = nb.data["folderId"]?.string, seen = Set<String>()
            while let id = at, !id.isEmpty, !seen.contains(id) {
                if id == course { notebooks.append(nb.id); break }
                seen.insert(id)
                at = parents[id]
            }
        }
        guard !notebooks.isEmpty else { return [] }
        let sections = try Entity.filter(Column("kind") == "section" && notebooks.contains(Column("notebookId"))).fetchAll(db)
        return ReferencePractice.sheetProblems(sections)
    }

    /// Each problem action of the artifact whose sheet page is found: where its link goes.
    static func origins(_ db: Database, notebookId: String, actions: [ArtifactGeometry.Action]) throws -> [(action: ArtifactGeometry.Action, origin: ReferencePractice.Origin)] {
        let problems = actions.filter { $0.kind == "problem" }
        guard !problems.isEmpty else { return [] }
        let sheets = try sheetProblems(db, notebookId: notebookId)
        guard !sheets.isEmpty else { return [] }
        let refs = problems.compactMap { a -> ReferencePractice.Problem? in
            guard let unit = a.data["unit"]?.string else { return nil }
            return ReferencePractice.Problem(unitId: unit, title: a.data["title"]?.string ?? "", text: a.data["text"]?.string ?? "")
        }
        let matched = ReferencePractice.matchOrigins(refs, sheets)
        return problems.compactMap { a in a.data["unit"]?.string.flatMap { matched[$0] }.map { (a, $0) } }
    }
}
