import Foundation
import Testing
@testable import PadModel

struct ChatTurnsTests {
    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("chat").cases {
            let input = c.input
            switch input["op"]?.string {
            case "merge":
                var acc: [JSONValue] = []
                for (i, step) in (input["steps"]?.array ?? []).enumerated() {
                    acc = ChatTurns.merge(acc, step.array ?? [])
                    let want = c.output.array![i]
                    if let d = jsonDifference(.array(acc), want["turns"]!) { Issue.record("\(c.name) step \(i): \(d)") }
                    #expect(ChatTurns.pollCursor(acc) == want["cursor"]?.string, "\(c.name) step \(i) cursor")
                }
            case "hint":
                let got = ChatTurns.splitHintLadder(input["output"]!.string!, streaming: input["streaming"]?.bool == true)
                #expect(got.text == c.output["text"]?.string, "\(c.name) text")
                let ladder: JSONValue = got.ladder.map { l in .object(["groundedIn": .string(l.groundedIn), "steps": .array(l.steps.map {
                    .object(["level": .int(Int64($0.level)), "prompt": .string($0.prompt), "kind": .string($0.kind)]) })]) } ?? .null
                if let d = jsonDifference(ladder, c.output["ladder"] ?? .null) { Issue.record("\(c.name): \(d)") }
            default: Issue.record("unknown \(c.name)")
            }
        }
    }
}
