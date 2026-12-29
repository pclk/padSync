import Foundation
import PadModel

/// Native macOS HTTP client for padSync Chat, Preferences, Account Status, Tokens, and Jobs APIs
/// (matching `src/lib/chat-api.ts` and `worker/src/api/*`).
/// Requests authenticate via `Server.request` (Keychain `Session-Token` or cookie fallback).
@MainActor
struct MacChatClient {
    enum Failure: Error, Equatable, LocalizedError {
        case signedOut
        case unavailable
        case server(String)

        var errorDescription: String? {
            switch self {
            case .signedOut: "Sign in to padSync first."
            case .unavailable: "padSync server database is unavailable. Try again shortly."
            case let .server(message): message
            }
        }
    }

    var transport: @Sendable (URLRequest) async throws -> (Data, Int) = { req in
        let (data, res) = try await URLSession.shared.data(for: req)
        return (data, (res as? HTTPURLResponse)?.statusCode ?? 0)
    }

    // MARK: - Generic JSON helper

    func json(_ path: String, method: String = "GET", body: JSONValue? = nil, timeout: TimeInterval = 25) async throws -> JSONValue {
        let data = try await bytes(path, method: method, body: body, timeout: timeout)
        if data.isEmpty { return .object([:]) }
        return try JSONValue.parse(data)
    }

    private func bytes(_ path: String, method: String = "GET", body: JSONValue? = nil, timeout: TimeInterval = 25) async throws -> Data {
        var req = await Server.request(path)
        req.httpMethod = method
        req.timeoutInterval = timeout
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = body.serialized()
        }
        let (data, status) = try await transport(req)
        if status == 401 {
            Server.noteUnauthorized(req)
            throw Failure.signedOut
        }
        if status == 503 {
            throw Failure.unavailable
        }
        guard (200..<300).contains(status) else {
            let parsed = try? JSONValue.parse(data)
            let msg = parsed?["error"]?.string ?? "HTTP \(status)"
            throw Failure.server(msg)
        }
        return data
    }

    /// A picture or PDF a turn was sent with. The room keeps them for a chat's latest question only.
    func sentFile(jobId: String, path: String) async throws -> Data {
        var comps = URLComponents()
        comps.path = "/api/chat/turns/\(jobId)/file"
        comps.queryItems = [.init(name: "path", value: path)]
        return try await bytes(comps.string ?? "")
    }

    // MARK: - Threads & Turns

    func listThreads(notebookId: String? = nil, query: String? = nil, archived: Bool = false, matches: Bool = false) async throws -> [JSONValue] {
        var items: [URLQueryItem] = []
        if let notebookId, !notebookId.isEmpty { items.append(.init(name: "notebookId", value: notebookId)) }
        if let query, !query.isEmpty { items.append(.init(name: "q", value: query)) }
        if archived { items.append(.init(name: "archived", value: "1")) }
        // The text that matched, for the first rows.
        if matches { items.append(.init(name: "matches", value: "1")) }
        var comps = URLComponents()
        comps.queryItems = items.isEmpty ? nil : items
        let res = try await json("/api/chat/threads\(comps.url?.absoluteString ?? "")")
        return res["threads"]?.array ?? []
    }

    func createThread(notebookId: String, title: String = "", agent: String = "claude", options: [String: JSONValue] = [:]) async throws -> JSONValue {
        let body: JSONValue = .object([
            "notebookId": .string(notebookId),
            "title": .string(title),
            "agent": .string(agent),
            "options": .object(options),
        ])
        let res = try await json("/api/chat/threads", method: "POST", body: body)
        guard let thread = res["thread"] else { throw Failure.server("Missing thread in response") }
        return thread
    }

    func updateThread(id: String, patch: [String: JSONValue]) async throws -> JSONValue {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        let res = try await json("/api/chat/threads/\(encoded)", method: "PATCH", body: .object(patch))
        return res["thread"] ?? res
    }

    func deleteThread(id: String) async throws {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await json("/api/chat/threads/\(encoded)", method: "DELETE")
    }

    func getThread(id: String, sinceRev: Int? = nil, since: String? = nil, from: String? = nil) async throws -> JSONValue {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        var items: [URLQueryItem] = []
        if let sinceRev { items.append(.init(name: "sinceRev", value: String(sinceRev))) }
        else if let since { items.append(.init(name: "since", value: since)) }
        if let from, !from.isEmpty { items.append(.init(name: "from", value: from)) }
        var comps = URLComponents()
        comps.queryItems = items.isEmpty ? nil : items
        return try await json("/api/chat/threads/\(encoded)\(comps.url?.absoluteString ?? "")")
    }

    func sendTurn(threadId: String, question: String, files: [JSONValue] = [], context: JSONValue? = nil, options: [String: JSONValue]? = nil) async throws -> JSONValue {
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        var obj: [String: JSONValue] = [
            "question": .string(question),
            "files": .array(files),
        ]
        if let context { obj["context"] = context }
        if let options { obj["options"] = .object(options) }
        let res = try await json("/api/chat/threads/\(encoded)/turns", method: "POST", body: .object(obj), timeout: 60)
        guard let turn = res["turn"] else { throw Failure.server("Missing turn in response") }
        return turn
    }

    func regenerateTurn(threadId: String, turn: Int) async throws -> JSONValue {
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        let res = try await json("/api/chat/threads/\(encoded)/turns/\(turn)/regenerate", method: "POST")
        return res["turn"] ?? res
    }

    func forkThread(threadId: String, uptoTurn: Int, title: String? = nil) async throws -> JSONValue {
        let encoded = threadId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? threadId
        var obj: [String: JSONValue] = ["uptoTurn": .int(Int64(uptoTurn))]
        if let title { obj["title"] = .string(title) }
        let res = try await json("/api/chat/threads/\(encoded)/fork", method: "POST", body: .object(obj))
        return res["thread"] ?? res
    }

    func cancelJob(jobId: String) async throws {
        let encoded = jobId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? jobId
        _ = try await json("/api/jobs/\(encoded)/cancel", method: "POST")
    }

    func cancelSubtask(jobId: String, subtaskId: String) async throws {
        let eJob = jobId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? jobId
        let eSub = subtaskId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? subtaskId
        _ = try await json("/api/jobs/\(eJob)/subtasks/\(eSub)/cancel", method: "POST")
    }

    // MARK: - Catalog, Prefs, Status, Tokens, Jobs

    func getCatalog() async throws -> JSONValue {
        try await json("/api/chat/catalog")
    }

    func getPrefs() async throws -> JSONValue {
        try await json("/api/prefs")
    }

    func putPref(key: String, value: JSONValue) async throws -> JSONValue {
        try await json("/api/prefs", method: "PUT", body: .object(["key": .string(key), "value": value]))
    }

    func getStatus() async throws -> JSONValue {
        try await json("/api/status")
    }

    func listTokens() async throws -> [JSONValue] {
        let res = try await json("/api/tokens")
        return res["tokens"]?.array ?? []
    }

    func createToken(name: String) async throws -> JSONValue {
        try await json("/api/tokens", method: "POST", body: .object(["name": .string(name)]))
    }

    func revokeToken(id: String) async throws {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        _ = try await json("/api/tokens/\(encoded)", method: "DELETE")
    }

    func getJob(id: String) async throws -> JSONValue {
        let encoded = id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id
        return try await json("/api/jobs/\(encoded)")
    }

    func createJob(body: JSONValue) async throws -> JSONValue {
        try await json("/api/jobs", method: "POST", body: body)
    }
}
