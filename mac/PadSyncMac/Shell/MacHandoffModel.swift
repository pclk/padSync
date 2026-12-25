import Foundation
import GRDB
import Observation
import PadData
import PadModel

/// Where another device left off studying (PadModel `StudySession`), for the sidebar's iPad row, the
/// Library's Continue strip and Go ▸ Resume.
@MainActor @Observable
final class MacHandoffModel {
    /// The notebook it was left in, or nil when nothing was in the last twelve hours. Only this is
    /// observed: the other device's place moves every few seconds, and no view shows it.
    private(set) var notebookId: String?
    @ObservationIgnored private(set) var session: JSONValue?

    @ObservationIgnored private let database: AppDatabase
    @ObservationIgnored private var observation: Task<Void, Never>?

    init(database: AppDatabase) {
        self.database = database
        let device = database.device
        observation = Task(priority: .utility) { [weak self, database] in
            await Task.yield()
            let sessions = ValueObservation.tracking { db -> JSONValue? in
                let rows = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'presence' ORDER BY id")
                    .map { StudySession.PresenceRow(id: $0.id, notebookId: $0.notebookId, deleted: $0.deleted, data: $0.data) }
                return StudySession.remoteSession(rows, me: device, now: Int64(Date.now.timeIntervalSince1970 * 1000))
            }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await session in sessions {
                    guard let self else { break }
                    self.session = session
                    let id = session?["notebookId"]?.string
                    if id != self.notebookId { self.notebookId = id }
                }
            } catch {}
        }
    }

    deinit { observation?.cancel() }

    /// Where to go to resume it: the notebook and page, when they still exist.
    func resolve(_ session: JSONValue, notebookExists: Bool) async -> JSONValue {
        let notebookId = session["notebookId"]?.string ?? ""
        let sections = (try? await database.writer.read { db in try AppDatabase.liveSections(db, notebookId: notebookId).map(\.id) }) ?? []
        var chatExists = false
        if let thread = session["chatThreadId"]?.string, !thread.isEmpty {
            chatExists = (try? await MacChatClient().getThread(id: thread)) != nil
        }
        return StudySession.restore(session, facts: .init(notebookExists: notebookExists, sections: sections,
                                                          chatExists: chatExists, lectureReachable: MacRecording.anchor(session["lecture"]) != nil))
    }
}
