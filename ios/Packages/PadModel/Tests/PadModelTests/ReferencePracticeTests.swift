import Foundation
import Testing
@testable import PadModel

struct ReferencePracticeTests {
    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("reference").cases {
            let i = c.input
            switch i["op"]?.string {
            case "shingles":
                #expect(ReferencePractice.shingles(i["text"]!.string!).sorted() == (c.output.array ?? []).compactMap(\.string), "\(c.name)")
            case "overlap":
                let got = ReferencePractice.overlap(ReferencePractice.shingles(i["a"]!.string!), ReferencePractice.shingles(i["b"]!.string!))
                #expect(abs(got - c.output.double!) < 1e-12, "\(c.name)")
            case "sheets":
                let sections = (i["sections"]?.array ?? []).compactMap { Entity(wire: $0.any as! [String: Any]) }
                let got = ReferencePractice.sheetProblems(sections).map { JSONValue.object(["notebookId": .string($0.notebookId), "sectionId": .string($0.sectionId), "label": .string($0.label), "text": .string($0.text)]) }
                #expect(jsonDifference(.array(got), c.output) == nil, "\(c.name)")
            case "match":
                let problems = (i["problems"]?.array ?? []).map { ReferencePractice.Problem(unitId: $0["unitId"]!.string!, title: $0["title"]!.string!, text: $0["text"]!.string!) }
                let sheets = (i["sheets"]?.array ?? []).map { ReferencePractice.SheetProblem(notebookId: $0["notebookId"]!.string!, sectionId: $0["sectionId"]!.string!, label: $0["label"]!.string!, text: $0["text"]!.string!) }
                let got = ReferencePractice.matchOrigins(problems, sheets).mapValues { JSONValue.object(["notebookId": .string($0.notebookId), "sectionId": .string($0.sectionId), "unitId": .string($0.unitId)]) }
                #expect(jsonDifference(.object(got), c.output) == nil, "\(c.name)")
            default: Issue.record("unknown op")
            }
        }
    }
}
