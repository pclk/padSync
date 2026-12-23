import Foundation
import Testing
import UIKit
@testable import padSync

/// FT-013: every control the notebook editor shows (the tool circles, the reader bar, the page
/// controls) has a name VoiceOver can read.
@MainActor
struct NativeAccessibilityTests {
    private func controls(in view: UIView) -> [UIView] {
        var out: [UIView] = []
        func walk(_ v: UIView) {
            guard !v.isHidden, v.alpha > 0.01 else { return }
            if v is UIControl || v.accessibilityTraits.contains(.button) { out.append(v) }
            v.subviews.forEach(walk)
        }
        walk(view)
        return out
    }

    private func name(_ v: UIView) -> String {
        if let l = v.accessibilityLabel, !l.isEmpty { return l }
        if let b = v as? UIButton { return b.configuration?.title ?? b.title(for: .normal) ?? "" }
        return ""
    }

    @Test(arguments: [false, true])
    func everyEditorControlIsNamed(reading: Bool) async throws {
        let db = try AppDatabase.inMemory()
        var notebook: [String: JSONValue] = ["title": .string("Book"), "createdAt": .int(0)]
        if reading { notebook["reading"] = .object(["format": .string("epub"), "companion": .bool(true), "reached": .int(0)]) }
        _ = try db.save([
            Entity(id: "n", kind: .notebook, notebookId: "n", parentId: "", data: .object(notebook), hlc: "", deleted: false, dirty: false),
            Entity(id: "s0", kind: .section, notebookId: "n", parentId: "", data: .object(["order": .double(0), "template": .string("lines"), "minHeight": .double(1032)]), hlc: "", deleted: false, dirty: false),
        ])
        let vc = NotebookViewController(context: EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db)))
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 1376, height: 1032))
        window.rootViewController = vc
        window.isHidden = false
        defer { vc.stop(); window.isHidden = true }
        vc.view.layoutIfNeeded()
        let deadline = Date.now.addingTimeInterval(5)
        while Date.now < deadline {
            vc.view.layoutIfNeeded()
            if vc.views["s0"]?.strokesLoaded == true && !controls(in: vc.view).isEmpty { break }
            try await Task.sleep(for: .milliseconds(15))
        }
        vc.view.layoutIfNeeded()
        let all = controls(in: vc.view)
        #expect(!all.isEmpty)
        let unnamed = all.filter { name($0).isEmpty }.map { "\(type(of: $0)) at \($0.frame.integral)" }
        #expect(unnamed.isEmpty, "unnamed: \(unnamed.joined(separator: "; "))")
    }
}
