import GRDB
import PadData
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// Freeze what was reviewed. Validate it again and record the receipt in the same
/// transaction as the changes. A stale proposal must never overwrite an intervening edit.
struct MacProposal: Identifiable, Sendable {
    let id: String
    let kind: Entity.Kind
    let index: Int
    let change: JSONValue
    let original: Entity?
    var adding: Bool { change.str("kind") == "add" }
    var deleting: Bool { change.str("kind") == "delete" }
    var patch: JSONValue { change["patch"] ?? change["data"] ?? .null }

    static func parse(job: String, files: [JSONValue], cards: [Entity], pages: [Entity]) async throws -> ([MacProposal], [String]) {
        let output = try await MacFileCodec.convert(.object(["op":"review", "files":.array(files),
            "cards":.array(cards.map(MacFileCodec.row)), "sections":.array(pages.map(MacFileCodec.row))]))
        var changes: [MacProposal] = []
        for (key, kind, rows) in [("cards", Entity.Kind.card, cards), ("pages", .section, pages)] {
            let map = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
            var addition = 0
            for (i, change) in (output[key]?.array ?? []).enumerated() {
                let index = Int(change["proposalIndex"]?.int ?? Int64(i))
                let adding = change.str("kind") == "add"
                let target = adding ? "new-\(kind == .card ? index : addition)" : "edit-" + change.rowID
                if adding { addition += 1 }
                changes.append(.init(id: key + "-" + target, kind: kind, index: index, change: change, original: map[change.rowID]))
            }
        }
        var seen = Set<String>()
        var issues = output["problems"]?.array?.compactMap(\.string) ?? []
        let distinct = changes.filter { seen.insert($0.id).inserted }
        if distinct.count != changes.count { issues.append("The same item was proposed twice. Only the first change is shown.") }
        return (distinct, issues)
    }

    static func apply(_ picks: [Self], job: String, notebook: String, parent: String, database: AppDatabase) throws {
        try database.writer.write { db in
            let key = "native.review." + job
            var receipt = try AppDatabase.meta(db, key)?.object ?? [:]
            let now = Int64(Date.now.timeIntervalSince1970 * 1000)
            var order = try AppDatabase.liveSections(db, notebookId: notebook).compactMap { $0.data["order"]?.jsNumber }.max() ?? 0
            for proposal in picks where receipt[proposal.id] == nil {
                var row: Entity
                if proposal.adding {
                    guard let destination = try Entity.fetchOne(db, key: notebook), destination.kind == .notebook, !destination.deleted else {
                        throw MacChatClient.Failure.server("Choose an available notebook for the new items.")
                    }
                    let card = proposal.kind == .card
                    let id = card ? "card-\(job)-\(proposal.index)" : "page-\(job)-\(proposal.id)"
                    if try Entity.fetchOne(db, key: id) != nil { receipt[proposal.id] = .bool(true); continue }
                    var data = proposal.patch
                    data["createdAt"] = .int(now + Int64(proposal.index))
                    if card {
                        data["status"] = "approved"
                        if data["type"] == nil { data["type"] = .string(Cards.clozeNumbers(data.str("front")).isEmpty ? "basic" : "cloze") }
                        if data["back"] == nil { data["back"] = "" }
                    } else {
                        order += 1
                        data["order"] = .double(order)
                    }
                    var section = ""
                    if card, !parent.isEmpty, let page = try Entity.fetchOne(db, key: parent),
                       page.kind == .section, !page.deleted, page.notebookId == notebook { section = parent }
                    row = Entity(id: id, kind: proposal.kind, notebookId: notebook, parentId: section, data: data, hlc: "", deleted: false, dirty: true)
                } else {
                    guard let old = proposal.original, let current = try Entity.fetchOne(db, key: old.id),
                          current.kind == proposal.kind, !current.deleted, current.hlc == old.hlc else {
                        throw MacChatClient.Failure.server("An item changed after review opened. Reload to compare the latest version.")
                    }
                    row = current
                    if row.kind == .section { try AppDatabase.keepRevision(db, id: row.id, now: Double(now)) }
                    if proposal.deleting && row.kind == .card { row.deleted = true }
                    else {
                        for (field, value) in proposal.patch.object ?? [:] { row.data[field] = value }
                        if row.kind == .card, proposal.patch["type"] == nil, !Cards.clozeNumbers(proposal.patch.str("front")).isEmpty {
                            row.data["type"] = "cloze"
                        }
                    }
                }
                row.dirty = true
                row.hlc = database.hlc.now()
                try row.save(db)
                receipt[proposal.id] = .bool(true)
            }
            try AppDatabase.setMeta(db, key, .object(receipt))
        }
    }
}

struct MacReviewSheet: View {
    let app: MacAppModel
    let job: String
    let notebook: String
    let parent: String
    @Binding var busy: Bool
    @State private var changes: [MacProposal] = []
    @State private var files: [JSONValue] = []
    @State private var selected = Set<String>()
    @State private var destination = ""
    @State private var error = ""
    @State private var problems: [String] = []
    @State private var status = ""
    @State private var loading = true
    @State private var confirm = false
    private var picked: [MacProposal] { changes.filter { selected.contains($0.id) } }

    var body: some View {
        VStack(spacing: 8) {
            if !error.isEmpty { PadInlineError(message: error, fixTitle: "Reload") { Task { await load() } }.padding(.horizontal) }
            if loading { ProgressView().frame(maxHeight: .infinity) }
            else {
                List {
                    ForEach(Array(problems.enumerated()), id: \.offset) { _, issue in Text(issue).foregroundStyle(.orange) }
                    if changes.isEmpty { Text(status.isEmpty ? "No unapplied changes." : status).foregroundStyle(.secondary) }
                    ForEach(changes) { proposal in
                        VStack(alignment: .leading, spacing: 8) {
                            Toggle(isOn: Binding(get: { selected.contains(proposal.id) }, set: { on in
                                if on { selected.insert(proposal.id) } else { selected.remove(proposal.id) }
                            })) {
                                Text(proposal.change.str("kind").capitalized + (proposal.kind == .card ? " card" : " page") + "  " + proposal.change.str("title"))
                                    .font(.headline).foregroundStyle(proposal.deleting ? Color.red : .primary)
                            }
                            if let old = proposal.original {
                                Text(app.library.snapshot.notebooks.first { $0.id == old.notebookId }?.title ?? "Notebook").font(.caption)
                                Text("Current").font(.caption).foregroundStyle(.secondary)
                                MacRichTextView(markdown: preview(old.data, proposal))
                            }
                            if !proposal.deleting {
                                Text("Proposed").font(.caption).foregroundStyle(.secondary)
                                var merged = proposal.original?.data ?? .object([:])
                                let _ = proposal.patch.object?.forEach { merged[$0.key] = $0.value }
                                MacRichTextView(markdown: preview(merged, proposal))
                            }
                        }.padding(.vertical, 9)
                    }
                    ForEach(Array(files.enumerated()), id: \.offset) { _, file in
                        Button("Save " + file.str("path") + "…") { save(file) }
                    }
                }
                if changes.contains(where: \.adding) {
                    Picker("Add new items to", selection: $destination) {
                        Text("Choose notebook").tag("")
                        ForEach(app.library.snapshot.notebooks.filter { !$0.onShelf }) { Text($0.title).tag($0.id) }
                    }.padding(.horizontal)
                }
                HStack {
                    Button("Select all") { selected = Set(changes.map(\.id)) }
                    Button("Clear") { selected = [] }
                    Spacer()
                    Button("Apply selected (\(picked.count))") {
                        if picked.contains(where: \.deleting) { confirm = true } else { apply() }
                    }.buttonStyle(.padPrimary).disabled(picked.isEmpty || (picked.contains(where: \.adding) && destination.isEmpty))
                }.padding()
            }
        }
        .task { await load() }
        .alert("Remove \(picked.filter(\.deleting).count) cards and apply the selected changes?", isPresented: $confirm) {
            Button("Cancel", role: .cancel) {}
            Button("Apply changes", role: .destructive, action: apply)
        }
    }

    private func preview(_ d: JSONValue, _ proposal: MacProposal) -> String {
        if proposal.kind == .card {
            return [d.str("front"), d.str("back"), d.str("why"), d.str("sourceQuote"), d["source"]?.str("quote") ?? "", d.str("concept"), d["tags"]?.array?.compactMap(\.string).joined(separator: ", ") ?? ""].filter { !$0.isEmpty }.joined(separator: "\n\n")
        }
        return [d.str("title"), MacNotebookModel.pageText(d), d.str("solution"), proposal.change["fields"]?.array?.compactMap(\.string).joined(separator: ", ") ?? ""].joined(separator: "\n\n")
    }
    private func load() async {
        loading = true
        defer { loading = false }
        error = ""
        destination = notebook
        do {
            guard PDFFiles.validId(job) else { throw MacChatClient.Failure.server("This job link is incomplete.") }
            let response = try await MacChatClient().getJob(id: job)
            let result = response["job"]?["resultFiles"]?.array ?? []
            files = result.filter { !$0.str("path").hasPrefix("visual/") }
            let current = try await app.store.database.writer.read { db in
                let pages = try AppDatabase.liveSections(db, notebookId: notebook)
                return (try MacCardsModel.read(db).cards, pages, try AppDatabase.meta(db, "native.review." + job))
            }
            let (parsed, warnings) = try await MacProposal.parse(job: job, files: result, cards: current.0, pages: current.1)
            changes = parsed.filter { current.2?[$0.id] == nil }
            problems = warnings
            selected = Set(changes.filter { !$0.deleting }.map(\.id))
        } catch { self.error = error.localizedDescription }
    }
    private func apply() {
        do {
            try MacProposal.apply(picked, job: job, notebook: destination, parent: parent, database: app.store.database)
            app.store.sync.requestEditSync()
            changes.removeAll { selected.contains($0.id) }
            selected = []
            status = "Selected changes saved."
            error = ""
        } catch { self.error = error.localizedDescription }
    }
    private func save(_ file: JSONValue) {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (file.str("path") as NSString).lastPathComponent
        guard panel.runModal() == .OK, let url = panel.url else { return }
        do {
            guard let bytes = file["text"]?.string.map({ Data($0.utf8) }) ?? Data(base64Encoded: file.str("base64")) else {
                throw CocoaError(.fileReadCorruptFile)
            }
            try bytes.write(to: url, options: .atomic)
        } catch { self.error = error.localizedDescription }
    }
}
