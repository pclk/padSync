import Foundation
import GRDB

/// Asking while offline (FT-032), as the web's src/lib/offline-ask.ts: a turn that couldn't reach the
/// server is kept in the store's meta table, frozen as asked (its question, context files, and the
/// notebook and section it was asked from), and sent when the connection comes back. Its
/// `clientRequestId` was already on the first attempt, so the server makes one turn however often
/// it's sent; a chat it has to make is keyed too.
enum AskOutbox {
    static let prefix = "ask-outbox:"

    struct Item: Equatable {
        var clientRequestId: String
        var notebookId: String
        var sectionId: String?
        var threadId: String?
        var threadClientId: String
        /// The turn's body as it would have been sent (question, files, context, options, clientRequestId).
        var body: JSONValue
        /// The chat to make when there's none. Null means the prompt was offline before it could read the default.
        var newThread: JSONValue
        var createdAt: Int64
        var status: String
        var error: String?

        var json: JSONValue {
            .object([
                "clientRequestId": .string(clientRequestId), "notebookId": .string(notebookId), "sectionId": sectionId.map(JSONValue.string) ?? .null,
                "threadId": threadId.map(JSONValue.string) ?? .null, "threadClientId": .string(threadClientId), "body": body, "newThread": newThread,
                "createdAt": .int(createdAt), "status": .string(status), "error": error.map(JSONValue.string) ?? .null,
            ])
        }

        init(clientRequestId: String, notebookId: String, sectionId: String?, threadId: String?, threadClientId: String = "thread-\(newId())", body: JSONValue, newThread: JSONValue, createdAt: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000), status: String = "queued", error: String? = nil) {
            (self.clientRequestId, self.notebookId, self.sectionId, self.threadId, self.threadClientId) = (clientRequestId, notebookId, sectionId, threadId, threadClientId)
            (self.body, self.newThread, self.createdAt, self.status, self.error) = (body, newThread, createdAt, status, error)
        }

        init?(_ v: JSONValue) {
            guard let id = v["clientRequestId"]?.string, let nb = v["notebookId"]?.string, let body = v["body"] else { return nil }
            self.init(clientRequestId: id, notebookId: nb, sectionId: v["sectionId"]?.string, threadId: v["threadId"]?.string,
                      threadClientId: v["threadClientId"]?.string ?? "thread-\(newId())", body: body, newThread: v["newThread"] ?? .object([:]),
                      createdAt: v["createdAt"]?.int ?? 0, status: v["status"]?.string ?? "queued", error: v["error"]?.string)
        }
    }

    /// The connection failed rather than the server refusing: keep it for later.
    static func isOffline(_ error: Error) -> Bool {
        if error is URLError { return true }
        let ns = error as NSError
        return ns.domain == NSURLErrorDomain
    }

    static func enqueue(_ item: Item, in database: AppDatabase) throws {
        try database.writer.write { try AppDatabase.setMeta($0, prefix + item.clientRequestId, item.json) }
    }

    static func items(in database: AppDatabase) throws -> [Item] {
        try database.writer.read { db in
            try Row.fetchAll(db, sql: "SELECT value FROM meta WHERE key LIKE ? ORDER BY key", arguments: ["\(prefix)%"])
                .compactMap { (try? JSONValue.parse($0["value"] as Data)).flatMap(Item.init) }
        }.sorted { $0.createdAt < $1.createdAt }
    }

    static func remove(_ id: String, in database: AppDatabase) throws {
        _ = try database.writer.write { try $0.execute(sql: "DELETE FROM meta WHERE key = ?", arguments: [prefix + id]) }
    }

    @MainActor private static var draining = false

    /// Sends every waiting turn, in order, one drain at a time. Stops at the first that can't
    /// connect; one the server refuses is kept as failed with its reason. Returns those sent.
    @MainActor @discardableResult
    static func drain(database: AppDatabase, client: ChatClient = ChatClient()) async -> [String] {
        guard !draining else { return [] }
        draining = true
        defer { draining = false }
        var sent: [String] = []
        for var item in (try? items(in: database)) ?? [] where item.status != "failed" {
            // A timed paper started on this notebook since it was asked (plan 7.4): it waits, not sent.
            let notebookId = item.notebookId
            let exam = try? await database.writer.read { try Entity.filter(key: notebookId).fetchOne($0)?.data["exam"] }
            if Exam.refusal(.prompt, exam: exam ?? nil) != nil { continue }
            do {
                if item.newThread == .null {
                    let saved = try await client.savedModel()
                    item.newThread = .object((saved ?? .fallback).promptThread)
                    var turn = item.body.object ?? [:]
                    var options = turn["options"]?.object ?? [:]
                    saved?.pin(in: &options)
                    turn["options"] = .object(options)
                    item.body = .object(turn)
                    // Freeze the choice before a lost reply can cause a second creation attempt.
                    try enqueue(item, in: database)
                }
                if item.threadId == nil {
                    var body = item.newThread
                    if case .object(var o) = body {
                        o["notebookId"] = .string(item.notebookId)
                        o["clientRequestId"] = .string(item.threadClientId)
                        body = .object(o)
                    }
                    item.threadId = try await client.json("/api/chat/threads", method: "POST", body: body)["thread"]?["id"]?.string
                    guard item.threadId != nil else { throw ChatClient.Failure.server("No chat to send to.") }
                    item.status = "sending"
                    try enqueue(item, in: database)
                }
                _ = try await client.json("/api/chat/threads/\(item.threadId!)/turns", method: "POST", body: item.body)
                try remove(item.clientRequestId, in: database)
                sent.append(item.clientRequestId)
            } catch {
                // Offline, or signed out (an expired or revoked session): keep it for after sign-in
                // rather than marking it failed (plan 2.2).
                if isOffline(error) || (error as? ChatClient.Failure) == .signedOut { break }
                item.status = "failed"
                item.error = error.localizedDescription
                try? enqueue(item, in: database)
            }
        }
        return sent
    }
}
