import Testing
@testable import padSync

struct LibraryWeekTests {
    private func folder(_ id: String, course: Bool = true) -> Entity {
        var data: JSONValue = .object(["name": .string(id)])
        if course { data["course"] = .object(["code": .string(id)]) }
        return Entity(id: id, kind: .folder, notebookId: "", parentId: "", data: data, hlc: "", deleted: false, dirty: false)
    }

    private func notebook(_ id: String, _ title: String, doc: String? = nil, folder: String = "la") -> Entity {
        var data: JSONValue = .object(["title": .string(title), "folderId": .string(folder)])
        if let doc { data["doc"] = .string(doc) }
        return Entity(id: id, kind: .notebook, notebookId: id, parentId: "", data: data, hlc: "", deleted: false, dirty: false)
    }

    @Test func courseGroupsPublishedPagesAndPersonalNotesLikeTheMac() throws {
        let db = try AppDatabase.inMemory()
        try db.save([
            folder("la"),
            notebook("overview", "LinAlg · Week 2 Overview", doc: "la/w02/overview"),
            notebook("lesson", "LinAlg · Week 2 Lesson · Linear systems", doc: "la/w2/reference"),
            notebook("legacy", "LinAlg · Week 10 Reference · Eigenvalues", doc: "la/w10/reference"),
            notebook("renamed", "My notes for Week 8", doc: "la/w01/reference"),
            notebook("first", "Week 2 scratch work"), notebook("second", "wk_02 practice"),
            notebook("range", "Week 2–4 revision"), notebook("loose", "Tutorial 5"),
            notebook("extra", "Week 6 reading", doc: "la/w00/reference"),
        ])
        let snapshot = try db.writer.read { try LibraryModel.read($0) }
        let weeks = try #require(snapshot.weeksByFolder["la"])
        #expect(weeks.map(\.label) == ["Week 10", "Week 2", "Week 1", "Other notebooks"])
        #expect(weeks.map(\.topic) == ["Eigenvalues", "Linear systems", "", ""])
        let listed = try #require(snapshot.notebooksByFolder["la"])
        let ids = listed.map(\.id)
        let notes = ids.filter { ["first", "second"].contains($0) }
        let others = ids.filter { ["range", "loose", "extra"].contains($0) }
        #expect(weeks.map { $0.notebooks.map(\.id) } == [["legacy"], ["overview", "lesson"] + notes, ["renamed"], others])
        let labels = weeks.flatMap(\.notebooks).map { snapshot.weekPages[$0.id]?.titleInWeek($0.title) ?? $0.title }
        #expect(Array(labels.prefix(3)) == ["Lesson", "Overview", "Lesson"])
        #expect(labels.contains("My notes for Week 8") && labels.contains("Week 6 reading"))
        #expect(Library.select(listed, query: "linear systems", sort: .title).map(\.id) == ["lesson"])
    }

    @Test func ordinaryFoldersAndCoursesWithoutWeekNumbersStayFlat() throws {
        let db = try AppDatabase.inMemory()
        try db.save([
            folder("la"), folder("plain", course: false),
            notebook("mixed", "W1 and Week 2"), notebook("lecture", "Lecture 09"), notebook("year", "W2026"),
            notebook("plain-notes", "Week 5", folder: "plain"),
        ])
        let snapshot = try db.writer.read { try LibraryModel.read($0) }
        #expect(snapshot.weeksByFolder["plain"] == nil)
        #expect(snapshot.weeksByFolder["la"]?.isEmpty == true)
        #expect(snapshot.notebooksByFolder["la"]?.count == 3)
    }
}
