import Foundation
import Testing
@testable import PadModel

struct PageRevealTests {
    private func parse(_ s: String) throws -> [JSONValue] { try JSONValue.parse(Data(s.utf8)).array ?? [] }

    @Test func eachChipShowsItsBlocksHiddenPart() throws {
        let blocks = try parse(#"""
        [{"type":"markdown","text":"x"},
         {"type":"steps","blankWhy":true,"steps":[{"text":"a","why":"because"},{"text":"b"},{"text":"c","why":"so"}]},
         {"type":"cloze","text":"The {{$1$}} and {{two}}"},
         {"type":"recall","items":[{"q":"q1","a":"a1"},{"q":"q2"},{"q":"q3","a":"a3"}]},
         {"type":"glossary","hideDefinitions":true,"terms":[{"term":"T","definition":"D","example":"E"}]},
         {"type":"steps","steps":[{"text":"a","why":"shown already"}]}]
        """#)
        #expect(PageReveal.content(blocks: blocks, block: 1, n: 0) == .init(title: "Reasons", markdown: "1. because\n3. so"))
        #expect(PageReveal.content(blocks: blocks, block: 2, n: 0) == .init(title: "Answers", markdown: "1. $1$\n2. two"))
        // Recall's chips belong to the answered items only: the second chip is the third item.
        #expect(PageReveal.content(blocks: blocks, block: 3, n: 1)?.markdown == "a3")
        #expect(PageReveal.content(blocks: blocks, block: 4, n: 0)?.markdown == "**T**: D _e.g._ E")
        #expect(PageReveal.content(blocks: blocks, block: 5, n: 0) == nil)
        #expect(PageReveal.content(blocks: blocks, block: 0, n: 0) == nil)
        #expect(PageReveal.content(blocks: blocks, block: 9, n: 0) == nil)
    }
}
