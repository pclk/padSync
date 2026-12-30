import Foundation
import Observation
import PadData
import PadModel

/// Native macOS AI Chat view model:
/// - Manages threads, delta-merged streaming turns (`PadModel.ChatTurns`), optimistic outgoing turns,
///   native context bundle assembly (using `QuartzRenderer.renderPNG` without WebKit IPC),
///   model catalog/prefs, sub-agent cancellation, and native `MacDialogueEngine` voice turns.
@MainActor @Observable
final class MacChatModel {
    enum ContextScope: String, CaseIterable, Identifiable {
        case activePage = "This page"
        case above = "Page + above"
        case below = "Page + below"
        case screen = "Screen"
        case selection = "Selection"
        case picked = "Pick pages"
        case wholeNotebook = "Whole notebook"
        case none = "No pages"
        var id: String { rawValue }
        var chip: String { rawValue }
        var wireName: String {
            switch self {
            case .activePage, .above, .below, .screen: "section"
            case .picked: "sections"
            case .selection: "selection"
            case .wholeNotebook: "notebook"
            case .none: "none"
            }
        }
    }

    struct Attachment {
        var files: [JSONValue] = []
        var label = "No context"
        var ids: [String] = []
        var scope = "none"
        var allowEdits = false

        var tokens: Int64?
        var bytes: Int {
            files.reduce(0) { $0 + JSJSON.fileBytes(text: $1["text"]?.string, base64: $1["base64"]?.string) }
        }

        func metadata(extraBytes: Int = 0) throws -> JSONValue {
            let size = bytes
            guard size + extraBytes <= AskBundles.maxBytes, files.count + (extraBytes > 0 ? 1 : 0) <= AskBundles.maxFiles, ids.count <= 2000 else {
                throw MacChatClient.Failure.server("Context is too large. Pick fewer pages or turn off page images.")
            }
            return .object([
                "scope": .string(scope), "sectionIds": .array(ids.map(JSONValue.string)),
                "label": .string(String(label.prefix(240))), "bytes": .int(Int64(size)),
                "tokens": .int(tokens ?? Int64((size + 3) / 4))
            ])
        }
    }

    struct OutgoingTurn: Equatable, Sendable {
        let question: String
        var stage: String
        let startedAt: Date
    }

    struct ThreadRow: Identifiable, Equatable, Sendable {
        let id: String
        let title: String
        let agent: String
        let model: String?
        let pinned: Bool
        let archived: Bool
        let updatedAt: String
        let notebookId: String?
        let raw: JSONValue

        init?(json: JSONValue) {
            guard let id = json["id"]?.string else { return nil }
            self.id = id
            let rawTitle = json["title"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            self.title = rawTitle.isEmpty ? "New chat" : rawTitle
            self.agent = json["agent"]?.string ?? "claude"
            self.model = json["options"]?["model"]?.string
            self.pinned = json["pinned"]?.bool ?? false
            self.archived = json["archived"]?.bool ?? false
            self.updatedAt = json["updatedAt"]?.string ?? ""
            self.notebookId = json["notebookId"]?.string
            self.raw = json
        }
    }

    struct CatalogChoice: Identifiable, Equatable, Sendable {
        let id: String
        let agent: String
        let model: String
        let label: String
        var account: String = ""
        var efforts: [String] = []
        var more = false
        /// The model's own name, and which login it uses where an agent has several: "Opus 5.6" and "Work".
        var name = ""
        var login = ""
        var isWork: Bool { account == "work" || account.hasSuffix("_work") }

        var fullRange: JSONValue {
            .object(["min": .string(efforts.first ?? "low"), "max": .string(efforts.last ?? "ultra")])
        }

        var options: [String: JSONValue] {
            var result: [String: JSONValue] = [:]
            if !model.isEmpty { result["model"] = .string(model) }
            if !account.isEmpty && account != "claude" { result["account"] = .string(account) }
            return result
        }

        static func choices(_ catalog: JSONValue, disabled: JSONValue?) -> [Self] {
            var choices: [Self] = []
            let accounts = catalog["accounts"]?.array ?? []
            for acc in accounts {
                guard let agent = acc["agent"]?.string else { continue }
                let account = acc["id"]?.string ?? agent
                let hidden = disabled?[account]?.array ?? []
                let owner = acc["label"]?.string ?? agent.capitalized
                let several = accounts.filter { $0["agent"]?.string == agent }.count > 1
                let login = several ? owner.components(separatedBy: " · ").dropFirst().last ?? "" : ""
                for m in acc["models"]?.array ?? [] {
                    guard let mid = m["id"]?.string ?? m.string, !hidden.contains(.string(mid)) else { continue }
                    let id = "\(account):\(mid)"
                    guard !choices.contains(where: { $0.id == id }) else { continue }
                    let name = m["label"]?.string ?? mid
                    let order = ["low", "medium", "high", "xhigh", "max", "ultra"]
                    let efforts = order.filter { m["efforts"]?.array?.contains(.string($0)) == true }
                    choices.append(Self(id: id, agent: agent, model: mid, label: owner + " · " + name, account: account,
                                        efforts: efforts, more: m["more"]?.bool == true, name: name, login: login))
                }
            }
            return choices
        }
    }

    let scopeId: String
    private(set) var threads: [ThreadRow] = []
    private(set) var selectedThreadId: String?
    private(set) var turns: [JSONValue] = []
    private(set) var outgoing: OutgoingTurn?
    private(set) var catalog: [CatalogChoice] = [
        CatalogChoice(id: "claude:default", agent: "claude", model: "", label: "Claude (default)"),
        CatalogChoice(id: "codex:default", agent: "codex", model: "", label: "Codex (default)"),
    ]
    private(set) var loadingThreads = false
    var error: String?
    func dismissError() { error = nil }
    private(set) var statusBanner: String?
    /// After "Start new chat from here": the chat it came from, for a link back (L-243).
    private(set) var branchedFrom: (id: String, title: String)?

    var attachments: [JSONValue] = []
    private(set) var prices: [String: JSONValue] = [:]
    var openCitation: ((JSONValue) -> Void)?
    var draft: String = ""
    var focusRequested = false
    var searchQuery: String = ""
    var showAllThreads: Bool = false
    var contextScope: ContextScope = .activePage
    var selectedAgent: String = "claude"
    var selectedModel: String = ""
    var selectedAccount = ""
    var selectedEffort: String?

    var selectedOptions: [String: JSONValue] {
        var options = CatalogChoice(id: "", agent: selectedAgent, model: selectedModel, label: "", account: selectedAccount).options
        if let selectedEffort { options["effort"] = .string(selectedEffort) }
        return options
    }

    let dialogue = MacDialogueEngine()

    /// Keep the Markdown rule in the stored reply for older readers. Only dual-output
    /// turns use it as a boundary, including when it arrives across several frames.
    static func dialogueParts(_ turn: JSONValue) -> (spoken: String, reference: String?) {
        let text = MacReply(turn["output"]?.string ?? "").text
        guard turn["options"]?["dialogueVisual"]?.bool == true else { return (text, nil) }
        guard let rule = text.range(of: #"\n[ \t]*---[ \t]*(?:\r?\n|$)"#, options: .regularExpression) else {
            return (text.replacingOccurrences(of: #"\n[ \t]*-{1,2}$"#, with: "", options: .regularExpression), nil)
        }
        return (String(text[..<rule.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines),
                String(text[rule.upperBound...]).trimmingCharacters(in: .whitespacesAndNewlines))
    }

    @ObservationIgnored private var voiceSend: Task<Void, Never>?
    @ObservationIgnored private var spokenJob: String?
    @ObservationIgnored var onToggleDialogue: ((Bool) -> Void)?

    func toggleDialogue() {
        voiceSend?.cancel()
        dialogue.toggle()
        spokenJob = nil
        onToggleDialogue?(dialogue.active)
    }

    func stopDialogue() {
        voiceSend?.cancel()
        spokenJob = nil
        dialogue.stop()
    }

    func interruptDialogue() {
        spokenJob = nil
        dialogue.resumeListening()
    }

    /// Optional closure that supplies native notebook/source context files when sending a turn.
    @ObservationIgnored var sourceCommand: ((String) async throws -> Void)?
    @ObservationIgnored var contextProvider: ((ContextScope) async throws -> Attachment)?
    @ObservationIgnored let client: MacChatClient
    @ObservationIgnored private var sinceRev: Int?
    @ObservationIgnored private var since: String?
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var active = false

    init(scopeId: String, client: MacChatClient = MacChatClient()) {
        self.scopeId = scopeId
        self.client = client
        dialogue.onUtteranceRecorded = { [weak self] wav in
            self?.voiceSend = Task { @MainActor [weak self] in
                guard let self, self.dialogue.active else { return }
                await self.sendVoiceUtterance(wav)
            }
        }
    }

    deinit {
        pollTask?.cancel()
    }

    var isStreaming: Bool {
        turns.contains { t in
            let s = t["status"]?.string ?? ""
            return s == "queued" || s == "running" || s == "uploading"
        }
    }

    var selectedThread: ThreadRow? {
        threads.first { $0.id == selectedThreadId }
    }

    func start() {
        guard !active else { return }
        active = true
        let catalogLoad = Task { await loadCatalogAndPrefs() }
        self.catalogLoad = catalogLoad
        Task {
            async let pricing = try? client.json("/api/chat/pricing")
            async let threadsTask: Void = refreshThreads(selectFirstIfNeeded: true)
            _ = await (catalogLoad.value, threadsTask)
            startPolling()
            prices = await pricing?["prices"]?.object ?? [:]
        }
    }

    func stop() {
        active = false
        pollTask?.cancel()
        pollTask = nil
        if dialogue.active { onToggleDialogue?(false) }
        stopDialogue()
    }

    /// Called immediately when `MacStore.socket` receives a `{t: "chat"}` or `{t: "job"}` hint.
    func handleRoomHint(_ msg: [String: Any]) {
        guard active else { return }
        if let tid = msg["threadId"] as? String, tid == selectedThreadId {
            if let delta = msg["delta"], applyStreamDelta(JSONValue(any: delta)) { return }
            Task { await refreshSelectedThread() }
        } else if (msg["t"] as? String) == "chat" {
            Task {
                await refreshSelectedThread()
                await refreshThreads(selectFirstIfNeeded: false)
            }
        }
    }

    /// Room frames contain just the two text streams. Keep the question, attachments and
    /// other metadata from the poll. A gap or a new job needs the authoritative turn.
    func applyStreamDelta(_ delta: JSONValue) -> Bool {
        guard let job = delta["jobId"]?.string, let number = delta["turn"],
              let old = turns.first(where: { $0["turn"] == number && $0["jobId"]?.string == job }),
              case .object(var next) = old, let rev = delta["rev"]?.jsNumber else { return false }
        if let known = old["rev"]?.jsNumber, known >= rev { return true }
        // Completion carries extra fields (files, trace, errors) only available on fetch.
        guard delta["status"]?.string == "running" else { return false }
        for key in ["output", "thinking"] {
            guard let offset = delta[key]?["offset"]?.jsNumber, offset >= 0,
                  offset <= Double(old[key]?.string?.unicodeScalars.count ?? 0),
                  let text = delta[key]?["text"]?.string, let revision = delta[key + "Rev"],
                  offset == 0 || (old[key + "Rev"]?.jsNumber ?? 0) == revision.jsNumber else { return false }
            next[key] = .string(text)
            next[key + "Offset"] = delta[key]?["offset"]
            next[key + "Rev"] = revision
        }
        for key in ["rev", "updatedAt", "status"] { next[key] = delta[key] }
        turns = ChatTurns.merge(turns, [.object(next)])
        updateSpeech()
        return true
    }

    // MARK: - Threads & Catalog

    @ObservationIgnored private var choicesLoaded = false
    @ObservationIgnored private var catalogLoad: Task<Void, Never>?
    @ObservationIgnored private var claudePick: Task<Void, Never>?
    private enum ModelSource { case saved, usage, manual }
    @ObservationIgnored private var modelSource = ModelSource.saved

    /// Only the implicit Claude fallback is quota-based. A saved model (including a specific
    /// Claude login) or a manual choice takes precedence, even if it arrives during the lookup.
    func beginNotebookDraft() {
        guard draft.isEmpty, modelSource != .manual, outgoing == nil else { return }
        start()
        claudePick?.cancel()
        claudePick = Task { [catalogLoad] in
            await catalogLoad?.value
            guard !Task.isCancelled, choicesLoaded, defaultModel?.object == nil else { return }
            let usage = try? await client.json("/api/chat/usage", timeout: 3)
            guard !Task.isCancelled, defaultModel?.object == nil, let choice = bestClaude(usage) else { return }
            applyChoice(choice)
            modelSource = .usage
        }
    }

    /// As in bridge/usage-windows.ts, the fullest applicable window limits a model.
    /// Prefer a measured login over an unknown one, then keep the current model on ties.
    private func bestClaude(_ usage: JSONValue?, now: Date = .now) -> CatalogChoice? {
        let accounts = usage?["accounts"]?.array ?? []
        let nowMS = now.timeIntervalSince1970 * 1000
        var best: CatalogChoice?
        var bestScore = (-2.0, 0, 0)
        for choice in catalog where choice.agent == "claude" {
            let reading = accounts.first { $0["agent"]?.string == "claude" && $0["account"]?.string == choice.account }
            let windows = reading?["windows"]?.array ?? []
            func active(_ window: JSONValue) -> Bool { (window["resetsAt"]?.jsNumber ?? .infinity) > nowMS }
            if reading?["limited"]?.bool == true {
                let full = windows.filter { ($0["usedPercent"]?.jsNumber ?? 0) >= 98 }
                if windows.isEmpty || (full.isEmpty ? windows : full).contains(where: active) { continue }
            }
            let peak = windows.compactMap { window -> Double? in
                guard active(window) else { return nil }
                let id = window["id"]?.string ?? ""
                for family in ["opus", "sonnet"] where id.hasSuffix("_" + family) {
                    if !choice.model.lowercased().contains(family) { return nil }
                }
                return window["usedPercent"]?.jsNumber
            }.max()
            if let peak, peak >= 98 { continue }
            let same = selectedAgent == choice.agent && selectedModel == choice.model
            let score = (peak.map { 100 - $0 } ?? -1, same ? (choice.account == selectedAccount ? 2 : 1) : 0, choice.more ? 0 : 1)
            if score > bestScore { best = choice; bestScore = score }
        }
        return best
    }

    func loadCatalogAndPrefs() async {
        async let prefsReq = try? client.getPrefs()
        async let catReq = try? client.getCatalog()
        let (prefsResp, cat) = await (prefsReq, catReq)
        let prefs = prefsResp?["prefs"]
        if let cat {
            let choices = CatalogChoice.choices(cat, disabled: prefs?["chat.disabledModels"])
            if cat["accounts"]?.array?.contains(where: { $0["models"]?.array?.isEmpty == false }) == true { catalog = choices }
        }
        if let prefs {
            applyDefault(prefs["chat.defaultModel"])
            choicesLoaded = true
        }
    }

    func applySettings(_ settings: MacSettingsModel) {
        if !settings.allModels.isEmpty { catalog = settings.catalog }
        guard settings.prefsLoaded || settings.prefs["chat.defaultModel"] != nil else { return }
        choicesLoaded = true
        applyDefault(settings.prefs["chat.defaultModel"])
    }

    private var defaultModel: JSONValue?

    var modelChoice: JSONValue {
        .object(["agent": .string(selectedAgent), "options": .object(selectedOptions)])
    }

    var isDefaultModel: Bool {
        guard let def = defaultModel?.object else { return false }
        let options = def["options"]
        return def["agent"]?.string == selectedAgent
            && (options?["model"]?.string ?? "") == selectedModel
            && (options?["account"]?.string ?? selectedAgent) == (selectedAccount.isEmpty ? selectedAgent : selectedAccount)
            && options?["effort"]?.string == selectedEffort
    }

    /// The model for the next message. Kept when the saved default arrives a moment later.
    func choose(_ choice: CatalogChoice) {
        claudePick?.cancel()
        claudePick = nil
        modelSource = .manual
        applyChoice(choice)
    }

    private func applyChoice(_ choice: CatalogChoice) {
        selectedAgent = choice.agent
        selectedModel = choice.model
        selectedAccount = choice.account
        if let effort = selectedEffort, !choice.efforts.contains(effort) { selectedEffort = nil }
    }

    private func applyDefault(_ value: JSONValue?) {
        defaultModel = value
        guard modelSource != .manual else { return }
        modelSource = .saved
        if let def = value?.object {
            selectedAgent = def["agent"]?.string ?? "claude"
            selectedModel = def["options"]?["model"]?.string ?? ""
            selectedAccount = def["options"]?["account"]?.string ?? selectedAgent
            selectedEffort = def["options"]?["effort"]?.string
        } else {
            selectedAgent = "claude"
            selectedAccount = "claude"
            selectedModel = ""
            selectedEffort = nil
        }
    }

    /// The Worker otherwise uses the provider that created this thread, even if the picker
    /// now shows a different model and login. Send the three together for this turn only.
    private func turnOptions() async throws -> [String: JSONValue] {
        if modelSource != .manual, !choicesLoaded {
            await catalogLoad?.value
            if !choicesLoaded { await loadCatalogAndPrefs() }
            guard choicesLoaded || modelSource == .manual else {
                throw MacChatClient.Failure.server("Couldn’t load your chat default. Choose a model or try again.")
            }
        }
        await claudePick?.value
        var options = selectedOptions
        if modelSource != .saved || defaultModel?.object != nil { options["pinnedAgent"] = .string(selectedAgent) }
        return options
    }

    func refreshThreads(selectFirstIfNeeded: Bool = false) async {
        loadingThreads = true
        defer { loadingThreads = false }
        do {
            let raw = try await client.listThreads(
                notebookId: showAllThreads ? nil : scopeId,
                query: searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : searchQuery
            )
            let rows = raw.compactMap(ThreadRow.init(json:))
            threads = rows
            error = nil
            if selectFirstIfNeeded, !wantsNewThread, selectedThreadId == nil, let first = rows.first {
                await selectThread(first.id)
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    func selectThread(_ id: String?) async {
        if id != nil { wantsNewThread = false }
        guard id != selectedThreadId else { return }
        branchedFrom = nil
        selectedThreadId = id
        turns = []
        sinceRev = nil
        since = nil
        spokenJob = nil
        voiceSend?.cancel()
        if dialogue.active && (dialogue.phase == .thinking || dialogue.phase == .speaking) {
            dialogue.resumeListening()
        } else { dialogue.resetTurnSpeech() }
        if id != nil {
            await refreshSelectedThread(full: true)
        }
    }

    /// Shows the chat another device just asked in, so its reply streams here. A question being
    /// sent from this Mac goes first: changing chats under it would put it back in the box unsent.
    /// The draft stays. False if the wait was cancelled before anything changed.
    func showAsked(in id: String) async -> Bool {
        while outgoing != nil {
            do { try await Task.sleep(for: .milliseconds(100)) } catch { return false }
        }
        if id == selectedThreadId { await refreshSelectedThread() } else { await selectThread(id) }
        // A chat the iPad made isn't in the list yet, and the header takes its name from there.
        if selectedThread == nil { await refreshThreads() }
        return true
    }

    /// New chat before the panel has loaded: it then shows the new one, not the newest.
    @ObservationIgnored private var wantsNewThread = false

    func startNewThread() {
        wantsNewThread = true
        claudePick?.cancel()
        claudePick = nil
        modelSource = .saved
        applyDefault(defaultModel)
        branchedFrom = nil
        selectedThreadId = nil
        turns = []
        sinceRev = nil
        since = nil
        spokenJob = nil
        voiceSend?.cancel()
        if dialogue.active && (dialogue.phase == .thinking || dialogue.phase == .speaking) {
            dialogue.resumeListening()
        } else { dialogue.resetTurnSpeech() }
    }

    func refreshSelectedThread(full: Bool = false) async {
        guard let tid = selectedThreadId else { return }
        do {
            let res = try await client.getThread(
                id: tid,
                sinceRev: full || turns.isEmpty ? nil : sinceRev,
                since: full || turns.isEmpty ? nil : since,
                from: full || turns.isEmpty ? nil : ChatTurns.pollCursor(turns)
            )
            guard tid == selectedThreadId else { return }
            let incoming = res["turns"]?.array ?? []
            // A full answer replaces what's shown in one go: emptied first, the chat would lose your place in it.
            let merged = ChatTurns.merge(full ? [] : turns, incoming)
            let rejected = incoming.contains { t in
                guard (t["outputOffset"]?.jsNumber ?? 0) > 0,
                      let m = merged.first(where: { $0["turn"] == t["turn"] }) else { return false }
                if let a = m["rev"]?.jsNumber, let b = t["rev"]?.jsNumber { return a < b }
                return (m["updatedAt"]?.string ?? "") < (t["updatedAt"]?.string ?? "")
            }
            if rejected && !full {
                sinceRev = nil
                since = nil
                await refreshSelectedThread(full: true)
                return
            }
            turns = merged
            sinceRev = res["rev"]?.jsNumber.map { Int($0) }
            since = res["now"]?.string
            error = nil

            updateSpeech()
        } catch {
            self.error = error.localizedDescription
        }
    }

    private func updateSpeech() {
        if dialogue.active, let spokenJob, let last = turns.last(where: { $0["jobId"]?.string == spokenJob }) {
            let parts = Self.dialogueParts(last)
            let status = last["status"]?.string ?? ""
            let done = parts.reference != nil || !["queued", "running", "uploading"].contains(status)
            dialogue.speakIncremental(replyText: parts.spoken, finished: done)
            if done {
                self.spokenJob = nil
                if dialogue.phase == .thinking { dialogue.resumeListening() }
            }
        }
    }

    // MARK: - Sending & Actions

    func stopHelper(job: String, task: String) async {
        do {
            try await client.cancelSubtask(jobId: job, subtaskId: task)
            await refreshSelectedThread(full: true)
        } catch { self.error = error.localizedDescription }
    }

    func editQuestion(_ question: String, turn: Int) async {
        guard let id = selectedThreadId, let path = id.addingPercentEncoding(withAllowedCharacters: .alphanumerics) else { return }
        do {
            let data = try await client.json("/api/chat/threads/\(path)/turns/\(turn)/edit",
                                             method: "POST", body: .object(["question": .string(question)]))
            guard id == selectedThreadId, let next = data["thread"]?["id"]?.string else { return }
            async let listRefresh: Void = refreshThreads()
            await selectThread(next)
            await listRefresh
        } catch { self.error = error.localizedDescription }
    }

    /// Asks one question in a new chat (⌘K). A draft being written stays in the box.
    func ask(_ question: String) async {
        guard outgoing == nil else { return error = "Wait for the last question to be sent, then ask again." }
        if !choicesLoaded { await loadCatalogAndPrefs() }
        let picked = modelSource == .manual, choice = (selectedAgent, selectedModel, selectedAccount, selectedEffort)
        startNewThread()
        if picked {
            (selectedAgent, selectedModel, selectedAccount, selectedEffort) = choice
            modelSource = .manual
        }
        let kept = draft
        draft = question
        await send()
        // A failed send puts the question back in the box; keep both then.
        draft = draft.isEmpty ? kept : kept.isEmpty ? draft : draft + "\n" + kept
    }

    func send() async {
        guard outgoing == nil else { return }
        let files = attachments
        let conversation = selectedThreadId
        let question = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !question.isEmpty else { return }
        if let sourceCommand, question.range(of: #"^/(pause|resume|next|skip|direct|repair|create|revise|rewrite)(?:\s|$)"#, options: [.regularExpression, .caseInsensitive]) != nil {
            do {
                try await sourceCommand(question)
                if draft.trimmingCharacters(in: .whitespacesAndNewlines) == question { draft = "" }
                error = nil
            } catch { self.error = error.localizedDescription }
            return
        }
        draft = ""
        error = nil
        outgoing = OutgoingTurn(question: question, stage: "Preparing context…", startedAt: .now)

        do {
            var bundle = try await contextProvider?(contextScope) ?? Attachment()
            var turnOptions = try await turnOptions()
            guard conversation == selectedThreadId else { throw MacChatClient.Failure.server("The conversation changed. Check the draft and send again.") }
            bundle.files += files
            let ctx = try bundle.metadata()
            let agent = selectedAgent, options = selectedOptions
            turnOptions["allowEdits"] = .bool(bundle.allowEdits)
            let tid: String
            if let existing = selectedThreadId {
                tid = existing
            } else {
                outgoing?.stage = "Creating chat…"
                let created = try await client.createThread(notebookId: scopeId, agent: agent, options: options)
                guard let newId = created["id"]?.string else {
                    throw MacChatClient.Failure.server("Server did not return a thread id.")
                }
                tid = newId
                selectedThreadId = newId
                // Refresh thread list concurrently instead of blocking the first turn submission on an extra HTTP RTT.
                Task { [weak self] in await self?.refreshThreads(selectFirstIfNeeded: false) }
            }

            outgoing?.stage = "Sending…"
            let turn = try await client.sendTurn(threadId: tid, question: question, files: bundle.files,
                context: ctx, options: turnOptions)
            attachments.removeAll { files.contains($0) }
            guard selectedThreadId == tid else { outgoing = nil; return }
            if dialogue.active { spokenJob = turn["jobId"]?.string }
            outgoing = nil
            turns = ChatTurns.merge(turns, [turn])
            await refreshSelectedThread()
        } catch {
            outgoing = nil
            draft = draft.isEmpty ? question : question + "\n" + draft
            self.error = error.localizedDescription
        }
    }

    private func prepareContext() async throws -> Attachment {
        guard contextScope != .none, let contextProvider else { return Attachment() }
        return try await contextProvider(contextScope)
    }

    func sendVoiceUtterance(_ wavData: Data) async {
        outgoing = OutgoingTurn(question: "Spoken turn", stage: "Transcribing on this Mac…", startedAt: .now)
        do {
            async let page = prepareContext()
            #if DEBUG
            dialogue.benchmarkMark?("transcribing")
            #endif
            let text = try await dialogue.microphone.transcribe(wavData)
            #if DEBUG
            dialogue.benchmarkMark?("transcribed")
            #endif
            let bundle = try await page
            let metadata = try bundle.metadata()
            var options = try await turnOptions()
            try Task.checkCancellation()
            outgoing = OutgoingTurn(question: text, stage: "Sending…", startedAt: .now)
            let tid: String
            if let existing = selectedThreadId {
                tid = existing
            } else {
                let created = try await client.createThread(notebookId: scopeId, agent: selectedAgent, options: selectedOptions)
                guard let newId = created["id"]?.string else { throw MacChatClient.Failure.server("Missing thread id") }
                try Task.checkCancellation()
                tid = newId
                selectedThreadId = newId
            }
            options["dialogue"] = .bool(true)
            options["dialogueVisual"] = .bool(true)
            options["allowEdits"] = .bool(bundle.allowEdits)
            let turn = try await client.sendTurn(
                threadId: tid,
                question: String(text.prefix(4000)),
                files: bundle.files,
                context: metadata,
                options: options
            )
            try Task.checkCancellation()
            if dialogue.active { spokenJob = turn["jobId"]?.string }
            outgoing = nil
            turns = ChatTurns.merge(turns, [turn])
            await refreshSelectedThread()
        } catch {
            outgoing = nil
            guard !Task.isCancelled else { return }
            dialogue.resumeListening()
            self.error = error.localizedDescription
        }
    }

    func stopActiveTurn() async {
        guard let running = turns.last(where: {
            let s = $0["status"]?.string ?? ""
            return s == "queued" || s == "running" || s == "uploading"
        }), let jobId = running["jobId"]?.string else { return }
        try? await client.cancelJob(jobId: jobId)
        await refreshSelectedThread()
    }

    func regenerate(turnNumber: Int) async {
        guard let tid = selectedThreadId else { return }
        do {
            let updated = try await client.regenerateTurn(threadId: tid, turn: turnNumber)
            turns = ChatTurns.merge(turns, [updated])
            await refreshSelectedThread()
        } catch {
            self.error = error.localizedDescription
        }
    }

    func fork(uptoTurn: Int) async {
        guard let tid = selectedThreadId else { return }
        do {
            let origin = (id: tid, title: selectedThread?.title ?? "the original chat")
            let forked = try await client.forkThread(threadId: tid, uptoTurn: uptoTurn)
            if let newId = forked["id"]?.string {
                await refreshThreads(selectFirstIfNeeded: false)
                await selectThread(newId)
                branchedFrom = origin
            }
        } catch {
            self.error = error.localizedDescription
        }
    }

    func togglePinSelected() async {
        guard let t = selectedThread else { return }
        _ = try? await client.updateThread(id: t.id, patch: ["pinned": .bool(!t.pinned)])
        await refreshThreads(selectFirstIfNeeded: false)
    }

    func deleteSelectedThread() async {
        guard let tid = selectedThreadId else { return }
        try? await client.deleteThread(id: tid)
        selectedThreadId = nil
        wantsNewThread = false
        turns = []
        await refreshThreads(selectFirstIfNeeded: true)
    }

    func exportTranscriptMarkdown() -> String {
        var lines: [String] = []
        if let title = selectedThread?.title { lines.append("# \(title)\n") }
        for t in turns {
            let q = t["question"]?.string ?? ""
            let a = MacReply(t["output"]?.string ?? "").text
            if !q.isEmpty { lines.append("## You\n\n\(q)\n") }
            if !a.isEmpty { lines.append("## Assistant\n\n\(a)\n") }
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - Polling backstop

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.active else { break }
                let delay: Duration = self.isStreaming ? .milliseconds(1100) : .seconds(12)
                try? await Task.sleep(for: delay)
                guard !Task.isCancelled, self.active else { break }
                if self.selectedThreadId != nil {
                    await self.refreshSelectedThread()
                }
            }
        }
    }
}
