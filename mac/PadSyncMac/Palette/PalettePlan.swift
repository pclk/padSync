import Foundation
import Observation
import PadModel

/// "File all week 3 notebooks": the Mac's AI reads the library's names, proposes steps from a short
/// list of things ⌘K can do itself, and you approve them. The AI changes nothing: every step runs
/// here, through the same code as the menus, and one Undo takes all of them back.
@MainActor @Observable
final class PalettePlan {
    enum Phase: Equatable {
        /// Says what is sent before anything is.
        case ready
        case asking
        case review
        case failed(String)
    }

    struct Step: Identifiable, Equatable {
        enum Action: Equatable {
            /// `key` names the folder for later steps, before it has an id.
            case folder(key: String, name: String, under: String)
            case notebook(title: String, under: String)
            case move(id: String, to: String)
            case rename(id: String, name: String)
            case delete(id: String)
            case archive(id: String)
            case open(id: String)
            case review(deck: String)
            case command(id: String)
        }
        let id: Int
        let action: Action
        let title: String
        let icon: String
        var on = true
    }

    /// The names the AI saw. A step naming anything else is left out.
    struct Known: Sendable {
        var folders: [String: String] = [:]
        var notebooks: [String: String] = [:]
        var decks: [String: String] = [:]
        var commands: [String: String] = [:]
    }

    let request: String
    let sends: String
    let model: String
    private(set) var phase: Phase = .ready
    var steps: [Step] = []
    var selected = 0
    private(set) var note = ""
    /// Steps that named something that isn't there.
    private(set) var leftOut = 0

    @ObservationIgnored private let known: Known
    @ObservationIgnored private let library: JSONValue
    @ObservationIgnored private let choice: (agent: String, options: [String: JSONValue])
    @ObservationIgnored private let client: MacChatClient
    @ObservationIgnored private let apply: @MainActor ([Step]) -> Void
    @ObservationIgnored private var asking: Task<Void, Never>?
    @ObservationIgnored private var job: String?

    init(request: String, known: Known, library: JSONValue, sends: String, model: String, choice: (agent: String, options: [String: JSONValue]),
         client: MacChatClient = MacChatClient(), apply: @escaping @MainActor ([Step]) -> Void) {
        self.request = request
        self.known = known
        self.library = library
        self.sends = sends
        self.model = model
        self.choice = choice
        self.client = client
        self.apply = apply
    }

    /// Return: ask, then do the steps that are on.
    func advance() {
        switch phase {
        case .ready, .failed: ask()
        case .asking: break
        case .review:
            let chosen = steps.filter(\.on)
            if !chosen.isEmpty { apply(chosen) }
        }
    }

    func move(_ by: Int) {
        guard !steps.isEmpty else { return }
        selected = min(max(selected + by, 0), steps.count - 1)
    }

    func toggle(_ index: Int) {
        guard steps.indices.contains(index) else { return }
        selected = index
        steps[index].on.toggle()
    }

    func cancel() {
        asking?.cancel()
        asking = nil
        guard phase == .asking else { return }
        phase = .ready
        if let job { Task { try? await client.cancelJob(jobId: job) } }
        job = nil
    }

    private func ask() {
        phase = .asking
        asking = Task { [weak self] in
            guard let self else { return }
            do {
                let text = try await self.answer()
                guard !Task.isCancelled else { return }
                let read = Self.read(text, known: self.known)
                self.steps = read.steps
                self.note = read.note
                self.leftOut = read.leftOut
                self.selected = 0
                self.phase = read.steps.isEmpty ? .failed(read.note.isEmpty ? "The AI found nothing to do for that. Try saying it another way." : read.note) : .review
            } catch {
                guard !Task.isCancelled else { return }
                self.phase = .failed(error.localizedDescription)
            }
        }
    }

    private func answer() async throws -> String {
        var options = choice.options
        options["allowEdits"] = .bool(true)
        let made = try await client.createJob(body: .object([
            "kind": "ask", "notebookId": "palette", "agent": .string(choice.agent), "question": .string(Self.prompt(request)), "options": .object(options),
            "files": .array([.object(["path": "library.json", "mime": "application/json", "text": .string(library.serializedString)])]),
        ]))
        guard let id = (made["job"] ?? made)["id"]?.string else { throw MacChatClient.Failure.server("The request wasn't accepted.") }
        job = id
        defer { job = nil }
        let started = Date.now
        while true {
            try await Task.sleep(for: .milliseconds(1200))
            let row = try await client.getJob(id: id)
            let state = row["job"] ?? row
            switch state["status"]?.string {
            case "done":
                let files = state["resultFiles"]?.array ?? []
                if let text = files.first(where: { $0.str("path").hasSuffix("plan.json") })?["text"]?.string { return text }
                // Some models answer with the JSON instead of writing it.
                return state.str("output")
            case "error", "cancelled":
                throw MacChatClient.Failure.server(state.str("error").isEmpty ? "The AI couldn't do that." : state.str("error"))
            default:
                if Date.now.timeIntervalSince(started) > 300 {
                    try? await client.cancelJob(jobId: id)
                    throw MacChatClient.Failure.server("No answer after five minutes. Check that AI on this Mac is running.")
                }
            }
        }
    }

    static func prompt(_ request: String) -> String {
        """
        This is an instruction for my notes app, not a question about my work. Plan the steps that carry it out; the app shows them to me and runs them itself.

        My instruction: \(String(request.prefix(1500)))

        `library.json` lists my folders (`course` is set on courses), notebooks (`in` is a folder's id, "" the top level) and commands, by id. Write `out/plan.json`:
        {"note": "one short sentence, only if I should know something", "steps": [...]}

        Each step is one of:
        {"do":"folder","key":"k1","name":"…","in":"<folder id, key or empty>"}  a new folder; later steps may use its key as a folder id
        {"do":"notebook","name":"…","in":"<folder id, key or empty>"}
        {"do":"move","id":"<notebook or folder id>","to":"<folder id, key or empty>"}
        {"do":"rename","id":"<notebook or folder id>","name":"…"}
        {"do":"archive","id":"<folder id>"}  hides a finished folder and everything in it
        {"do":"delete","id":"<notebook or folder id>"}  only if I asked to delete or remove
        {"do":"open","id":"<notebook id>"}
        {"do":"review","id":"<deck id>"}
        {"do":"command","id":"<command id>"}

        Use only ids from the file. Do no more than I asked. Never rename or move something that is already right. If it can't be done with these steps, leave "steps" empty and say why in "note". Reply with one short line.
        """
    }

    // MARK: Reading the answer

    /// Keeps the steps that make sense for this library. Nothing is guessed: an unknown id drops its step.
    static func read(_ text: String, known: Known) -> (steps: [Step], note: String, leftOut: Int) {
        guard let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end,
              let json = try? JSONValue.parse(Data(text[start...end].utf8)), let raw = json["steps"]?.array else { return ([], "", 0) }
        var folders = known.folders
        folders[""] = "the top level"
        var steps: [Step] = [], leftOut = 0
        func named(_ id: String) -> String? { known.notebooks[id] ?? known.folders[id] }
        for value in raw.prefix(300) {
            let id = value.str("id"), name = String(value.str("name").trimmingCharacters(in: .whitespacesAndNewlines).prefix(200))
            var made: (Step.Action, String, String)?
            switch value.str("do") {
            case "folder":
                let key = value.str("key"), under = value.str("in")
                if !name.isEmpty, let place = folders[under], key.isEmpty || known.folders[key] == nil {
                    made = (.folder(key: key, name: name, under: under), "New folder “\(name)” in \(place)", "folder.badge.plus")
                    if !key.isEmpty { folders[key] = name }
                }
            case "notebook":
                if !name.isEmpty, let place = folders[value.str("in")] { made = (.notebook(title: name, under: value.str("in")), "New notebook “\(name)” in \(place)", "plus") }
            case "move":
                if let what = named(id), let place = folders[value.str("to")], value["to"]?.string != nil, value.str("to") != id {
                    made = (.move(id: id, to: value.str("to")), "Move “\(what)” to \(place)", "folder")
                }
            case "rename":
                if let what = named(id), !name.isEmpty, name != what { made = (.rename(id: id, name: name), "Rename “\(what)” to “\(name)”", "pencil") }
            case "archive":
                if let what = known.folders[id] { made = (.archive(id: id), "Archive “\(what)”", "archivebox") }
            case "delete":
                if let what = named(id) { made = (.delete(id: id), "Delete “\(what)”", "trash") }
            case "open":
                if let what = known.notebooks[id] { made = (.open(id: id), "Open “\(what)”", "arrow.right") }
            case "review":
                if let what = known.decks[id] { made = (.review(deck: id), "Review \(what)", "rectangle.on.rectangle.angled") }
            case "command":
                if let what = known.commands[id] { made = (.command(id: id), what, "command") }
            default: break
            }
            if let made { steps.append(Step(id: steps.count, action: made.0, title: made.1, icon: made.2)) } else { leftOut += 1 }
        }
        return (steps, String(json.str("note").prefix(300)), leftOut)
    }
}

extension PaletteModel {
    /// Opens the step that says what will be sent, before the AI is asked.
    func startPlan(_ request: String) {
        let snapshot = app.library.snapshot, settings = app.settings
        let books = liveBooks.prefix(1500), folders = liveFolders
        var known = PalettePlan.Known()
        for folder in folders { known.folders[folder.id] = folder.name }
        for book in books { known.notebooks[book.id] = book.title }
        for item in decks(everything: true) { known.decks[String(item.id.dropFirst(5))] = item.title }
        let commands = rootItems().filter { $0.step && ($0.id.hasPrefix("go-") || $0.id.hasPrefix("do-")) }
        for item in commands { known.commands[item.id] = item.title }

        let day = DateFormatter()
        day.locale = Locale(identifier: "en_US_POSIX")
        day.dateFormat = "yyyy-MM-dd"
        func date(_ ms: Int64) -> JSONValue { .string(day.string(from: Date(timeIntervalSince1970: Double(ms) / 1000))) }
        let library = JSONValue.object([
            "today": .string(day.string(from: .now)),
            "here": .string(app.currentNotebook?.notebookId ?? app.currentFolderId),
            "selected": .array(app.librarySelection.sorted().map(JSONValue.string)),
            "folders": .array(folders.map { folder in
                var row: [String: JSONValue] = ["id": .string(folder.id), "name": .string(folder.name), "in": .string(folder.folderId ?? "")]
                if let code = folder.courseCode { row["course"] = .string(code) }
                return .object(row)
            }),
            "notebooks": .array(books.map { book in
                .object(["id": .string(book.id), "name": .string(book.title), "in": .string(book.folderId ?? ""), "edited": date(snapshot.edited[book.id] ?? book.createdAt), "pages": .int(Int64(snapshot.pages[book.id] ?? 0))])
            }),
            "decks": .array(known.decks.sorted { $0.key < $1.key }.map { .object(["id": .string($0.key), "name": .string($0.value)]) }),
            "commands": .array(commands.map { .object(["id": .string($0.id), "name": .string($0.title)]) }),
        ])
        let saved = settings.prefs["chat.defaultModel"]
        let agent = saved?["agent"]?.string ?? "claude"
        let options = saved?["options"]?.object ?? [:]
        let label = settings.catalog.first { $0.agent == agent && $0.model == options["model"]?.string }?.label ?? agent.capitalized
        let plan = PalettePlan(request: request, known: known, library: library,
                               sends: "Sends the names of your \(known.notebooks.count) notebooks and \(known.folders.count) folders, not what's in them.", model: label, choice: (agent, options)) { [weak self] steps in
            self?.finish(showing: steps.contains { if case .open = $0.action { true } else if case .review = $0.action { true } else { false } }) { self?.app.carryOut(steps, commands: commands) }
        }
        push(Level(title: "Do with AI", prompt: request, kind: .plan(plan)))
    }
}

extension MacAppModel {
    /// Runs approved steps in order, and offers one Undo for everything that can be undone.
    func carryOut(_ steps: [PalettePlan.Step], commands: [PaletteItem]) {
        var keys: [String: String] = ["": ""], undos: [@MainActor () -> Void] = [], failed = 0, done = 0
        func place(_ id: String) -> String { keys[id] ?? id }
        for step in steps {
            do {
                switch step.action {
                case .folder(let key, let name, let under):
                    let id = try library.createFolder(name: name, parentId: place(under))
                    if !key.isEmpty { keys[key] = id }
                    undos.append { [library] in try? library.setDeleted(id: id, deleted: true) }
                case .notebook(let title, let under):
                    let id = try library.createNotebook(title: title, paper: library.lastPaper(), pages: 1, folderId: place(under))
                    undos.append { [library] in try? library.setDeleted(id: id, deleted: true) }
                case .move(let id, let to):
                    undos.append(try library.put(id, in: place(to)))
                case .rename(let id, let name):
                    guard let item = library.item(id) else { failed += 1; continue }
                    let old = item.name, folder = item.isFolder
                    if folder { try library.renameFolder(id: id, name: name) } else { try library.renameNotebook(id: id, title: name) }
                    undos.append { [library] in if folder { try? library.renameFolder(id: id, name: old) } else { try? library.renameNotebook(id: id, title: old) } }
                case .delete(let id):
                    guard let undo = library.delete([id]) else { failed += 1; continue }
                    undos.append(undo)
                case .archive(let id):
                    guard let undo = setArchived([id], true) else { failed += 1; continue }
                    undos.append(undo)
                case .open(let id): openNotebook(id)
                case .review(let deck): reviewDeck(deck)
                case .command(let id):
                    guard let item = commands.first(where: { $0.id == id }) else { failed += 1; continue }
                    switch item.effect {
                    case .run(let action), .quiet(let action): action()
                    case .stay: failed += 1; continue
                    }
                }
                done += 1
            } catch { failed += 1 }
        }
        let back = undos
        let undo: (@MainActor () -> Void)? = back.isEmpty ? nil : { @MainActor in for undo in back.reversed() { undo() } }
        tell("Did \(done) step\(done == 1 ? "" : "s")" + (failed > 0 ? ". \(failed) couldn't be done" : ""), undo: undo)
    }
}
