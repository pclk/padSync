import Foundation
import PencilKit
import Testing
import UIKit
@testable import padSync

/// A lesson no other device has laid out: this one does, with the Mac's renderer, and its lines open.
@MainActor
@Suite(.serialized)
struct PageMakerTests {
    private func lesson(_ id: String) -> Entity {
        let body = """
        <h2>\(id)</h2><p>Some words, and \\(x^2\\).</p>
        <details><summary>Slide 3</summary><p>What the slide says.</p><details><summary>More</summary><p>Deeper.</p></details></details>
        <p>After it.</p>
        """
        return Entity(id: id, kind: .section, notebookId: "n", parentId: "", data: .object(["order": .double(1), "title": .string(id), "html": .object(["css": .string(""), "body": .string(body), "width": .double(0.55)])]), hlc: "", deleted: false, dirty: false)
    }

    private func open(_ rows: [Entity]) throws -> (vc: NotebookViewController, window: UIWindow, db: AppDatabase) {
        let db = try AppDatabase.inMemory()
        _ = try db.save(rows)
        let vc = NotebookViewController(context: EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db)))
        let window = UIWindow(windowScene: try #require(UIApplication.shared.connectedScenes.lazy.compactMap { $0 as? UIWindowScene }.first))
        window.frame = CGRect(x: 0, y: 0, width: 1376, height: 1032)
        window.rootViewController = vc
        window.makeKeyAndVisible()
        vc.view.layoutIfNeeded()
        return (vc, window, db)
    }

    @Test func aLessonOpensItsLinesWithNoMac() async throws {
        let section = lesson("made-\(UUID().uuidString.prefix(6))"), rev = LayoutRevision.revision(section.data, index: 0)
        let on = FoldRow.id(section: section.id, key: PageOpening.keys(["Slide 3", "More"])[1])
        let written = Entity(id: "w-\(section.id)", kind: .textbox, notebookId: "n", parentId: on, data: .object(["x": .double(900), "y": .double(10), "w": .double(200), "text": .string("mine")]), hlc: "", deleted: false, dirty: false)
        defer { for r in [rev, FoldSheet.revision(of: rev)] { LayoutArtifacts.removeAll(r) } }
        let (vc, window, _) = try open([section, written])
        defer { vc.stop(); window.isHidden = true }
        // Its skeleton meanwhile, in the page's own column: its words at another width would move.
        for _ in 0..<150 where vc.views[section.id] == nil { try await Task.sleep(for: .milliseconds(20)) }
        let v = try #require(vc.views[section.id]), guess = v.height
        #expect(v.showsSkeleton && v.artifact == nil)
        var words = false
        for _ in 0..<1000 where v.artifact == nil { words = words || v.drawsOwnLayout; try await Task.sleep(for: .milliseconds(20)) }
        let art = try #require(v.artifact)
        #expect(!words && !v.drawsOwnLayout && !v.showsSkeleton)
        #expect(abs(v.height - guess) < 60)
        #expect(art.geometry.producer.hasPrefix("webkit-ios:"))
        #expect(LayoutArtifacts.isPending(rev))
        #expect(v.lines.map(\.title) == ["Slide 3"])
        #expect(art.geometry.text.contains { $0.t.contains("After it") })
        let height = v.height

        // Tapped at once, before its sheet was made ahead.
        #expect(v.toggle(0))
        for _ in 0..<1000 where v.lines.count != 2 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.lines.map(\.title) == ["Slide 3", "More"])
        #expect(v.height > height)
        #expect(v.toggle(0))
        for _ in 0..<150 where v.lines.count != 1 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.height == height)

        // Restored from the page's history onto a line inside a closed one: both open to show it.
        #expect(v.opening?.title(of: on) == "More")
        v.open(row: on)
        for _ in 0..<300 where v.lines.filter(\.open).count != 2 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(v.lines.filter(\.open).map(\.title) == ["Slide 3", "More"])
    }
}
