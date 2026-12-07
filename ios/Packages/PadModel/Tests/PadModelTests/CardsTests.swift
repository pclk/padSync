import Foundation
import Testing
@testable import PadModel

struct CardsTests {
    private let zone = TimeZone(identifier: "Asia/Singapore")!

    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("cards").cases {
            let input = c.input
            switch input["op"]?.string {
            case "cloze":
                let text = input["text"]!.string!
                #expect(Cards.clozeNumbers(text).map { JSONValue.int(Int64($0)) } == c.output["numbers"]?.array, "\(c.name)")
                let card = ReviewCard(id: "x", notebookId: "", sectionId: "", data: .object(["type": .string("cloze"), "front": .string(text)]))
                #expect(Cards.prompts(card).map { JSONValue.int(Int64($0)) } == c.output["prompts"]?.array, "\(c.name)")
                for (key, n) in [("all", nil), ("one", 1), ("two", 2)] as [(String, Int?)] {
                    let got = Cards.clozeText(text, n: n)
                    let want = c.output[key]!
                    #expect(got.src == want["src"]?.string, "\(c.name) \(key) src")
                    #expect(got.blanks.map { "\($0.answer)|\($0.hint)" } == (want["blanks"]?.array ?? []).map { "\($0["answer"]!.string!)|\($0["hint"]!.string!)" }, "\(c.name) \(key) blanks")
                }
            case "queue":
                let cards = (input["cards"]?.array ?? []).map { ReviewCard(id: $0["id"]!.string!, notebookId: $0["notebookId"]!.string!, sectionId: "", data: $0["data"]!) }
                let states = (input["states"]?.object ?? [:]).compactMapValues(CardSchedule.init(json:))
                let introduced = input["introduced"]?.int.map(Int.init)
                let got = Cards.queue(cards, states: states, now: input["now"]!.int!, newPerDay: Int(input["newPerDay"]!.int!), introducedToday: introduced, zone: zone)
                #expect(got.queue.map(\.stateId) == (c.output["queue"]?.array ?? []).compactMap(\.string), "\(c.name)")
                let counts = c.output["counts"]!
                #expect([got.counts.due, got.counts.fresh, got.counts.unseen, got.counts.later, got.counts.newToday].map { Int64($0) }
                        == ["due", "fresh", "unseen", "later", "newToday"].map { counts[$0]?.int ?? -1 }, "\(c.name) counts")
            case "interval":
                #expect(Cards.formatInterval(Int64(input["ms"]!.jsNumber!)) == c.output.string, "\(c.name)")
            case "checks":
                let card = input["card"]!
                let got = Cards.checks(type: card["type"]?.string ?? "basic", front: card["front"]?.string ?? "", back: card["back"]?.string ?? "",
                                       sourceQuote: card["source"]?["quote"]?.string, why: card["why"]?.string)
                #expect(got == (c.output.array ?? []).compactMap(\.string), "\(c.name)")
            default:
                Issue.record("unknown op \(c.name)")
            }
        }
    }
}
