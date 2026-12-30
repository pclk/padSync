import Foundation
import Testing
@testable import padSync

/// The paper sheet's rules (Notebook/PaperSheet.swift), as paper.ts paperOf/withPaper and store.ts setPaper.
@MainActor
struct PaperSheetTests {
    @Test func readsAPagesPaperWithTheNearestSize() {
        let p = PaperChoice(section: .object(["template": .string("college"), "paperColor": .string("ivory"), "minHeight": .int(1940)]))
        #expect(p == PaperChoice(template: "college", color: "ivory", weight: "normal", size: "a4-portrait"))
        #expect(PaperChoice(section: .object(["template": .string("nonsense")])).template == "dots")
    }

    @Test func writesOnlyWhatDiffersFromWhiteAndNormal() {
        let data: JSONValue = .object(["template": .string("dots"), "paperColor": .string("blue"), "lineWeight": .string("bold"), "minHeight": .int(1032), "blocks": .array([])])
        let white = PaperChoice(template: "grid", color: "white", weight: "normal", size: "tall").apply(to: data, resize: false)
        #expect(white["paperColor"] == nil && white["lineWeight"] == nil && white["template"]?.string == "grid" && white["minHeight"]?.int == 1032 && white["blocks"] == .array([]))
        let resized = PaperChoice(template: "lines", color: "yellow", weight: "faint", size: "tall").apply(to: data, resize: true)
        #expect(resized["paperColor"]?.string == "yellow" && resized["lineWeight"]?.string == "faint" && resized["minHeight"]?.int == 3096)
    }

    private func page(_ id: String, _ data: [String: JSONValue]) -> Entity {
        Entity(id: id, kind: .section, notebookId: "n", parentId: "", data: .object(data), hlc: "", deleted: false, dirty: false)
    }

    @Test func offersSlideSizesOnlyWhereThereAreSlides() throws {
        let pdf: JSONValue = .object(["documentId": .string("d"), "page": .int(1), "height": .int(774)])
        let half: JSONValue = .object(["documentId": .string("d"), "page": .int(2), "height": .int(387), "width": .int(688)])
        let blank = page("b", ["template": .string("dots")]), full = page("f", ["pdf": pdf]), left = page("l", ["pdf": half])
        let book = page("k", ["pdf": pdf, "margin": .object(["width": .double(0.32)])])
        #expect(PaperSlides([blank, book], current: book) == nil)
        let mixed = try #require(PaperSlides([blank, full, left], current: left))
        #expect(mixed.page == true && mixed.notebook == nil && mixed.shown.id == "l")
        let elsewhere = try #require(PaperSlides([blank, full], current: blank))
        #expect(elsewhere.page == nil && elsewhere.notebook == false && elsewhere.shown.id == "f")
    }

    @Test func aNewNotebooksSlidesTakeTheLeftHalf() throws {
        let pages = [Importer.PageInfo(width: 960, height: 540, text: "One")]
        let half = try Importer.pdfSections(documentId: "d", name: "L.pdf", pages: pages, margin: nil, slides: SlidesChoice(half: true, paper: "grid"))[0]
        #expect(half["template"]?.string == "grid" && half["minHeight"]?.int == 774 && half["pdf"]?["width"]?.int == 688 && half["pdf"]?["height"]?.int == 387)
        let full = try Importer.pdfSections(documentId: "d", name: "L.pdf", pages: pages, margin: nil, slides: SlidesChoice(half: false, paper: "grid"))[0]
        #expect(full["template"]?.string == "plain" && full["pdf"]?["width"] == nil && full["pdf"]?["height"]?.double == 774)
    }
}
