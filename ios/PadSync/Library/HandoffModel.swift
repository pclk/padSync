import Foundation
import GRDB
import Observation
import SwiftUI

/// Where another device left off studying (PadModel `StudySession`), offered at the top of the iPad's
/// Library. Read when the Library shows, not observed: ink saves shouldn't cost a query each.
@MainActor @Observable
final class HandoffModel {
    private(set) var remote: JSONValue?

    @ObservationIgnored private let database: AppDatabase

    init(database: AppDatabase) { self.database = database }

    func refresh() async {
        let device = database.device
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let found = try? await database.writer.read { db in
            let rows = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'presence' ORDER BY id")
                .map { StudySession.PresenceRow(id: $0.id, notebookId: $0.notebookId, deleted: $0.deleted, data: $0.data) }
            return StudySession.remoteSession(rows, me: device, now: now)
        }
        remote = found ?? nil
    }

    /// The other device's place as far as this iPad can go: the notebook, with the page and offset
    /// while that page still exists.
    func resolve(library: LibraryModel) async -> (notebookId: String, target: RouteTarget?)? {
        guard let remote else { return nil }
        let notebookId = remote["notebookId"]?.string ?? ""
        let sections = (try? await database.writer.read { db in try AppDatabase.liveSections(db, notebookId: notebookId).map(\.id) }) ?? []
        let facts = StudySession.SessionFacts(notebookExists: library.notebook(notebookId) != nil, sections: sections, chatExists: true, lectureReachable: false)
        let restore = StudySession.restore(remote, facts: facts)
        guard let id = restore["notebookId"]?.string else { return nil }
        return (id, restore["sectionId"]?.string.map { RouteTarget(sectionId: $0, offsetY: restore["offsetY"]?.double ?? 0) })
    }
}

/// "Continue from your Mac": opens the notebook at the page the other device was on.
struct HandoffRow: View {
    @Environment(AppModel.self) private var model
    let session: JSONValue
    let title: String

    var body: some View {
        let device = switch session["sourceDeviceKind"]?.string { case "phone": "iPhone"; case "ipad": "other iPad"; default: "Mac" }
        let at = Date(timeIntervalSince1970: (session["at"]?.double ?? 0) / 1000)
        Button { resume() } label: {
            HStack(spacing: 12) {
                Image(systemName: "arrow.triangle.turn.up.right.diamond").font(.title3)
                    .foregroundStyle(Color.brand).frame(width: 40, height: 40)
                    .background(Color.selectionFill, in: .rect(cornerRadius: 12))
                VStack(alignment: .leading, spacing: 2) {
                    Text("Continue from your \(device)").font(.subheadline.weight(.semibold)).foregroundStyle(Color.primary)
                    Text("\(title) · \(at.formatted(.relative(presentation: .named)))").font(.footnote).foregroundStyle(Color.quiet)
                }
                Spacer(minLength: 0)
                Image(systemName: "arrow.up.right").font(.callout).foregroundStyle(Color.quiet).accessibilityHidden(true)
            }
            .padding(12)
            .contentShape(.rect)
            .studyCard()
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("library.handoff")
    }

    private func resume() {
        Task {
            guard let place = await model.handoff.resolve(library: model.library) else { return }
            model.open(notebook: place.notebookId, at: place.target)
        }
    }
}

/// Reads the other device's place while the Library is in view: when it appears, when a notebook
/// closes, when the app comes back, and every half minute.
struct RefreshesHandoff: ViewModifier {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let enabled: Bool

    func body(content: Content) -> some View {
        let showing = enabled && scenePhase == .active && model.openNotebook == nil
        content.task(id: showing) {
            while showing, !Task.isCancelled {
                await model.handoff.refresh()
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }
}
