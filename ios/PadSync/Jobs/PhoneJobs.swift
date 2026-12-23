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
        let position, file, task, model, message, sourceId: String?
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
    let selectedCount: Int?

    var active: Bool { ["uploading", "queued", "running"].contains(status) }
    var ongoing: Bool { active || !subtasks.isEmpty }
    var course: Bool { kind == "pipeline" || kind == "sources" }
    var canDirect: Bool { kind == "pipeline" && ["queued", "running"].contains(status) }
    var writesPages: Bool { kind == "pipeline" && (pipelineStep == nil || pipelineStep == "process" || pipelineStep == "pages") }
    // Requests are rebuilt from today's course settings. Other jobs require
    // their original context, which the overview deliberately omits.
    var retryAction: String? {
        guard status == "error" else { return nil }
        if kind == "sources" { return "scan" }
        if kind == "pipeline", pipelineStep == "process" || (target != nil && pipelineStep == "plan") { return "process" }
        return nil
    }
    var recoveryAdvice: String {
        switch retryAction {
        case "scan": "Check that the folder is available in Sources on your Mac, then retry the scan."
        case "process": selectedCount != nil
            ? "Retry opens your original selection. Review any files that have changed before starting."
            : "Check Sources on your Mac. Retrying uses the files still pending and your current course settings."
        default:
            switch kind {
            case "chat": "Open this conversation and resend the message with its attachments."
            case "pipeline": "Open Sources on your Mac and restart this step with the original selection."
            default: "Open the original notebook and start the task again with its attachments."
            }
        }
    }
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
            default:
                if let selectedCount { selectedCount == 1 ? "Process 1 file" : "Process \(selectedCount) files" }
                else { "Process files" }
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
    var modelName: String? {
        guard kind != "sources", !(status == "uploading" && target != nil) else { return nil }
        if let primary, let name = primary.split(separator: ":", maxSplits: 2).last {
            return Self.displayName(String(name))
        }
        if let value = progress?.model ?? model { return Self.displayName(value) }
        return agent?.capitalized
    }
    var summaryTitle: String {
        if calls != nil || input != nil || outputTokens != nil { return "Model, usage & timing" }
        return modelName == nil ? "Timing" : "Model & timing"
    }

    /// Helpers and older bridges report identifiers. Keep catalog labels and
    /// any login suffix a newer bridge has already supplied.
    static func displayName(_ raw: String) -> String {
        let pieces = raw.components(separatedBy: " · ")
        let id = pieces[0]
        let name: String
        if id.hasPrefix("claude-") {
            name = id.dropFirst(7).split(separator: "-").map { $0.capitalized }.joined(separator: " ")
                .replacingOccurrences(of: #"(\d) (\d)(?= |$)"#, with: "$1.$2", options: .regularExpression)
        } else if id.hasPrefix("gpt-") {
            name = "GPT-" + id.dropFirst(4).split(separator: "-").map { $0.capitalized }.joined(separator: " ")
        } else if id.hasPrefix("gemini-") {
            name = id.split(separator: "-").map { $0.capitalized }.joined(separator: " ")
        } else if ["opus", "sonnet", "haiku", "fable", "claude", "codex", "antigravity"].contains(id) {
            name = id.capitalized
        } else { name = id }
        let logins = pieces.dropFirst().map { ["claude", "codex", "antigravity"].contains($0) ? $0.capitalized : $0 }
        return ([name] + logins).joined(separator: " · ")
    }
}

@MainActor @Observable
final class PhoneJobs {
    struct Overview: Decodable {
        let jobs: [PhoneJob]
        let bridgeSeenAt: Date?
    }
    struct Model: Identifiable {
        let id, model, name, account, login: String
        let efforts: [String]
        var label: String { name + " · " + login }
    }

    /// An explicit override wins over a call that is still finishing. Avoid
    /// checking two different accounts that offer the same model.
    static func selectedID(for job: PhoneJob, in models: [Model]) -> String? {
        if let primary = job.primary { return primary }
        guard let current = job.progress?.model ?? job.model else { return nil }
        let parts = current.components(separatedBy: " · ")
        let matches = models.filter {
            ($0.model == parts[0] || $0.name == parts[0] || PhoneJob.displayName($0.model) == parts[0]) &&
            (parts.count == 1 || $0.account == parts[1] || $0.login == parts[1])
        }
        return matches.count == 1 ? matches[0].id : nil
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

    func activity(id: String, includeFiles: Bool) async throws -> PhoneJobActivity {
        let data = try await request("/api/jobs/\(id)/activity" + (includeFiles ? "?files=1" : ""))
        return try JSONDecoder().decode(PhoneJobActivity.self, from: data)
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
                Model(id: "\(account.agent):\(account.id):\($0.id)", model: $0.id,
                      name: PhoneJob.displayName($0.label), account: account.id, login: account.label, efforts: $0.efforts ?? [])
            }
        }
    }
}
