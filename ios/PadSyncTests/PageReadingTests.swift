import CoreGraphics
import Foundation
import PadData
import PadModel
import Testing
@testable import padSync

/// VoiceOver's reading of a pipeline page from its semantic tree (plan 4.7, PageReading).
struct PageReadingTests {
    private let semantic = try! JSONValue.parse(Data(#"""
    {"version":1,"concept":"C1","title":"C1 Convergence","text":"","nodes":[
      {"k":"heading","level":2,"text":"Convergence (C1)"},
      {"k":"claim","role":"say","text":"A series converges when $S_n$ settles.","sources":["s1"],"units":["p1"],"refs":["notes.pdf, p. 3"]},
      {"k":"quote","unit":"p1","source":"s1","cite":"notes.pdf, p. 3","text":"Quote one.","title":"Definition"},
      {"k":"problem","unit":"q1","source":"s2","cite":"tut.pdf, p. 1","title":"Q1 · 4 marks","text":"Show it.","children":[
        {"k":"solution","cite":"answers.pdf, p. 2","text":"Ratio test.","open":false,"source":"ans"}]},
      {"k":"disclosure","role":"more","summary":"More from your sources (1)","open":false,"children":[
        {"k":"quote","unit":"p9","source":"s9","cite":"book.pdf","text":"Hidden."}]}
    ]}
    """#.utf8))

    private let geometry = ArtifactGeometry(producer: "mac", width: 1376, contentHeight: 900, snapshotHeight: 900, actions: [
        .init(kind: "source", x: 10, y: 60, w: 600, h: 30, data: .object(["source": .string("s1"), "text": .string("A series converges when Sn settles. notes.pdf, p. 3")])),
        .init(kind: "source", x: 10, y: 100, w: 600, h: 80, data: .object(["source": .string("s1"), "unit": .string("p1"), "text": .string("Definition Quote one.")])),
        .init(kind: "source", x: 10, y: 200, w: 600, h: 120, data: .object(["source": .string("s2"), "unit": .string("q1"), "text": .string("Q1 Show it.")])),
        .init(kind: "fold", x: 20, y: 300, w: 100, h: 20, data: .object(["text": .string("Solution")])),
        .init(kind: "fold", x: 10, y: 340, w: 300, h: 20, data: .object(["text": .string("More from your sources (1)")])),
    ], text: [.init(x: 10, y: 20, w: 300, h: 30, t: "Convergence C1")])

    @Test func readsEachPieceSayingWhoseWordsTheyAreWhereItIs() {
        let pieces = PageReading.pieces(semantic: semantic, geometry: geometry)
        #expect(pieces.map(\.label) == [
            "Convergence (C1)",
            "Written by AI from notes.pdf, p. 3: A series converges when S n settles.",
            "Definition. Quote from notes.pdf, p. 3: Quote one.",
            "Problem, Q1 · 4 marks: Show it. From tut.pdf, p. 1",
            "Solution, folded. From answers.pdf, p. 2",
            "More from your sources (1), folded",
        ].map { $0 })
        #expect(pieces[0].header)
        #expect(pieces[0].rect == CGRect(x: 10, y: 20, width: 300, height: 30))
        #expect(pieces[1].rect == CGRect(x: 10, y: 60, width: 600, height: 30))
        #expect(pieces[2].rect == CGRect(x: 10, y: 100, width: 600, height: 80))
        #expect(pieces[3].rect == CGRect(x: 10, y: 200, width: 600, height: 120))
        // Folds open when activated; what's inside one isn't read until it's open.
        #expect(pieces[4].action?.kind == "fold")
        #expect(pieces[5].action?.data["text"]?.string == "More from your sources (1)")
        #expect(!pieces.contains { $0.label.contains("Hidden") })
    }
}
