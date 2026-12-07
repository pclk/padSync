import Foundation
import Testing
@testable import PadModel

struct CitationsTests {
    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("citations").cases {
            let input = c.input
            switch input["op"]?.string {
            case "parse":
                if let d = jsonDifference(Citations.parseAnchor(input["anchor"]) ?? .null, c.output) { Issue.record("\(c.name): \(d)") }
            case "split":
                let got = Citations.split(input["output"]!.string!)
                #expect(got.text == c.output["text"]?.string, "\(c.name)")
                if let d = jsonDifference(.object(got.anchors), c.output["anchors"]!) { Issue.record("\(c.name): \(d)") }
            case "resolve":
                let env = input["env"]!
                let sources = env["sources"]?.object ?? [:]
                let cached = Set((env["cached"]?.array ?? []).compactMap(\.string))
                let sections = Set((env["sections"]?.array ?? []).compactMap(\.string))
                let got = Citations.resolve(input["anchor"]!, .init(sourceState: { sources[$0]?.string }, pdfCached: { cached.contains($0) },
                                                                  bridge: env["bridge"]?.bool == true, sectionExists: { sections.contains("\($0)/\($1)") }))
                if let d = jsonDifference(got.json, c.output) { Issue.record("\(c.name): \(d)") }
            case "clock":
                #expect(Citations.clock(input["t"]!.jsNumber!) == c.output.string, "\(c.name)")
            default: Issue.record("unknown \(c.name)")
            }
        }
    }
}
