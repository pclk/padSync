import Foundation
import Testing
@testable import padSync

struct ReadingPositionTests {
    private let book: JSONValue = .object(["title": .string("Moby-Dick"), "companion": .bool(true), "reached": .int(4)])

    @Test func movesOnOnlyPastThePlaceReached() {
        #expect(ReadingPosition.advanced(book, to: 5)?["reached"] == .int(5))
        #expect(ReadingPosition.advanced(book, to: 4) == nil)
        #expect(ReadingPosition.advanced(book, to: 2) == nil)
    }

    @Test func keepsTheRestOfReading() {
        let next = ReadingPosition.advanced(book, to: 9)
        #expect(next?["title"] == .string("Moby-Dick"))
        #expect(next?["companion"] == .bool(true))
    }

    @Test func aBookWithNothingReachedStartsAtItsFirstPage() {
        #expect(ReadingPosition.advanced(.object(["title": .string("B")]), to: 0)?["reached"] == .int(0))
    }

    @Test func aNotebookThatIsNotABookIsLeftAlone() {
        #expect(ReadingPosition.advanced(nil, to: 3) == nil)
        #expect(ReadingPosition.advanced(.null, to: 3) == nil)
    }

    @Test func dwellsAsLongAsTheWeb() {
        #expect(ReadingPosition.dwell == 8) // READ_DWELL_MS = 8000 in src/lib/reading.ts
    }
}
