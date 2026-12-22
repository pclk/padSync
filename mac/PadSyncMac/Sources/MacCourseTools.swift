import AppKit
import PadData
import PadModel
import SwiftUI

struct MacCourseTools: View {
    let course: String
    let web: WebController
    let active: Bool
    let openNotebook: (String) -> Void
    @State private var data = JSONValue.null
    @State private var status = ""
    @State private var error = ""
    @State private var operation = ""
    @State private var topic = ""
    @State private var chosen = Set<String>()
    @State private var duration = 120
    @State private var count = 6
    @State private var formulaSheet = ""
    @State private var notebook = ""
    @State private var pending = ""
    @State private var diagnostic = JSONValue.null
    @State private var answers: [String: String] = [:]
    @State private var choose = false
    @State private var paper = "a4"
    @State private var template = "lines"
    @State private var questions = 8
    @State private var answerKey = true
    @State private var entry = ""
    @State private var sheetPaper = "a4"
    @State private var orientation = "portrait"
    @State private var pages = 2
    @State private var missing: [JSONValue] = []
    @State private var download: Task<Void, Never>?
    @State private var section = "Practice"
    private var sheet: JSONValue { data["sheet"] ?? .null }
    private var busy: Bool { !operation.isEmpty }

    var body: some View {
        VStack {
            HStack {
                PadSegmented(selection: $section, items: [
                    .init(value: "Practice", label: "Practice", icon: "pencil", help: "Practice problems"),
                    .init(value: "Print", label: "Print", icon: "printer", help: "Workbooks and reference sheets"),
                    .init(value: "Offline", label: "Offline", icon: "arrow.down.circle", help: "Download course PDFs")
                ])
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                if ["workbook", "pdf"].contains(operation) {
                    Button("Cancel export") { Task { _ = try? await request("cancel") } }
                }
                if !notebook.isEmpty { Button("Open notebook") { openNotebook(notebook) } }
            }.padding(.horizontal, 14).padding(.top, 10)
            if !error.isEmpty { PadInlineError(message: error).padding(.horizontal) }
            if !status.isEmpty { Text(status).textSelection(.enabled) }
            if !pending.isEmpty { Text("Processing · " + pending).foregroundStyle(.secondary) }
            CoursePanels {
                switch section {
                case "Print": printing
                case "Offline": offline
                default: practice
                }
            }.disabled(busy)
        }
        .task(id: active) {
            guard active else { return }
            await load()
            while !Task.isCancelled {
                if !busy && diagnostic.str("jobId").isEmpty {
                    do { receive(try await request("poll")) }
                    catch { if !Task.isCancelled { self.error = error.localizedDescription } }
                }
                try? await Task.sleep(for: .seconds(4))
            }
        }
        .onDisappear { download?.cancel() }
    }

    private func request(_ op: String, _ args: [String: Any] = [:]) async throws -> JSONValue {
        var message = args
        message["action"] = "workspace"
        message["op"] = "tool:" + op
        message["courseId"] = course
        let response = try await web.materials(message)
        try Task.checkCancellation()
        return try JSONValue.parse(Data(response.utf8))
    }

    private func load() async {
        do {
            let first = data["sheet"] == nil
            data = try await request("load")
            if first {
                topic = data.rows("topics").first?.rowID ?? ""
                chosen = Set(data.rows("mistakes").prefix(10).map(\.rowID))
                if let f = data["format"] {
                    duration = f.num("durationMinutes")
                    count = f.num("questionCount")
                    formulaSheet = f.rows("permittedMaterials").first { $0.str("kind") == "formula-sheet" }?.str("contentMd") ?? ""
                }
            }
            pages = sheet.num("maxPages")
            sheetPaper = sheet.str("paper")
            orientation = sheet.str("orientation")
            checkLocal()
        } catch { if !Task.isCancelled { self.error = error.localizedDescription } }
    }

    private func receive(_ value: JSONValue) {
        pending = value.rows("pending").compactMap(\.string).joined(separator: ", ")
        if !value.str("notebookId").isEmpty { notebook = value.str("notebookId"); status = "Notebook ready." }
        if !value.str("message").isEmpty { status = value.str("message") }
        if value["diagnostic"] != nil { diagnostic = value; answers = [:]; choose = false }
    }

    private func run(_ op: String, _ args: [String: Any] = [:]) {
        guard !busy else { return }
        operation = op
        error = ""; status = ""
        Task {
            defer { operation = "" }
            do {
                let value = try await request(op, args)
                receive(value)
                if op == "close" { diagnostic = .null }
                if op == "answer" {
                    let result = value["result"] ?? .null
                    choose = result.str("confidence") == "inconclusive" && value.str("notebookId").isEmpty && args["section"] == nil
                    if !choose {
                        let gap = diagnostic["diagnostic"]?.rows("hypotheses").first { $0.rowID == result.str("diagnosedHypothesisId") }
                        status = gap.map { $0.str("label") + " · " + result.str("confidence") } ?? "Diagnostic saved."
                        diagnostic = .null
                    }
                }
                if ["pdf", "workbook"].contains(op), let bytes = Data(base64Encoded: value.str("pdf")), !bytes.isEmpty {
                    let panel = NSSavePanel()
                    panel.allowedContentTypes = [.pdf]
                    panel.nameFieldStringValue = op == "pdf" ? "Reference sheet.pdf" : "Workbook.pdf"
                    if panel.runModal() == .OK, let url = panel.url { try bytes.write(to: url, options: .atomic); status = "Saved \(url.lastPathComponent)." }
                } else if op.hasPrefix("sheet") || op == "format" {
                    if op == "sheetFormula" || op == "sheetText" { entry = "" }
                    status = "Saved."
                    await load()
                } else if ["practice", "transfer", "exam", "followup", "diagnostic", "own"].contains(op), value.str("notebookId").isEmpty {
                    pending = op
                }
            } catch { self.error = error.localizedDescription }
        }
    }

    @ViewBuilder private var practice: some View {
        if let plan = diagnostic["diagnostic"] {
            CoursePanel("Diagnostic · " + diagnostic.str("concept")) {
                let id = diagnostic.str("jobId")
                if choose {
                    Text("The result is inconclusive. Choose a gap to practise.")
                    ForEach(plan.rows("hypotheses"), id: \.rowID) { h in
                        Button(h.str("label")) { run("answer", ["answers": answers, "checkId": id, "section": h.rowID]) }
                    }
                } else if !plan.str("singleCause").isEmpty {
                    Text(plan.str("singleCause"))
                    Button("Start targeted exercise") { run("answer", ["checkId": id]) }
                } else if let q = plan.rows("questions").first(where: { answers[$0.rowID] == nil }) {
                    Text(q.str("prompt"))
                    ForEach(q.rows("options"), id: \.rowID) { option in
                        Button(option.str("text")) {
                            var next = answers
                            next[q.rowID] = option.rowID
                            if next.count == plan.rows("questions").count { run("answer", ["checkId": id, "answers": next]) }
                            else { answers = next }
                        }
                    }
                }
                Button("Dismiss diagnostic") { run("close", ["checkId": id]) }
            }
        }
        CoursePanel("Practice") {
            Button("Practise weak spots from conversations") { run("practice") }
            if !data.rows("topics").isEmpty {
                Picker("Topic", selection: $topic) {
                    ForEach(data.rows("topics"), id: \.rowID) { t in Text(t.str("label")).tag(t.rowID) }
                }
                HStack {
                    Button("Try a problem") { run("own", ["section": topic]) }
                    Button("Run diagnostic") { run("diagnostic", ["section": topic]) }
                    Button("Try a new setting") { run("transfer", ["section": topic]) }
                }
            }
            ForEach(data.rows("due"), id: \.rowID) { d in
                Button("Follow-up check · " + d.str("concept")) { run("followup", ["section": d.str("concept"), "checkId": d.rowID]) }
            }
        }
        CoursePanel("Review worksheet") {
            if data.rows("mistakes").isEmpty { Text("After you practise, choose mistakes here to build a worksheet.").foregroundStyle(.secondary) }
            ForEach(data.rows("mistakes"), id: \.rowID) { m in
                Toggle(m.str("title") + " · " + String(m.str("prompt").prefix(130)), isOn: Binding(get: { chosen.contains(m.rowID) }, set: { on in
                    if on { chosen.insert(m.rowID) } else { chosen.remove(m.rowID) }
                }))
            }
            if !data.rows("mistakes").isEmpty {
                Button("Build worksheet (\(chosen.count))") { run("worksheet", ["picked": Array(chosen)]) }.disabled(chosen.isEmpty)
            }
        }
        CoursePanel("Course exam") {
            Stepper("\(duration) minutes", value: $duration, in: 5...600, step: 5)
            Stepper("\(count) questions", value: $count, in: 1...30)
            TextField("Permitted formula sheet", text: $formulaSheet, axis: .vertical).lineLimit(2...8)
            HStack {
                Button("Save format") { run("format", ["minutes": duration, "count": count, "note": formulaSheet]) }
                Button("Practice exam") { run("exam", ["mode": "practice"]) }
                Button("Timed mock exam") { run("exam", ["mode": "timed-mock"]) }.disabled(data["format"] == nil)
            }
        }
    }

    private func paperPicker(_ value: Binding<String>) -> some View {
        Picker("Paper", selection: value) { Text("A4").tag("a4"); Text("US Letter").tag("letter") }
    }

    @ViewBuilder private var printing: some View {
        CoursePanel("Printable workbook") {
            paperPicker($paper)
            Picker("Writing space", selection: $template) {
                ForEach(["plain", "lines", "grid", "dots"], id: \.self) { Text($0.capitalized).tag($0) }
            }
            Stepper("Up to \(questions) questions", value: $questions, in: 1...100)
            Toggle("Include answer key", isOn: $answerKey)
            Button("Export workbook PDF…") {
                let options: [String: Any] = ["maxQuestions": questions, "paper": paper, "template": template, "includeAnswerKey": answerKey]
                run("workbook", ["workbook": options])
            }
        }
        CoursePanel("Reference sheet") {
            paperPicker($sheetPaper)
            Picker("Orientation", selection: $orientation) { Text("Portrait").tag("portrait"); Text("Landscape").tag("landscape") }
            Stepper("Maximum \(pages) pages", value: $pages, in: 1...8)
            Button("Apply layout") { run("sheetFormat", ["pages": pages, "paper": sheetPaper, "orientation": orientation]) }
            Text("\(sheet.num("columns")) columns · \(sheet["fontSizePt"]?.pretty ?? "") pt · \(sheet.rows("overflow").count) items over the limit")
            ForEach(sheet.rows("items"), id: \.rowID) { i in
                HStack {
                    Text(i.str("markdown") + i.str("latex") + i.str("caption")).lineLimit(3)
                    Spacer()
                    Button("Up") { run("sheetUp", ["section": i.rowID]) }
                    Button("Down") { run("sheetDown", ["section": i.rowID]) }
                    Button("Remove") { run("sheetRemove", ["section": i.rowID]) }
                }
            }
            TextField("Markdown note or LaTeX formula", text: $entry, axis: .vertical).lineLimit(2...6)
            HStack {
                Button("Add note") { run("sheetText", ["note": entry]) }.disabled(entry.isEmpty)
                Button("Add formula") { run("sheetFormula", ["note": entry]) }.disabled(entry.isEmpty)
                Button("Add figure…") { addImage() }
                Button("Auto fit") { run("sheetFit") }
                Button("Export sheet PDF…") { run("pdf") }.disabled(sheet.rows("items").isEmpty || !sheet.rows("overflow").isEmpty)
            }
        }
    }

    private func addImage() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        guard panel.runModal() == .OK, let url = panel.url else { return }
        guard let image = NSImage(contentsOf: url), let tiff = image.tiffRepresentation,
              let bytes = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) else {
            error = "Cannot read that image."; return
        }
        run("sheetFigure", ["note": bytes.base64EncodedString(), "section": url.lastPathComponent])
    }

    private func checkLocal() {
        missing = data.rows("pdfs").filter { !PDFFiles.hasLocalFile($0.str("documentId")) }
    }

    private var offline: some View {
        CoursePanel("Notebook PDFs on this Mac") {
            Text("\(data.rows("pdfs").count - missing.count) of \(data.rows("pdfs").count) downloaded")
            ForEach(Array(missing.enumerated()), id: \.offset) { _, file in Text(file.str("name") + " · " + file.str("notebookTitle")) }
            if download != nil { Button("Cancel download") { download?.cancel() } }
            else {
                Button("Download missing PDFs") {
                    download = Task {
                        defer { download = nil }
                        error = ""
                        for item in missing {
                            if Task.isCancelled { return }
                            do { _ = try await PDFFiles.download(item.str("documentId"), transport: MacHTTPTransport()) }
                            catch { self.error = item.str("name") + " · " + error.localizedDescription }
                            checkLocal()
                        }
                    }
                }.disabled(missing.isEmpty)
            }
        }
    }
}

/// Use the same inset surfaces as the course dashboard without the system form background.
struct CoursePanels<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) { content }
                .frame(maxWidth: 900).padding(.vertical, 6)
                .frame(maxWidth: .infinity)
        }
    }
}

struct CoursePanel<Content: View>: View {
    let title: String
    let content: Content

    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(title).font(Pad.baseMedium).accessibilityAddTraits(.isHeader)
            content
                .font(Pad.sm).foregroundStyle(Pad.textBody)
                .controlSize(.regular).textFieldStyle(.roundedBorder)
        }.frame(maxWidth: .infinity, alignment: .leading).padding(20).padCard(radius: 14)
    }
}
