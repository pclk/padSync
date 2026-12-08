import Foundation
import PadModel
@testable import PadData

/// A server that can't be reached: every request fails as offline.
struct NoServer: SyncTransport {
    struct Unreachable: Error {}
    func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { throw Unreachable() }
}
