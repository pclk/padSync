import SwiftUI
import PadModel

/// The same selection the course job owner will freeze for the next update.
struct SourceInspectionData: Decodable {
    struct Choice: Decodable {
        let week: Int?
        let role, pages: String?
        func edit(id: String, fingerprint: String, week: Int?, role: String? = nil, pages: String? = nil) -> [String: Any] {
            var setting = [String: Any]()
            if let n = week ?? self.week, n >= 0 { setting["week"] = n }
            if let value = role ?? self.role, !value.isEmpty { setting["role"] = value }
            if let value = pages ?? self.pages, !value.isEmpty { setting["pages"] = value }
            return ["id": id, "fingerprint": fingerprint, "choice": setting]
        }
    }
    struct Row: Decodable, Identifiable {
        let id, path, fingerprint, reason: String
        let size: Int64
        let week, inferred: Int
        let assignment: String?
        let choice: Choice
        let warnings: [String]
        let pdf, duplicate: Bool
        /// Matched to every week it covers: no week to choose.
        var textbook: Bool?
        /// The reader has no approved topics it can use for this file.
        var needsTopics: Bool?
        var key: String { id + fingerprint + (choice.pages ?? "") }
        var included: Bool { reason.isEmpty }
        func edit(week: Int? = nil, role: String? = nil, pages: String? = nil) -> [String: Any] {
            choice.edit(id: id, fingerprint: fingerprint, week: week, role: role, pages: pages)
        }
    }
    let mode, label: String
    let week, count: Int
    let lectures: Bool
    let lectureGroup: Int?
    let groups: [Int]?
    struct Quality: Decodable {
        let key, label: String
        let enabled: Bool
    }
    let teaching: String?
    let reservePercent: Int?
    let requireAll: Bool?
    let handwriting, inkDetail: String?
    let inkRetries, inkBudget: Int?
    let quality: [Quality]?
    let choices: [String: Bool]?
    let autoAssign, ready: Bool?
    let candidates: Int?
    let available: [Int]
    let rows: [Row]
    struct RunFile: Decodable, Identifiable {
        let id, reason: String
        let week: Int
        let pages: String?
        var canAssign: Bool?
        var assignment: String?
        var choice: Choice?
    }
    var runFiles: [RunFile]?
    /// Files a direct run refuses, by id, with why (`refusedFiles` in src/lib/source-plan.ts).
    var refused: [String: String]?
}

struct MacScopePicker: View {
    let data: SourceInspectionData
    let change: ([String: Any]) -> Void
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 5) {
                ForEach(["all", "only", "through"], id: \.self) { mode in
                    let selected = data.mode == mode
                    Button {
                        let week = data.available.contains(data.week) ? data.week : (data.available.first ?? 1)
                        change(["mode": mode, "week": week])
                    } label: {
                        Text(mode == "all" ? "All weeks" : mode.capitalized).frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.pad(selected ? .primary : .secondary))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .disabled(mode != "all" && data.available.isEmpty)
                }
            }.accessibilityElement(children: .contain).accessibilityLabel("Weeks to update")
            if data.mode != "all" {
                PadDropdown(items: data.available.map { week in
                    PadDropdownItem(id: String(week), title: "Week \(week)", selected: week == data.week) {
                        change(["week": week])
                    }
                }) {
                    HStack {
                        Text("Week \(data.week)")
                        Spacer()
                        Image(systemName: "chevron.up.chevron.down")
                    }.font(Pad.smMedium).padding(.horizontal, 12).frame(height: 38)
                        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Pad.borderStrong))
                }.accessibilityLabel("Teaching week, Week \(data.week)")
            }
        }.frame(maxWidth: 300)
    }
}

struct MacSourceInspection: View {
    let data: SourceInspectionData
    let model: MacSourcesModel
    let web: WebController
    let course: String
    let busy: Bool
    let error: String?
    let change: ([String: Any]) -> Void
    let assign: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""
    @State private var filter = "All"
    @State private var results = [String: Check]()
    @State private var errors = [String: String]()
    @State private var showing = ""
    @State private var checking = ""
    @State private var checkTask: Task<Void, Never>?
    @State private var pageTarget: SourceInspectionData.Row?
    @State private var pages = ""

    private struct Check: Decodable {
        let sample, fresh, sparse, ocr, broken: Int
        let summary, excerpt, image: String
        let soft: Bool
        let textHash: String?
        var warning: Bool { soft || sparse + ocr + broken > 0 }
    }
    private var pdfs: [SourceInspectionData.Row] { data.rows.filter { $0.included && $0.pdf } }
    private var matchingText: [String: String] {
        var seen = [String: String]()
        var matches = [String: String]()
        for row in data.rows {
            guard let hash = results[row.key]?.textHash else { continue }
            if let name = seen[hash] { matches[row.key] = name } else { seen[hash] = row.path }
        }
        return matches
    }
    private var rows: [SourceInspectionData.Row] {
        let similar = matchingText
        return data.rows.filter { row in
            guard search.isEmpty || row.path.localizedCaseInsensitiveContains(search) else { return false }
            switch filter {
            case "Included": return row.included
            case "Waiting": return !row.included
            case "Unassigned": return row.week == 0
            case "AI assigned": return row.assignment != nil && row.week > 0
            case "Warnings": return !row.warnings.isEmpty || errors[row.key] != nil || results[row.key]?.warning == true || similar[row.key] != nil
            default: return true
            }
        }.sorted { a, b in
            if a.included != b.included { return a.included }
            let x = results[a.key]?.fresh ?? 0, y = results[b.key]?.fresh ?? 0
            return x == y ? a.size > b.size : x > y
        }
    }

    var body: some View {
        let matches = matchingText
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text("Inspect sources").font(.title2.weight(.semibold))
                Spacer()
                Text("\(data.count) of \(data.rows.count) files included").monospacedDigit()
                Button("Done") { dismiss() }.buttonStyle(.padPrimary).keyboardShortcut(.defaultAction).disabled(busy)
            }
            HStack(spacing: 18) {
                MacScopePicker(data: data, change: change)
                Toggle("Treat lecture numbers as week numbers",
                       isOn: Binding(get: { data.lectures }, set: { change(["lectures": $0]) }))
                Spacer()
                if busy { ProgressView() }
            }.disabled(busy)
            if let quality = data.quality {
                PadOptions(title: "Source quality and reuse", width: 420) {
                    PadSelect(selection: Binding(get: { data.teaching ?? "balanced" },
                        set: { change(["teaching": $0]) }),
                        options: [("learning", "Learning-first · more original examples"),
                                  ("balanced", "Balanced · read originals and solve"),
                                  ("faithful", "Source-faithful · transcribe and verify")],
                        title: "Lesson writing", expands: true, menuWidth: 340)
                    Toggle("Require every eligible file in automatic plans", isOn: Binding(
                        get: { data.requireAll ?? false }, set: { change(["requireAll": $0]) }))
                    PadSelect(selection: Binding(get: { data.reservePercent ?? 0 },
                        set: { change(["reservePercent": $0]) }),
                        options: [(0, "Provider limits only")] + [5, 10, 20, 30].map { ($0, "\($0)% where usage is reported") },
                        title: "Keep plan capacity free", expands: true, menuWidth: 340)
                    if data.teaching == "faithful" {
                        PadSelect(selection: Binding(get: { data.inkDetail ?? "" },
                            set: { change(["inkDetail": $0.isEmpty ? NSNull() as Any : $0]) }),
                            options: [("", "Automatic · complete for maths"), ("answers", "Answers only"),
                                      ("standard", "Standard · matching lines"), ("complete", "Complete working · check each step"),
                                      ("archival", "Archival · include notes and crossings-out")],
                            title: "Handwriting detail", expands: true, menuWidth: 340)
                        PadSelect(selection: Binding(get: { data.handwriting ?? "balanced" },
                            set: { change(["handwriting": $0]) }),
                            options: [("economy", "Economy · one reading"), ("balanced", "Balanced · independent readings"),
                                      ("strict", "Strict · require symbolic verification"), ("manual", "Manual · approve every answer")],
                            title: "Handwriting verification", expands: true, menuWidth: 340)
                        PadSelect(selection: Binding(get: { data.inkRetries ?? 2 },
                            set: { change(["inkRetries": $0]) }),
                            options: [(0, "None"), (1, "One"), (2, "Two with escalation")],
                            title: "Extra readings per dispute", expands: true, menuWidth: 340).disabled(data.handwriting == "economy")
                        PadSelect(selection: Binding(get: { data.inkBudget ?? 48000 },
                            set: { change(["inkBudget": $0]) }),
                            options: [16000, 32000, 48000, 96000].map { ($0, $0.formatted()) },
                            title: "Extra tokens per run · checked between calls", expands: true, menuWidth: 340).disabled(data.handwriting == "economy" || data.inkRetries == 0)
                    }
                    Divider()
                    ForEach(quality, id: \.key) { option in
                        Toggle(option.label, isOn: Binding(get: { option.enabled }, set: { value in
                            var choices = data.choices ?? [:]
                            choices[option.key] = value
                            change(["quality": choices])
                        }))
                    }
                    Divider()
                    Text(data.teaching == "faithful"
                         ? "Reprocess files to extract and verify supplied answers."
                         : "AI working is for study only. Only flagged claims get a second review.")
                }.fixedSize().disabled(busy)
            }
            if let groups = data.groups, !groups.isEmpty {
                PadSelect(selection: Binding(
                    get: { data.lectureGroup ?? 0 }, set: { change(["lectureGroup": $0]) }),
                    options: [(0, "All groups")] + groups.map { ($0, "L\($0) and shared") }, title: "Lecture group").fixedSize().disabled(busy)
            }
            if let count = data.candidates {
                HStack(spacing: 18) {
                    Button("Assign weeks with AI · \(count)", action: assign)
                        .disabled(count == 0 || checkTask != nil)
                    Toggle("Auto-assign after scans", isOn: Binding(
                        get: { data.autoAssign == true }, set: { change(["autoAssign": $0]) }))
                    if data.ready == false { Text("Approve topics with teaching weeks first.").foregroundStyle(.secondary) }
                }.disabled(busy)
                Text("AI checks course schedules and filenames first, then samples files it still needs to place. Manual choices and week labels win. Ticks narrow this run. Automatic scans use the saved choices on this Mac.")
                    .font(.caption).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            }
            if let error { PadInlineError(message: error) }
            HStack {
                TextField("Find a file or folder", text: $search, prompt: .padHint("Find a file or folder")).padInput()
                PadSelect(selection: $filter,
                    options: ["All", "Included", "Waiting", "Unassigned", "AI assigned", "Warnings"].map { ($0, $0) }, expands: true).frame(width: 138).accessibilityLabel("Show")
                if checkTask != nil {
                    ProgressView()
                    Button("Stop checking") { checkTask?.cancel() }
                } else {
                    Button("Check \(pdfs.count) included PDFs") { inspect(pdfs) }.disabled(pdfs.isEmpty || busy)
                }
            }
            Text("Local PDF checks use no AI calls. Maths counts precede syllabus filtering. A warning is a reason to inspect the original.")
                .font(.caption).foregroundStyle(.secondary)
            Divider()
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    if rows.isEmpty { Text("No matching files").foregroundStyle(.secondary).padding() }
                    ForEach(rows) { row in
                        source(row, matching: matches[row.key])
                        Divider()
                    }
                }
            }
        }
        .padding(22).frame(width: 830, height: 615)
        .onDisappear { checkTask?.cancel() }
        .padSheet(item: $pageTarget) { row in
            VStack(alignment: .leading, spacing: 12) {
                Text("Choose PDF pages").font(.headline)
                Text(row.path).lineLimit(2)
                TextField("PDF pages", text: $pages, prompt: .padHint("For example, 4-12, 17")).padInput()
                Text("Use original PDF page numbers. A range includes just this chapter even when books are excluded. You can assign more pages later. Clear the field for automatic selection or enter all to revisit a partial file.")
                    .fixedSize(horizontal: false, vertical: true).foregroundStyle(.secondary)
                HStack {
                    Spacer()
                    Button("Cancel") { pageTarget = nil }.keyboardShortcut(.cancelAction)
                    Button("Save selection") {
                        change(row.edit(pages: pages.trimmingCharacters(in: .whitespacesAndNewlines)))
                        pageTarget = nil
                    }.buttonStyle(.padPrimary).keyboardShortcut(.defaultAction).disabled(pages.count > 512)
                }
            }.padding(20).frame(width: 450)
        }
    }

    @ViewBuilder private func source(_ row: SourceInspectionData.Row, matching: String?) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(row.path).font(.body.weight(.medium)).lineLimit(2).help(row.path).textSelection(.enabled)
                Spacer()
                Text(row.included ? "Included" : row.reason).foregroundStyle(row.included ? Color.accentColor : .secondary)
            }
            HStack {
                Text(ByteCountFormatter.string(fromByteCount: row.size, countStyle: .file)).foregroundStyle(.secondary)
                    .frame(width: 72, alignment: .leading)
                PadSelect(selection: Binding(get: { row.choice.week ?? -1 }, set: { change(row.edit(week: $0)) }),
                    options: [(-1, row.inferred > 0 ? "Auto · Week \(row.inferred)" : "Auto · Unassigned"), (0, "Leave unassigned")] + data.available.map { ($0, "Week \($0)") }, small: true, expands: true).frame(width: 154).accessibilityLabel("Week")
                PadSelect(selection: Binding(get: { row.choice.role ?? "" }, set: { change(row.edit(role: $0)) }),
                    options: [("", "Use"), ("reference", "Reference only"), ("hold", "Hold"), ("replace", "Wait for replacement")], small: true, expands: true).frame(width: 170).accessibilityLabel("Handling")
                if row.pdf {
                    Button(row.choice.pages.map { "Pages · " + $0 } ?? "Choose pages…") {
                        pages = row.choice.pages ?? ""
                        pageTarget = row
                    }.lineLimit(1).frame(maxWidth: 140)
                    Button(checking == row.id ? "Checking…" : "Check PDF") {
                        showing = row.key
                        inspect([row])
                    }.disabled(checkTask != nil)
                }
                Spacer()
                if let source = model.sourcesByCourse[course]?.first(where: { $0.id == row.id }), let url = model.localURL(for: source) {
                    Button { NSWorkspace.shared.activateFileViewerSelecting([url]) } label: { Image(systemName: "folder") }
                        .help("Reveal in Finder to inspect or replace the original")
                }
            }.disabled(busy)
            if let assignment = row.assignment {
                Text(assignment).font(.caption).foregroundStyle(row.week > 0 || row.textbook == true ? Color.accentColor : .orange)
            }
            if row.choice.role == "replace" {
                Text("Replace the original in Finder, then scan the folder again. Check page numbers after replacement.").font(.caption)
            }
            if !row.warnings.isEmpty { Text(row.warnings.joined(separator: " · ")).foregroundStyle(.orange) }
            if let matching, !row.duplicate { Text("Text matches \(matching). Check images and annotations.").foregroundStyle(.orange) }
            if let problem = errors[row.key] { Text(problem).foregroundStyle(.red) }
            if let check = results[row.key] {
                Button {
                    showing = showing == row.key ? "" : row.key
                } label: {
                    Text(check.summary + " · " + (showing == row.key ? "Hide" : "Show") + " page \(check.sample)")
                        .multilineTextAlignment(.leading)
                }.buttonStyle(PadRowStyle(link: true))
                if showing == row.key {
                    HStack(alignment: .top, spacing: 14) {
                        if let bytes = Data(base64Encoded: check.image), let image = NSImage(data: bytes) {
                            Image(nsImage: image).resizable().scaledToFit().frame(maxWidth: 390, maxHeight: 410)
                        }
                        VStack(alignment: .leading, spacing: 6) {
                            Text("Extracted text · page \(check.sample)").font(.headline)
                            Text(check.excerpt.isEmpty ? "No readable text" : check.excerpt).textSelection(.enabled)
                        }
                    }.padding(10).padCard()
                }
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }

    private func inspect(_ targets: [SourceInspectionData.Row]) {
        checkTask = Task {
            defer { checking = ""; checkTask = nil }
            for row in targets {
                guard !Task.isCancelled else { break }
                checking = row.id
                errors[row.key] = nil
                do {
                    let json = try await web.materials(["action": "inspect", "courseId": course, "file": row.id, "fingerprint": row.fingerprint])
                    try Task.checkCancellation()
                    results[row.key] = try JSONDecoder().decode(Check.self, from: Data(json.utf8))
                } catch { if !Task.isCancelled { errors[row.key] = error.localizedDescription } }
            }
        }
    }
}
