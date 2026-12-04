#if DEBUG
import Foundation
import GRDB
import UIKit

/// Debug builds only: records what a physical Pencil gesture did in the native editor (FT-005), as a
/// `padsync.native-pencil-outcome` file — never mixed with the web's pointer recordings.
///
/// Launch with `-recordPencilOutcome <gestureKind> -openNotebook <id>` (e.g. through
/// `xcrun devicectl device process launch`), make the gesture, then close the notebook: the file is
/// written to the app's Documents/pencil-outcomes/. Opening the same notebook again (after a cold
/// relaunch) adds which strokes are live then. Pull the files with `xcrun devicectl device copy from
/// --domain-type appDataContainer --domain-identifier <bundle id> --source Documents/pencil-outcomes`.
@MainActor
final class PencilOutcomeRecorder {
    static let shared = PencilOutcomeRecorder()
    static let format = "padsync.native-pencil-outcome"
    private static let pendingKey = "padsync.pencilOutcome.pending"

    private var gesture: String?
    private var notebookId: String?
    private var initial: Set<String> = []
    private var changes = 0
    private var provisional: [String] = []
    private var actions: [[String: String]] = []
    private var startedAt = Date.now

    private var requested: String? {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-recordPencilOutcome"), i + 1 < args.count else { return nil }
        return args[i + 1]
    }

    /// The editor opened `notebookId`: starts recording if asked to, or completes a pending file's
    /// reopen check.
    func editorOpened(notebookId: String, database: AppDatabase) {
        if let pending = UserDefaults.standard.string(forKey: Self.pendingKey) { completeReopen(file: pending, notebookId: notebookId, database: database) }
        guard let gesture = requested, self.gesture == nil else { return }
        self.gesture = gesture
        self.notebookId = notebookId
        initial = Set((try? live(notebookId, database)) ?? [])
        changes = 0
        provisional = []
        actions = []
        startedAt = .now
    }

    func drawingDidChange() { if gesture != nil { changes += 1 } }
    func provisionallyErased(_ id: String) { if gesture != nil { provisional.append(id) } }
    func pencilAction(_ action: String, toolAfter: String) { if gesture != nil { actions.append(["action": action, "toolAfter": toolAfter]) } }

    /// The editor closed: writes the outcome.
    func editorClosed(database: AppDatabase) {
        guard let gesture, let notebookId else { return }
        self.gesture = nil
        let all = (try? database.writer.read { try Entity.filter(Column("notebookId") == notebookId && Column("kind") == "stroke").fetchAll($0) }) ?? []
        let liveNow = all.filter { !$0.deleted }.map(\.id).sorted()
        let deletedNow = all.filter { $0.deleted && initial.contains($0.id) }.map(\.id).sorted()
        var info = utsname()
        uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        let outcome: [String: Any] = [
            "format": Self.format, "version": 1,
            "id": "device-\(gesture)-\(Int(startedAt.timeIntervalSince1970))",
            "source": "device",
            "captureDevice": "\(model), iPadOS \(UIDevice.current.systemVersion)",
            "inputPath": "native-pencilkit",
            "gestureKind": gesture,
            "notebookId": notebookId,
            "initialStrokes": initial.sorted(),
            "observed": [
                "drawingDidChange": changes > 0,
                "drawingDidChangeCount": changes,
                "provisionallyErased": Array(Set(provisional)).sorted(),
                "pencilActions": actions,
            ],
            "expected": [
                "live": liveNow,
                "deleted": deletedNow,
                "drawingDidChange": changes > 0,
            ],
        ]
        do {
            let dir = try FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("pencil-outcomes")
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let file = dir.appendingPathComponent("\(outcome["id"]!).native-outcome.json")
            try JSONSerialization.data(withJSONObject: outcome, options: [.prettyPrinted, .sortedKeys]).write(to: file)
            UserDefaults.standard.set(file.path, forKey: Self.pendingKey)
            NSLog("PencilOutcomeRecorder: wrote \(file.path)")
        } catch {
            NSLog("PencilOutcomeRecorder: couldn't write: \(error)")
        }
    }

    private func completeReopen(file: String, notebookId: String, database: AppDatabase) {
        guard let data = FileManager.default.contents(atPath: file),
              var outcome = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              outcome["notebookId"] as? String == notebookId,
              var expected = outcome["expected"] as? [String: Any] else { return }
        expected["liveAfterReopen"] = (try? live(notebookId, database))?.sorted() ?? []
        outcome["expected"] = expected
        if let out = try? JSONSerialization.data(withJSONObject: outcome, options: [.prettyPrinted, .sortedKeys]) { try? out.write(to: URL(fileURLWithPath: file)) }
        UserDefaults.standard.removeObject(forKey: Self.pendingKey)
    }

    private func live(_ notebookId: String, _ database: AppDatabase) throws -> [String] {
        try database.writer.read { try Entity.filter(Column("notebookId") == notebookId && Column("kind") == "stroke" && Column("deleted") == false).fetchAll($0) }.map(\.id)
    }
}
#endif
