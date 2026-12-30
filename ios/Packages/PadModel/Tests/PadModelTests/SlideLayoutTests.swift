import Foundation
import Testing
@testable import PadModel

struct SlideLayoutTests {
    private func rows(_ v: JSONValue?) -> [Entity] {
        (v?.array ?? []).map { Entity(id: $0["id"]!.string!, kind: .init(rawValue: $0["kind"]!.string!)!, notebookId: "n", parentId: "s", data: $0["data"]!, hlc: "1", deleted: false, dirty: false) }
    }

    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("slides").cases {
            if c.name == "frames" {
                let frames = c.input["sizes"]!.array!.flatMap { s in [true, false].map { SlideLayout.frame(s.array![0].double!, s.array![1].double!, half: $0) } }
                let json = JSONValue.array(frames.map { .object(["width": .number($0.width), "height": .number($0.height), "minHeight": .number($0.minHeight)]) })
                #expect(jsonDifference(json, c.output) == nil, "\(c.name)")
                continue
            }
            let written = rows(c.input["rows"])
            guard let change = SlideLayout.change(c.input["data"]!, rows: written, half: c.input["half"]!.bool!) else {
                #expect(c.output == .null, "\(c.name)")
                continue
            }
            let moved = written.map { r in change.moves[r.id].map { SlideLayout.moved(r, by: $0) } ?? r }
            let out = JSONValue.object(["data": change.data, "rows": .array(moved.map { .object(["id": .string($0.id), "kind": .string($0.kind.rawValue), "data": $0.data]) })])
            #expect(jsonDifference(out, c.output) == nil, "\(c.name): \(jsonDifference(out, c.output) ?? "")")
            // Undo puts each thing back exactly, wherever it went.
            for (was, now) in zip(written, moved) {
                guard let m = change.moves[was.id] else { continue }
                #expect(jsonDifference(SlideLayout.moved(now, by: m.inverse).data, was.data) == nil, "\(c.name) \(was.id) undone")
            }
        }
    }
}
