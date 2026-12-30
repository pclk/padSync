import Foundation
import GRDB
import Observation

/// Personal practice lives on the iPad. Its original is always read from the
/// lesson. Neither a retry nor a deletion writes to the lesson's stroke rows.
@MainActor @Observable
final class QuestionPractice {
    struct Check: Codable, Identifiable, Equatable {
        var id = UUID().uuidString
        let step: String
        let question: String
        let choices: [String]
        let correct: Int
        let explanation: String
    }

    struct Version: Codable, Identifiable, Equatable {
        var id = UUID().uuidString
        let number: Int
        let question: String
        let answer: String
        var checks: [Check] = []
        var label: String {
            if number == 0 { return "Retry" }
            var n = number, name = ""
            while n > 0 {
                n -= 1
                name = String(UnicodeScalar(65 + n % 26)!) + name
                n /= 26
            }
            return name
        }
    }

    struct Pending: Codable {
        let job: String
        let request: PracticeJob.Request
    }

    struct Book: Codable {
        var versions: [Version] = []
        var originalChecks: [Check] = []

        mutating func update(_ id: String, _ change: (inout [Check]) -> Void) {
            if id == "original" { change(&originalChecks) }
            else if let i = versions.firstIndex(where: { $0.id == id }) { change(&versions[i].checks) }
        }
        var next = 1
        var pending: Pending?
    }

    private weak var context: EditorContext?
    let source: PracticeSource
    private let section: String
    let database: AppDatabase
    private let client: ChatClient
    private(set) var book: Book
    private(set) var current = "original"
    private(set) var revealed = false
    private(set) var picking = false
    private(set) var step: String?
    private(set) var choice: Int?
    private(set) var retrying = false
    private(set) var working = false
    private(set) var failure: String?
    private var failedRequest: PracticeJob.Request?
    private var task: Task<Void, Never>?
    private struct Removed {
        let version: Version
        let index: Int
        var check: Check?
        var drawings: [String: JSONValue] = [:]
    }
    private var removed: Removed?
    var undoText: String? {
        guard let removed else { return nil }
        return removed.check == nil ? "Version \(removed.version.label) deleted" : "Step question deleted"
    }
    var isOriginal: Bool { current == "original" }
    var version: Version {
        if let v = book.versions.first(where: { $0.id == current }) { return v }
        return Version(id: "original", number: 0, question: source.question, answer: source.answer,
                       checks: book.originalChecks)
    }
    var check: Check? { version.checks.first { $0.step == step } }
    var padKey: String { "\(source.key):\(current):\(retrying ? "retry" : "pad")" }
    var canRetry: Bool { failedRequest != nil || book.pending != nil }

    init(source: PracticeSource, section: String, context: EditorContext, client: ChatClient = ChatClient()) throws {
        self.source = source
        self.section = section
        self.context = context
        self.client = client
        let db = context.database
        database = db
        let saved = try db.writer.read { try AppDatabase.meta($0, source.key) }
        book = try saved.map { try JSONDecoder().decode(Book.self, from: $0.serialized()) } ?? Book()
        if let pending = book.pending {
            select(pending.request.version)
            start(pending.request, resume: pending.job)
        }
    }

    @discardableResult
    private func store(_ next: Book, deleting: [String] = [], restoring: [String: JSONValue] = [:]) throws -> [String: JSONValue] {
        let data = try JSONValue.parse(JSONEncoder().encode(next))
        let key = source.key
        let drawings = try database.writer.write { db in
            var old: [String: JSONValue] = [:]
            for name in deleting {
                old[name] = try AppDatabase.meta(db, name)
                try db.execute(sql: "DELETE FROM meta WHERE key = ?", arguments: [name])
            }
            for (name, value) in restoring { try AppDatabase.setMeta(db, name, value) }
            try AppDatabase.setMeta(db, key, data)
            return old
        }
        book = next
        return drawings
    }

    private func save(_ next: Book, restoring: [String: JSONValue] = [:]) -> Bool {
        do { try store(next, restoring: restoring); return true }
        catch { context?.onNote("Couldn’t save practice on this iPad."); return false }
    }

    func select(_ id: String) {
        guard id == "original" || book.versions.contains(where: { $0.id == id }) else { return }
        current = id
        revealed = false
        picking = false
        choice = nil
        step = nil
        retrying = false
    }

    func showAnswer() {
        guard allowed() else { return }
        revealed.toggle()
        picking = false
        step = nil
        choice = nil
    }

    func tryAgain() {
        let other = !retrying
        select(current)
        retrying = other
    }

    func chooseStep() {
        guard allowed() else { return }
        revealed = true
        picking.toggle()
        step = nil
        choice = nil
    }

    func test(_ phrase: String, replace: Bool = false) {
        guard !working, allowed(), !phrase.isEmpty else { return }
        step = phrase
        choice = nil
        picking = false
        revealed = true
        if check == nil || replace { generate(step: phrase) }
    }

    func pick(_ index: Int) {
        if allowed(), let check, check.choices.indices.contains(index) { choice = index }
    }

    func deleteVersion() {
        guard !working, book.pending == nil, !isOriginal, let i = book.versions.firstIndex(where: { $0.id == current }) else { return }
        var next = book
        let old = next.versions.remove(at: i)
        do {
            let keys = ["pad", "retry"].map { "\(source.key):\(old.id):\($0)" }
            let ink = try store(next, deleting: keys)
            removed = Removed(version: old, index: i, drawings: ink)
        } catch { context?.onNote("Couldn’t delete this version."); return }
        select(next.versions.last?.id ?? "original")
    }

    func deleteCheck() {
        guard !working, book.pending == nil, let check else { return }
        var next = book
        next.update(current) { $0.removeAll { $0.id == check.id } }
        guard save(next) else { return }
        removed = Removed(version: version, index: 0, check: check)
        step = nil
        choice = nil
        picking = true
    }

    func undo() {
        guard !working, let removed else { return }
        var next = book
        let id = removed.version.id
        if let check = removed.check {
            next.update(id) { checks in
                checks.removeAll { $0.step == check.step }
                checks.append(check)
            }
        } else {
            next.versions.insert(removed.version, at: min(removed.index, next.versions.count))
        }
        guard save(next, restoring: removed.drawings) else { return }
        self.removed = nil
        select(id)
        if let check = removed.check { test(check.step) }
    }

    private func allowed() -> Bool {
        guard let context else { return false }
        if let reason = context.refusal(.reply) ?? context.refusal(.prompt) { context.onNote(reason); return false }
        return true
    }

    func generate(step: String? = nil) {
        guard !working, book.pending == nil, allowed() else { return }
        let v = version
        let avoid = step == nil ? [source.question] + book.versions.map(\.question) : v.checks.map(\.question)
        start(.init(version: current, step: step, question: v.question, answer: v.answer, avoid: Array(avoid.suffix(24))))
    }

    func retryJob() {
        guard !working else { return }
        if let pending = book.pending { start(pending.request, resume: pending.job) }
        else if let failedRequest { start(failedRequest) }
    }

    private func start(_ request: PracticeJob.Request, resume: String? = nil) {
        guard let context, allowed() else { return }
        failure = nil
        failedRequest = nil
        working = true
        let client = client, section = section
        task = Task { [weak self, weak context] in
            do {
                let id: String
                if let resume { id = resume }
                else {
                    guard let context else { return }
                    id = try await PracticeJob.submit(request, context: context, section: section, client: client)
                    if Task.isCancelled {
                        _ = try? await client.json("/api/jobs/\(id)/cancel", method: "POST")
                        return
                    }
                    guard let self else { return }
                    var next = self.book
                    next.pending = Pending(job: id, request: request)
                    try self.store(next)
                }
                while !Task.isCancelled, self != nil {
                    let reply = try await client.json("/api/jobs/\(id)")
                    try Task.checkCancellation()
                    guard let job = reply["job"], let status = job["status"]?.string else {
                        throw ChatClient.Failure.server("Couldn’t read the practice job.")
                    }
                    if ["done", "cancelled", "error"].contains(status) {
                        guard let self, self.book.pending?.job == id else { return }
                        try self.finish(job, request: request)
                        self.working = false
                        return
                    }
                    try await Task.sleep(for: .seconds(2))
                }
            } catch {
                guard !Task.isCancelled, let self else { return }
                self.failure = error.localizedDescription
                self.failedRequest = request
                self.working = false
            }
        }
    }

    func stop() {
        task?.cancel()
        working = false
        failure = nil
        failedRequest = nil
        if let id = book.pending?.job {
            var next = book
            next.pending = nil
            guard save(next) else { return }
            Task { [client] in _ = try? await client.json("/api/jobs/\(id)/cancel", method: "POST") }
        }
    }

    private func finish(_ job: JSONValue, request: PracticeJob.Request) throws {
        var next = book
        next.pending = nil
        let result: PracticeJob.Result
        do {
            guard job["status"]?.string == "done" else {
                throw ChatClient.Failure.server(job["error"]?.string ?? "The practice job stopped.")
            }
            result = try PracticeJob.Result.parse(job, for: request)
        } catch {
            try store(next)
            throw error
        }
        if let step = request.step, let correct = result.correct {
            let check = Check(step: step, question: result.question, choices: result.choices, correct: correct, explanation: result.answer)
            next.update(request.version) { checks in
                checks.removeAll { $0.step == step }
                checks.append(check)
            }
            try store(next)
            if removed?.version.id == request.version, removed?.check?.step == step { removed = nil }
            if current == request.version, allowed() {
                revealed = true
                picking = false
                self.step = step
                choice = nil
            }
        } else {
            let v = Version(number: next.next, question: result.question, answer: result.answer)
            next.next += 1
            next.versions.append(v)
            try store(next)
            if current == request.version { select(v.id) }
        }
    }
}
