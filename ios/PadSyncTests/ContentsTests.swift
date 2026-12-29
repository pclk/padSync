import CoreGraphics
import Foundation
import Testing
@testable import padSync

struct ContentsTests {
    private func section(_ id: String, _ data: [String: JSONValue]) -> Entity {
        Entity(id: id, kind: .section, notebookId: "n", parentId: "", data: .object(data), hlc: "", deleted: false, dirty: false)
    }

    private func pdfSection(_ id: String, page: Int, doc: String = "d") -> Entity {
        section(id, ["title": .string("Pack.pdf — page \(page)"),
                     "pdf": .object(["documentId": .string(doc), "page": .int(Int64(page)), "name": .string("Pack.pdf")])])
    }

    @Test func plainSectionsUseTheirTitlesOrPageNumbers() {
        let s = [section("a", ["title": .string("Overview")]), section("b", [:]), pdfSection("c", page: 1)]
        let e = NotebookContents.entries(sections: s, pdfs: [:])
        #expect(e.map(\.title) == ["Overview", "Page 2", "Page 3"])
        #expect(e.allSatisfy { $0.depth == 0 && !$0.isQuestion })
    }

    @Test func anImportedPageIsNamedByItsPlace() {
        let pdf = JSONValue.object(["documentId": .string("d"), "page": .int(1), "name": .string("seed.pdf")])
        let s = [section("a", ["title": .string("1984")]), section("b", ["title": .string("1"), "pdf": pdf]),
                 section("c", ["title": .string("Seven bridges"), "pdf": pdf])]
        #expect(NotebookContents.entries(sections: s, pdfs: [:]).map(\.title) == ["1984", "Page 2", "Seven bridges"])
    }

    @Test func aBookGroupsItsPartsByChapter() {
        let s = [
            section("t", ["title": .string("Title page")]),
            section("a", ["chapter": .string("1. Loomings")]),
            section("b", ["chapter": .string("1. Loomings"), "part": .int(1)]),
            section("c", ["chapter": .string("2. The Carpet-Bag")]),
        ]
        let e = NotebookContents.entries(sections: s, pdfs: [:])
        #expect(e.map(\.title) == ["Title page", "1. Loomings", "2. The Carpet-Bag"])
        #expect(e.map(\.sectionId) == ["t", "a", "c"])
        #expect(e.map(\.pages) == [1, 2, 1])
    }

    @Test func bookmarksLandOnTheirPagesAndMarkQuestions() {
        // Sections in notebook order; page 3 was moved above page 2.
        let s = [pdfSection("p1", page: 1), pdfSection("p3", page: 3), pdfSection("p2", page: 2), section("blank", [:])]
        let marks = PDFContents(bookmarks: [
            .init(label: "Lesson 15", page: 2, depth: 0),
            .init(label: "Q · Quiz 14 Q1", page: 2, depth: 1),
            .init(label: "Contents", page: 1, depth: 0),
            .init(label: "Q · Quiz 14 Q2", page: 3, depth: 1),
            .init(label: "Missing", page: 9, depth: 0),
        ])
        let e = NotebookContents.entries(sections: s, pdfs: ["d": marks])
        #expect(e.map(\.title) == ["Contents", "Quiz 14 Q2", "Lesson 15", "Quiz 14 Q1"])
        #expect(e.map(\.sectionId) == ["p1", "p3", "p2", "p2"])
        #expect(e.map(\.isQuestion) == [false, true, false, true])
    }

    @Test func aPageMapHeadsEachDocumentAndListsItsQuestions() {
        let s = (1...5).map { pdfSection("p\($0)", page: $0) }
        let pack = [
            PackPage(role: "material", title: "", doc: "", chapter: ""),
            PackPage(role: "material", title: "Slide 1", doc: "Slides L03", chapter: "Ch3"),
            PackPage(role: "question", title: "Q1 limits", doc: "Slides L03", chapter: "Ch3"),
            PackPage(role: "question", title: "", doc: "Problem Set 01", chapter: "Ch3"),
            PackPage(role: "answer", title: "A1", doc: "Problem Set 01", chapter: "Ch3"),
        ]
        let e = NotebookContents.entries(sections: s, pdfs: ["d": PDFContents(bookmarks: [.init(label: "ignored", page: 1, depth: 0)], pack: pack)])
        #expect(e.map(\.title) == ["Cover", "Slides L03", "Q1 limits", "Problem Set 01", "Question, page 4"])
        #expect(e.map(\.depth) == [0, 0, 1, 0, 1])
        let q = NotebookContents.questionsOnly(e)
        #expect(q.map(\.title) == ["Slides L03", "Q1 limits", "Problem Set 01", "Question, page 4"])
    }

    @Test func theCurrentEntryIsTheLastStartingAtOrBeforeTheScreen() {
        let s = (1...4).map { section("s\($0)", ["title": .string("S\($0)")]) }
        let e = [NotebookContents.Entry(sectionId: "s1", title: "A", depth: 0, isQuestion: false),
                 NotebookContents.Entry(sectionId: "s3", title: "B", depth: 0, isQuestion: false)]
        #expect(NotebookContents.current(e, sections: s, sectionId: "s2") == e[0].id)
        #expect(NotebookContents.current(e, sections: s, sectionId: "s4") == e[1].id)
        #expect(NotebookContents.current(e, sections: s, sectionId: "gone") == nil)
    }

    @Test func parsesAPageMapLikeTheWeb() {
        let json = #"{"format":"padsync.pack","version":1,"file":"P.pdf","files":[],"pages":[{"role":"question","title":"Q","doc":"D","chapter":"C"},{"role":"bogus"},7]}"#
        let pages = PackPage.parse(Data(json.utf8))
        #expect(pages?.count == 3)
        #expect(pages?[0] == PackPage(role: "question", title: "Q", doc: "D", chapter: "C"))
        #expect(pages?[1].role == "material")
        #expect(pages?[2].role == "material")
        #expect(PackPage.parse(Data(#"{"format":"other","version":1,"file":"x","pages":[]}"#.utf8)) == nil)
    }

    /// A PDF with the page map as an embedded file, the way the pack builder attaches it.
    @Test func readsThePageMapEmbeddedInAPDF() throws {
        let map = #"{"format":"padsync.pack","version":1,"file":"P.pdf","pages":[{"role":"question","title":"Q1","doc":"D","chapter":"C"}]}"#
        var objects = [
            "<< /Type /Catalog /Pages 2 0 R /Names << /EmbeddedFiles << /Names [(padsync-pack.json) 4 0 R] >> >> >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>",
            "<< /Type /Filespec /F (padsync-pack.json) /UF (padsync-pack.json) /EF << /F 5 0 R >> >>",
        ]
        objects.append("<< /Type /EmbeddedFile /Length \(map.utf8.count) >>\nstream\n\(map)\nendstream")
        var pdf = "%PDF-1.7\n"
        var offsets: [Int] = []
        for (i, o) in objects.enumerated() {
            offsets.append(pdf.utf8.count)
            pdf += "\(i + 1) 0 obj\n\(o)\nendobj\n"
        }
        let xref = pdf.utf8.count
        pdf += "xref\n0 \(objects.count + 1)\n0000000000 65535 f \n"
        for o in offsets { pdf += String(format: "%010d 00000 n \n", o) }
        pdf += "trailer\n<< /Size \(objects.count + 1) /Root 1 0 R >>\nstartxref\n\(xref)\n%%EOF\n"
        let doc = try #require(CGPDFDocument(CGDataProvider(data: Data(pdf.utf8) as CFData)!))
        #expect(PackPage.embedded(in: doc) == [PackPage(role: "question", title: "Q1", doc: "D", chapter: "C")])
    }
}

/// A page map's material references (Material sheet, plan 7.2a), as parsePack keeps them.
struct PackMaterialTests {
    @Test func keepsGoodReferencesAndDropsBadOnes() throws {
        let json = #"{"format":"padsync.pack","version":1,"file":"week5.pdf","pages":[{"role":"question","title":"Q1","material":[{"kind":"answer","label":"Answer","file":"week5.pdf","page":4},{"kind":"taught","label":"Slide 12","file":"lec5.pdf","page":12},{"kind":"bogus","label":"x","file":"a","page":1},{"kind":"reading","label":"no page","file":"a"},{"kind":"worked","label":"half","file":"a","page":1.5},{"kind":"sheet","label":"zero","file":"a","page":0}]},{"role":"answer"}]}"#
        let pages = try #require(PackPage.parse(Data(json.utf8)))
        #expect(pages[0].material == [PackRef(kind: "answer", label: "Answer", file: "week5.pdf", page: 4), PackRef(kind: "taught", label: "Slide 12", file: "lec5.pdf", page: 12)])
        #expect(pages[1].material.isEmpty && pages[1].role == "answer")
        #expect(PackPage.file(Data(json.utf8)) == "week5.pdf")
    }
}

/// "Questions only" on the canvas (plan 7.2b), as questionColumn in src/lib/pack.ts folds.
@MainActor
struct QuestionsOnlyTests {
    private func s(_ id: String) -> Entity { Entity(id: id, kind: .section, notebookId: "n", parentId: "", data: .object([:]), hlc: "", deleted: false, dirty: false) }
    private func p(_ role: String, _ doc: String = "", _ chapter: String = "") -> PackPage { PackPage(role: role, title: "", doc: doc, chapter: chapter) }

    @Test func foldsRunsOfNonQuestionPagesAndKeepsTheRest() {
        let sections = ["cover", "q1", "a1", "a2", "s1", "q2", "blank", "m1", "m2", "m3", "m4"].map(s)
        let map: [String: PackPage] = ["cover": p("material"), "q1": p("question"), "a1": p("answer", "Answers"), "a2": p("answer", "Answers"),
                                       "s1": p("sheet", "Sheet"), "q2": p("question"), "m1": p("material", "L01"), "m2": p("material", "L02"),
                                       "m3": p("material", "", "Ch 3"), "m4": p("material", "L04")]
        let runs = NotebookViewController.runs(sections: sections, packMap: map, expanded: ["a1"])
        #expect(runs == [
            .init(key: "cover", ids: ["cover"], label: "Cover", open: false),
            .init(key: "a1", ids: ["a1", "a2", "s1"], label: "Answers, Sheet", open: true),
            .init(key: "m1", ids: ["m1", "m2", "m3", "m4"], label: "L01, L02, Ch 3 and 1 more", open: false),
        ])
        // "blank" isn't in the map: it always shows and ends no run of its own.
        #expect(!runs.flatMap(\.ids).contains("blank"))
    }
}
