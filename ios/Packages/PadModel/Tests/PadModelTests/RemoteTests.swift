import Foundation
import Testing
@testable import PadModel

struct RemoteTests {
    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("remote").cases {
            let input = c.input
            switch input["op"]?.string {
            case "offer":
                let frame = try #require(input["frame"]?.any as? [String: Any])
                guard let o = Remote.readOffer(frame) else {
                    #expect(c.output == .null, "\(c.name): expected an offer")
                    continue
                }
                let want = c.output
                #expect(o.token == want["token"]?.string && o.stage == want["stage"]?.string && o.title == want["title"]?.string, "\(c.name)")
                #expect(o.snippet == want["snippet"]?.string, "\(c.name) snippet")
                #expect(o.badge?.text == want["badge"]?["text"]?.string && o.badge?.tone.rawValue == want["badge"]?["tone"]?.string, "\(c.name) badge")
                let labels = Dictionary(uniqueKeysWithValues: o.labels.map { ($0.key.rawValue, JSONValue.string($0.value)) })
                #expect(JSONValue.object(labels) == want["labels"], "\(c.name) labels")
                let hints = o.hints.map { JSONValue.object(Dictionary(uniqueKeysWithValues: $0.map { ($0.key.rawValue, JSONValue.string($0.value)) })) }
                #expect(hints == want["hints"], "\(c.name) hints")
                let tones = Dictionary(uniqueKeysWithValues: o.tones.map { ($0.key.rawValue, JSONValue.string($0.value.rawValue)) })
                #expect(JSONValue.object(tones) == want["tones"], "\(c.name) tones")
                for a in RemoteAction.allCases { #expect(Remote.tone(o, a).rawValue == want["tone"]?[a.rawValue]?.string, "\(c.name) tone \(a)") }
            case "dir":
                #expect(Int64(Remote.direction(RemoteAction(rawValue: input["action"]!.string!)!)) == c.output.int, "\(c.name)")
            case "snippet":
                let n = input["n"]?.int.map(Int.init)
                #expect(Remote.promptSnippet(type: input["type"]!.string!, front: input["front"]!.string!, n: n) == c.output.string, "\(c.name)")
            default:
                Issue.record("unknown op \(c.name)")
            }
        }
    }
}
