import Foundation
import Testing
@testable import padSync

/// FT-032 on the iPad: a turn that couldn't reach the server is kept, then sent once, to its chat,
/// with its request key, across a lost reply and a second drain.
@MainActor
struct AskOutboxTests {
    /// A fake chat server: threads and turns by client request id, as worker/src/api/chat.ts.
    final class Server {
        var offline = false
        var loseNextReply = false
        var turns: [String: Int] = [:]   // clientRequestId → count of turns made
        var threads: [String: String] = [:]
        func handle(_ req: URLRequest) throws -> (Data, Int) {
            if offline { throw URLError(.notConnectedToInternet) }
            let body = try JSONValue.parse(req.httpBody ?? Data("{}".utf8))
            let path = req.url!.path
            if path == "/api/chat/threads" {
                let key = body["clientRequestId"]?.string ?? UUID().uuidString
                let id = threads[key] ?? "chat_\(threads.count + 1)"
                threads[key] = id
                return (Data(#"{"thread":{"id":"\#(id)"}}"#.utf8), 201)
            }
            let key = body["clientRequestId"]?.string ?? UUID().uuidString
            if turns[key] == nil { turns[key] = 1 }
            if loseNextReply { loseNextReply = false; throw URLError(.networkConnectionLost) }
            return (Data(#"{"turn":{"jobId":"job-\#(key)","turn":1,"status":"queued","output":""}}"#.utf8), 201)
        }
    }

    private func client(_ s: Server) -> ChatClient {
        var c = ChatClient()
        c.transport = { req in try s.handle(req) }
        return c
    }

    @Test func aQueuedTurnIsSentOnceThroughALostReplyAndTwoDrains() async throws {
        let db = try AppDatabase.inMemory()
        let body: JSONValue = .object(["question": .string("Why?"), "files": .array([]), "uploads": .array([]), "clientRequestId": .string("ask-1")])
        try AskOutbox.enqueue(.init(clientRequestId: "ask-1", notebookId: "nb", sectionId: "section-A", threadId: nil, body: body,
                                    newThread: .object(["title": .string(""), "agent": .string("claude"), "options": .object([:])])), in: db)
        let server = Server()
        server.offline = true
        #expect(await AskOutbox.drain(database: db, client: client(server)).isEmpty)
        #expect(try AskOutbox.items(in: db).map(\.status) == ["queued"])
        server.offline = false
        server.loseNextReply = true
        #expect(await AskOutbox.drain(database: db, client: client(server)).isEmpty)
        // The chat it made is remembered, so the retry goes to the same one.
        #expect(try AskOutbox.items(in: db).first?.threadId == "chat_1")
        #expect(await AskOutbox.drain(database: db, client: client(server)) == ["ask-1"])
        #expect(await AskOutbox.drain(database: db, client: client(server)).isEmpty)
        #expect(server.turns == ["ask-1": 1])
        #expect(server.threads.count == 1)
        #expect(try AskOutbox.items(in: db).isEmpty)
    }

    @Test func aRefusedTurnStaysWithItsReason() async throws {
        let db = try AppDatabase.inMemory()
        try AskOutbox.enqueue(.init(clientRequestId: "ask-2", notebookId: "nb", sectionId: nil, threadId: "gone", body: .object(["question": .string("x")]), newThread: .object([:])), in: db)
        var c = ChatClient()
        c.transport = { _ in (Data(#"{"error":"Thread not found"}"#.utf8), 404) }
        #expect(await AskOutbox.drain(database: db, client: c).isEmpty)
        let left = try AskOutbox.items(in: db)
        #expect(left.map(\.status) == ["failed"])
        #expect(left.first?.error == "Thread not found")
    }
}
