import Foundation
import Testing
import PadModel
@testable import PadData

/// PS-051: a store that couldn't open refuses every write, so nothing looks saved while it lives
/// only in memory.
struct UnavailableStoreTests {
    @Test func refusesWrites() throws {
        let db = try AppDatabase.unavailable()
        let nb = Entity(id: "nb", kind: .notebook, notebookId: "nb", parentId: "", data: .object(["title": .string("x")]), hlc: "", deleted: false, dirty: true)
        // A read first: GRDB's queue resets query_only after reads, which once let writes through.
        _ = try db.cursor()
        #expect(throws: (any Error).self) { try db.save([nb]) }
        _ = try db.cursor()
        #expect(throws: (any Error).self) { try db.save([nb]) }
    }
}
