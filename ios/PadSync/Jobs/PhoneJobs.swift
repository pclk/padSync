import Foundation
import Observation

/// A summary from the signed-in room. No job inputs, answer files or local publication state.
struct PhoneJob: Decodable, Identifiable {
    struct Helper: Decodable, Identifiable {
        let id, title, model, status: String
        let stopping: Bool
    }
    struct Progress: Decodable {
        let status, caption: String
        let position, file, task, model, message: String?
        let done, total, failed: Int?
    }
    struct Failure: Decodable { let name, error: String }

    let id, notebookId, kind, status, question: String
    let target, agent, model, effort, error, pipelineStep: String?
    let createdAt, updatedAt: Date
    let subtasks: [Helper]
    let progress: Progress?
    let paused, retryFailed, reading: Bool?
    let priority, maxCalls, maxTokens, calls, input, outputTokens: Int?
    let skip: [Int]?
    let instructions, primary, limit, reason: String?
    let failures: [Failure]?

    var active: Bool { ["uploading", "queued", "running"].contains(status) }
    var ongoing: Bool { active || !subtasks.isEmpty }
    var course: Bool { kind == "pipeline" || kind == "sources" }
    var canDirect: Bool { kind == "pipeline" && ["queued", "running"].contains(status) }
    var writesPages: Bool { kind == "pipeline" && (pipelineStep == nil || pipelineStep == "process" || pipelineStep == "pages") }
    var title: String {
        switch kind {
        case "sources": "Scan folder"
        case "chat": "Chat"
        case "pipeline":
            switch pipelineStep {
            case "assign": "Assign weeks"
            case "concepts": "Propose topics"
            case "plan": "Plan source reading"
            case "pages": "Update study pages"
            default: "Process files"
            }
        default: "AI task"
        }
    }
    var state: String {
        switch status {
        case "uploading":
            if let target { return target == "mac" ? "Waiting for Mac app" : "Waiting for desktop browser" }
            return "Uploading"
        case "queued": return paused == true ? "Paused" : "Queued"
        case "running": return progress?.status ?? "Running"
        case "done": return subtasks.isEmpty ? "Finished" : "Helpers running"
        case "error": return "Failed"
        case "cancelled": return "Cancelled"
        default: return status
        }
    }
    var detail: String {
        let parts = [progress?.position, progress?.file ?? progress?.task ?? progress?.caption].compactMap { $0 }
        return ([state] + parts).joined(separator: " · ")
    }
}

@MainActor @Observable
final class PhoneJobs {
    struct Overview: Decodable {
        let jobs: [PhoneJob]
        let bridgeSeenAt: Date?
    }
    struct Model: Identifiable {
        let id, label: String
        let efforts: [String]
    }
    private(set) var snapshot: Overview?
    private(set) var issue: String?
    private(set) var sending = false
    var jobs: [PhoneJob] { snapshot?.jobs ?? [] }
    var available: Bool { snapshot != nil && issue == nil && !sending }
    @ObservationIgnored var hinted = false
    @ObservationIgnored private var revision = 0

    private func request(_ path: String, body: [String: Any]? = nil) async throws -> Data {
        var req = await Server.request(path)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        req.timeoutInterval = 18
        if let body {
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        let (data, response) = try await URLSession.shared.data(for: req)
        let code = (response as? HTTPURLResponse)?.statusCode ?? 0
        if code == 401 { Server.noteUnauthorized(req) }
        guard (200..<300).contains(code) else {
            struct Problem: Decodable { let error: String }
            let message = try? JSONDecoder().decode(Problem.self, from: data).error
            throw ChatClient.Failure.server(message ?? "Couldn’t reach Jobs (HTTP \(code)).")
        }
        return data
    }

    func watch() async {
        while !Task.isCancelled {
            if !sending { await refresh() }
            // A streaming chat can send many hints a second. Coalesce them,
            // and keep a backstop for requests made while disconnected.
            for tick in 1...15 {
                do { try await Task.sleep(for: .seconds(1)) } catch { return }
                if tick >= 2 && (hinted || (tick >= 5 && jobs.contains(where: \.ongoing))) { break }
            }
        }
    }

    func refresh() async {
        revision += 1
        let stamp = revision
        hinted = false
        do {
            let data = try await request("/api/jobs/overview")
            guard stamp == revision, !Task.isCancelled else { return }
            snapshot = try JSONDecoder.iso.decode(Overview.self, from: data)
            issue = nil
        } catch {
            guard stamp == revision, !Task.isCancelled else { return }
            issue = "Couldn’t refresh jobs. Check your connection and try again."
        }
    }

    /// Send one command, then reconcile even if the response was lost. A
    /// failed command is never replayed against a later job or a new account.
    func send(_ path: String, _ body: [String: Any] = [:]) async throws {
        guard available else { throw ChatClient.Failure.server("Refresh jobs and try again.") }
        sending = true
        revision += 1
        defer { sending = false }
        do { _ = try await request(path, body: body) }
        catch {
            await refresh()
            throw error
        }
        await refresh()
    }

    func models() async throws -> [Model] {
        struct Catalog: Decodable {
            struct Account: Decodable {
                struct Choice: Decodable { let id, label: String; let efforts: [String]? }
                let id, agent, label: String
                let models: [Choice]
            }
            let accounts: [Account]?
        }
        let data = try await request("/api/chat/catalog")
        let accounts = try JSONDecoder().decode(Catalog.self, from: data).accounts ?? []
        let prefs = try JSONValue.parse(await request("/api/prefs"))["prefs"]?["chat.disabledModels"]
        return accounts.flatMap { account in
            let hidden = Set(prefs?[account.id]?.array?.compactMap(\.string) ?? [])
            return account.models.filter { !hidden.contains($0.id) }.map {
                Model(id: "\(account.agent):\(account.id):\($0.id)", label: "\($0.label) · \(account.label)", efforts: $0.efforts ?? [])
            }
        }
    }
}
