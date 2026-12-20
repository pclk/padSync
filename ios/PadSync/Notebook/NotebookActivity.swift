import Foundation
import GRDB

/// Serializes focus events, presence and saved positions for one open notebook.
/// Closing the editor can commit the last position synchronously.
@MainActor
final class NotebookActivity {
    private let context: EditorContext

    init(context: EditorContext) { self.context = context }

    /// The editor's writes made while scrolling (presence, the saved place), in order, off the
    /// main thread: a SQLite write there cost a frame now and then (plan 13.2). Each kind is one
    /// row, so a queued write a newer one of its kind has overtaken (closing writes at once) is
    /// skipped rather than landing after it.
    private var backgroundWrites: Task<Void, Never>?
    private let writeOrder = WriteOrder()

    private func write(_ kind: String, now: Bool, _ work: @escaping @Sendable (_ current: @Sendable () -> Bool) -> Void) {
        let n = writeOrder.next(kind)
        let order = writeOrder
        let current: @Sendable () -> Bool = { order.isLatest(kind, n) }
        if now {
            work(current)
            return
        }
        let previous = backgroundWrites
        backgroundWrites = Task.detached(priority: .utility) {
            await previous?.value
            if current() { work(current) }
        }
    }

    /// An event for the log, queued with the other background writes (in order, never skipped):
    /// written on the main thread, each page change while scrolling cost a frame (plan 13.2).
    func logLater(_ e: PadEvent) {
        let db = context.database
        let previous = backgroundWrites
        backgroundWrites = Task.detached(priority: .utility) {
            await previous?.value
            try? db.log(e)
        }
    }

    func publishPresence(_ data: [String: JSONValue], now: Bool) {
        let db = context.database, sync = context.sync
        let presence = Entity(id: "presence-\(db.device)", kind: .presence, notebookId: context.notebookId, parentId: "",
                              data: .object(data),
                              hlc: "", deleted: false, dirty: true)
        write("presence", now: now) { _ in
            _ = try? db.save([presence])
            // Almost at once, so a following Mac keeps up (PRESENCE_SYNC_MS in src/lib/store.ts).
            Task { @MainActor in sync.requestSync(after: 0.25, reason: "presence") }
        }
    }

    var positionKey: String { "position:\(context.notebookId)" }

    func savePosition(sectionId: String, offsetY: CGFloat, now: Bool) {
        let key = positionKey, writer = context.database.writer
        write("position", now: now) { current in
            try? writer.write { db in
                // Checked inside the write: the store takes one writer at a time, so a newer place
                // written meanwhile is never overwritten by this one.
                guard current() else { return }
                try AppDatabase.setMeta(db, key, .object(["sectionId": .string(sectionId), "offsetY": .double(Double(offsetY))]))
            }
        }
    }
}

/// The newest write asked for, per kind (NotebookActivity.write).
private final class WriteOrder: @unchecked Sendable {
    private let lock = NSLock()
    private var latest: [String: Int] = [:]
    func next(_ kind: String) -> Int { lock.withLock { latest[kind, default: 0] += 1; return latest[kind]! } }
    func isLatest(_ kind: String, _ n: Int) -> Bool { lock.withLock { latest[kind] == n } }
}
