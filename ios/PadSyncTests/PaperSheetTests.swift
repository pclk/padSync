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
}
