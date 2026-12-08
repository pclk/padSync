import Foundation
import PadModel

#if DEBUG
/// Debug builds only: failures the harness injects at the store's commit boundary (FT-004). The
/// app's test control server sets them (TestFaults there is this).
public enum StoreFaults {
    /// The next this many `AppDatabase.save` calls throw, as a full disk would.
    nonisolated(unsafe) public static var failSaves = 0
    /// Launched with `-testFailOpen`: opening the store on disk fails.
    public static var failOpen: Bool { ProcessInfo.processInfo.arguments.contains("-testFailOpen") }

    public struct Injected: Error, CustomStringConvertible {
        public init() {}
        public var description: String { "injected test fault (disk full)" }
    }
}
#endif
