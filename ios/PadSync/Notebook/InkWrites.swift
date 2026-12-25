import Foundation
import PencilKit
import Synchronization

/// New Pencil strokes are independent inserts. Encode and commit them in drawing order,
/// even when the next stroke finishes before SQLite has committed the previous one.
/// The worker never waits for UIKit. An edit that needs the ids can finish the queue
/// synchronously without waiting for a main-thread callback.
final class InkWrites: Sendable {
    struct Completion: Sendable {
        let stroke: PKStroke
        let id: String
        let preview: String?
        let saved: Entity?
    }

    private let queue = DispatchQueue(label: "padSync.ink", qos: .userInitiated)
    private let completed = Mutex<[Completion]>([])

    func append(_ stroke: PKStroke, preview: String?, notebook: String, section: String,
                device: String, layer: String?, opening: PageOpening?,
                save: @escaping @Sendable ([Entity]) throws -> [Entity],
                didFinish: @escaping @MainActor @Sendable () -> Void) {
        queue.async {
            let id = newId()
            let data = StrokeCodec.data(for: stroke, device: device, layerId: layer)
            let row = Entity(id: id, kind: .stroke, notebookId: notebook, parentId: section,
                             data: data, hlc: "", deleted: false, dirty: true)
            let saved = try? save([opening?.stored(row, section: section) ?? row]).first
            self.completed.withLock { $0.append(Completion(stroke: stroke, id: id, preview: preview, saved: saved)) }
            DispatchQueue.main.async(execute: didFinish)
        }
    }

    func take(wait: Bool) -> [Completion] {
        if wait { queue.sync {} }
        return completed.withLock {
            let results = $0
            $0 = []
            return results
        }
    }

    /// An observation can arrive before the save callback. Let those writes finish
    /// without holding up the Pencil, then compare the actual committed clocks.
    func settle() async {
        await withCheckedContinuation { done in queue.async { done.resume() } }
    }
}
