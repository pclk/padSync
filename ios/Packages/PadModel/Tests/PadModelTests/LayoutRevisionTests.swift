import Foundation
import Testing
@testable import PadModel

struct LayoutRevisionTests {
    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("layout").cases {
            let data = c.input["data"]!, index = Int(c.input["index"]!.int!)
            #expect(LayoutRevision.canonicalJSON(LayoutRevision.inputs(data, index: index)) == c.output["canonical"]?.string, "\(c.name) canonical")
            #expect(LayoutRevision.revision(data, index: index) == c.output["revision"]?.string, "\(c.name) revision")
            #expect(LayoutRevision.hasPrintedContent(data) == c.output["printed"]?.bool, "\(c.name) printed")
        }
    }

    @Test func rowFieldsOutsideTheContentKeepTheRevision() {
        let a: JSONValue = .object(["title": .string("Q1"), "blocks": .array([.object(["type": .string("markdown"), "text": .string("x")])]), "order": .int(1)])
        var b = a
        if case .object(var o) = b { o["order"] = .int(7); o["reached"] = .int(3); o["minHeight"] = .int(2000); b = .object(o) }
        #expect(LayoutRevision.revision(a, index: 0) == LayoutRevision.revision(b, index: 4))
    }
}
