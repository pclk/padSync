import PDFKit
import PadData
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// How a PDF's slides go in a new notebook (`SlidesChoice` in src/lib/pdf-meta.ts): on the left half of
/// each page with paper around them, or as wide as the page.
struct MacSlides: Equatable, Sendable {
    var half = false
    var paper = "dots"

    static let papers: [(id: String, label: String)] = [("plain", "Blank"), ("dots", "Dotted"), ("lines", "Lined"), ("grid", "Grid")]
    private static let key = "padsync.slides"

    /// What Import options was last set to on this Mac; full width until it was.
    static var last: MacSlides {
        get {
            guard let kept = UserDefaults.standard.string(forKey: key)?.split(separator: " "), kept.count == 2 else { return MacSlides() }
            return MacSlides(half: kept[0] == "half", paper: papers.contains { $0.id == kept[1] } ? String(kept[1]) : "dots")
        }
        set { UserDefaults.standard.set("\(newValue.half ? "half" : "full") \(newValue.paper)", forKey: key) }
    }
}

extension MacAppModel {
    func importFiles(_ urls: [URL], into folder: String, asBook: Bool = false, select: ((String) -> Void)? = nil) {
        if !asBook && urls.contains(where: { ["html", "htm", "xhtml"].contains($0.pathExtension.lowercased()) }) {
            importOptions(folder: folder, pages: urls)
            return
        }
        Task {
            for url in urls {
                failedImports.removeAll { $0.url == url }
                if let id = await library.importFile(url: url, folderId: folder.isEmpty ? nil : folder, asBook: asBook, slides: .last) {
                    if urls.count == 1 { select?(id) }
                } else {
                    failedImports.append((url, folder, library.importError ?? "Couldn’t read this file."))
                }
            }
            showFailures()
        }
    }

    private func showFailures() {
        library.importError = failedImports.isEmpty ? nil : failedImports.map { "\($0.url.lastPathComponent) · \($0.reason)" }.joined(separator: "\n")
    }

    func importOptions(folder: String, pages: [URL] = []) {
        tool = .imports(folder, pages)
    }
}

enum MacImportFile {
    static func read(_ url: URL) async throws -> Data {
        try await Task.detached(priority: .userInitiated) {
            guard url.isFileURL, let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize,
                  size > 0, size <= 100 * 1024 * 1024 else {
                throw MacChatClient.Failure.server("Choose a nonempty file up to 100 MiB.")
            }
            return try Data(contentsOf: url)
        }.value
    }

    static func html(_ data: Data, name: String) async throws -> JSONValue {
        let page = try await MacFileCodec.convert(.object(["op":"html", "text":.string(String(decoding: data, as: UTF8.self)), "name":.string(name)]))
        guard page["sections"]?.array?.isEmpty == false else { throw MacChatClient.Failure.server("No usable sections in the HTML file.") }
        return page
    }

    static func pages(_ data: Data) async throws -> JSONValue {
        let result = try await Task.detached { try NativeBridge.extractPDF(data: data) }.value
        return .array(result.pages.map { .object(["text":.string($0.text)]) })
    }

    @MainActor static func abort(_ id: String) async {
        _ = try? await MacChatClient().json("/api/pdfs", method: "POST", body: .object(["action":"abort", "id":.string(id)]))
    }

    /// Signed multipart upload used by the browser. `kept`: the `local-` id of a PDF whose pages
    /// already use it, which the server then stores it under; otherwise the server picks the id.
    @MainActor static func upload(_ data: Data, _ pdf: NativeBridge.ExtractedPDF, name: String, notebook: String, id kept: String? = nil,
                                  client: MacChatClient = .init(), progress: (String) -> Void) async throws -> String {
        try await upload(data, sha256: pdf.sha256, pageCount: pdf.pages.count, name: name, notebook: notebook, id: kept,
                         client: client, progress: progress)
    }

    /// Course originals need only a page count, never a full extraction of every page's text.
    @MainActor static func upload(_ data: Data, sha256: String, pageCount: Int, name: String, notebook: String, id kept: String?,
                                  client: MacChatClient, progress: (String) -> Void) async throws -> String {
        var create: [String: JSONValue] = [
            "action":"create", "notebookId":.string(notebook), "name":.string(name), "size":.int(Int64(data.count)),
            "pageCount":.int(Int64(pageCount)), "sha256":.string(sha256)
        ]
        if let kept { create["id"] = .string(kept) }
        let response = try await client.json("/api/pdfs", method: "POST", body: .object(create))
        let id = response.rowID, chunk = 8 * 1024 * 1024
        guard kept.map({ $0 == id }) ?? (UUID(uuidString: id) != nil) else { throw URLError(.badServerResponse) }
        if response["ready"]?.bool == true { return id } // already there, the same bytes
        do {
            guard let urls = response["urls"]?.array, urls.count == (data.count + chunk - 1) / chunk else { throw URLError(.badServerResponse) }
            for (i, part) in urls.enumerated() {
                try Task.checkCancellation()
                guard let raw = part.string, let url = URL(string: raw, relativeTo: Server.baseURL)?.absoluteURL,
                      Server.isServer(url), url.path == "/api/pdfs/\(id)/parts/\(i + 1)" else { throw URLError(.badURL) }
                progress("Uploading \(name) · \(i+1) of \(urls.count)")
                var request = URLRequest(url: url, timeoutInterval: 120)
                request.httpMethod = "PUT"
                request.httpShouldHandleCookies = false
                request.httpBody = data.subdata(in: i * chunk ..< min(data.count, (i + 1) * chunk))
                let (_, status) = try await client.transport(request)
                guard (200..<300).contains(status) else { throw MacChatClient.Failure.server("PDF upload failed (HTTP \(status)).") }
            }
            _ = try await client.json("/api/pdfs", method: "POST", body: .object(["action":"complete","id":.string(id)]), timeout: 120)
            return id
        } catch {
            _ = try? await client.json("/api/pdfs", method: "POST", body: .object(["action":"abort","id":.string(id)]))
            throw error
        }
    }
}

struct MacImportSheet: View {
    let app: MacAppModel
    let folder: String
    let files: [URL]
    @Binding var busy: Bool
    @State private var queue: [URL] = []
    @State private var selected: URL?
    @State private var finished: [URL: String] = [:]
    @State private var failures: [URL: String] = [:]
    @State private var upload = true
    @State private var preview = true
    @State private var slides = MacSlides.last
    @State private var document: PDFDocument?
    @State private var summary = ""
    @State private var previewError = ""
    @State private var problems = false
    @State private var parts = false
    @State private var solutions: URL?
    @State private var drafts: [JSONValue] = []
    @State private var prepared: Data?
    @State private var loading = false
    private var pending: [URL] { queue.filter { finished[$0] == nil } }
    private var destination: String { app.library.snapshot.folderMap[folder]?.name ?? "Library" }
    private var hasPDF: Bool { queue.contains { $0.pathExtension.lowercased() == "pdf" } }
    private var onePDF: Bool { queue.count == 1 && queue.first?.pathExtension.lowercased() == "pdf" }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Button("Choose files…") { choose() }
                Text("Import to \(destination)").font(.headline).lineLimit(1)
                Spacer()
                Toggle("Preview", isOn: $preview).disabled(problems)
            }
            Toggle("Make original PDFs available on other devices", isOn: $upload)
            Text("PDFs are stored on the server, so your iPad can open them while this Mac is off. Turn this off to keep them on this Mac only. Notebook entries, extracted text, HTML and EPUB contents sync when signed in. EPUBs go to Books.")
                .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if onePDF && finished.isEmpty {
                HStack {
                    Toggle("Problem sheet", isOn: $problems)
                    if problems {
                        Toggle("Split parts", isOn: $parts)
                        Button(solutions?.lastPathComponent ?? "Pair solutions…") { choose(answers: true) }.lineLimit(1)
                        if solutions != nil { Button("Clear") { solutions = nil } }
                    }
                }
            }
            if hasPDF && !problems && !pending.isEmpty {
                HStack(spacing: 10) {
                    Text("Slides")
                    PadSegmented(selection: $slides.half, items: [
                        .init(value: true, label: "Left half", icon: nil, help: "Write on the right"),
                        .init(value: false, label: "Full width", icon: nil, help: "Write on the slide"),
                    ])
                    if slides.half {
                        PadSelect(selection: $slides.paper, options: MacSlides.papers.map { ($0.id, $0.label) }, title: "Paper around the slide")
                    }
                    Text(slides.half ? "The right half of each page is free to write on." : "Each slide fills its page.")
                        .font(.callout).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            if queue.isEmpty {
                ContentUnavailableView("Choose files to preview", systemImage: "doc.badge.plus",
                    description: Text("PDF, HTML or EPUB · up to 100 MiB per file. Choose a single PDF for problem sheets."))
            } else {
                HStack(spacing: 12) {
                    if !problems {
                        List(queue, id: \.self, selection: $selected) { url in
                            VStack(alignment: .leading) {
                                Text(url.lastPathComponent).lineLimit(2)
                                if let message = failures[url] { Text(message).font(.caption).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
                                if finished[url] != nil { Label("Imported", systemImage: "checkmark.circle").foregroundStyle(.green) }
                            }.tag(url)
                        }.frame(maxWidth: preview ? 218 : .infinity)
                    }
                    if preview || problems { previewPane.frame(maxWidth: .infinity, maxHeight: .infinity) }
                }
            }
            if problems, let url = selected, let message = failures[url] { Text(message).foregroundStyle(.red) }
            HStack {
                if let url = selected, let id = finished[url] {
                    Button("Open notebook") { app.tool = nil; app.openNotebook(id) }
                } else if let url = selected, !problems {
                    Button("Remove") {
                    queue.removeAll { $0 == url }
                    failures[url] = nil
                    selected = queue.first
                }
                }
                if let text = app.library.importStatus { Text(text).lineLimit(1) }
                Spacer()
                if pending.isEmpty && !finished.isEmpty { Label("Import complete", systemImage: "checkmark.circle") }
                else {
                    Button(failures.isEmpty ? (pending.count == 1 ? "Import file" : "Import \(pending.count) files") : "Retry unfinished files") { run() }
                        .buttonStyle(.padPrimary)
                        .disabled(pending.isEmpty || (problems && (loading || prepared == nil || drafts.isEmpty || !previewError.isEmpty)))
                }
            }
        }
        .padding(16).disabled(busy)
        .onAppear { queue = files; selected = files.first }
        .onChange(of: problems) { if problems { preview = true } }
        // ⌘I and dropped files import with this too.
        .onChange(of: slides) { MacSlides.last = slides }
        .task(id: PreviewKey(url: selected, enabled: preview, sheet: problems, parts: parts, solutions: solutions)) { await loadPreview() }
    }

    private struct PreviewKey: Equatable {
        let url: URL?
        let enabled, sheet, parts: Bool
        let solutions: URL?
    }
    @ViewBuilder private var previewPane: some View {
        if loading { ProgressView("Reading file…") }
        else if !previewError.isEmpty { Text(previewError).foregroundStyle(.red) }
        else if problems {
            ScrollView {
                LazyVStack(alignment: .leading) {
                    Text("\(drafts.count) questions · review the pairings before importing").font(.headline)
                    ForEach(drafts.indices, id: \.self) { i in
                        let matching = drafts[i].str("matchedBy")
                        Text("Question " + drafts[i].str("label") + (matching == "none" ? " · No solution paired" : " · Matched by " + matching)).font(.caption)
                        TextField("Question", text: edit(i, "prompt"), prompt: .padHint("Question"), axis: .vertical).padInput()
                        TextField("Solution (optional)", text: edit(i, "solution"), prompt: .padHint("Solution (optional)"), axis: .vertical).padInput()
                        Divider()
                    }
                }.padding(8)
            }
        } else if let document { ReferencePDF(document: document) }
        else { ScrollView { Text(summary).frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled) } }
    }

    private func edit(_ index: Int, _ field: String) -> Binding<String> {
        Binding(get: { drafts.indices.contains(index) ? drafts[index].str(field) : "" },
                set: { if drafts.indices.contains(index) { drafts[index][field] = .string($0) } })
    }
    private func choose(answers: Bool = false) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = !answers
        panel.allowedContentTypes = answers ? [.pdf] : [.pdf, .html, UTType(filenameExtension: "epub") ?? .data]
        guard panel.runModal() == .OK else { return }
        if answers { solutions = panel.url; return }
        problems = false
        solutions = nil
        for url in panel.urls where !queue.contains(url) { queue.append(url) }
        selected = panel.urls.first
    }
    private func loadPreview() async {
        summary = ""
        document = nil
        prepared = nil
        drafts = []
        previewError = ""
        loading = false
        guard let url = selected, preview || problems else { return }
        loading = true
        defer { if !Task.isCancelled { loading = false } }
        do {
            let bytes = try await MacImportFile.read(url)
            try Task.checkCancellation()
            switch url.pathExtension.lowercased() {
            case "pdf" where problems:
                var input: [String: JSONValue] = ["op":"split", "parts":.bool(parts), "pages":try await MacImportFile.pages(bytes)]
                if let solutions { input["answers"] = try await MacImportFile.pages(MacImportFile.read(solutions)) }
                let parsed = try await MacFileCodec.convert(.object(input))
                try Task.checkCancellation()
                drafts = parsed.array ?? []
                if drafts.isEmpty { previewError = "No numbered questions found. Import as a regular PDF or try a text-based sheet." }
            case "pdf":
                guard let pdf = PDFDocument(data: bytes), !pdf.isLocked, pdf.pageCount > 0 else { throw NativeBridge.BridgeError.invalidPDF }
                document = pdf
            case "epub":
                let book = try await Epub.parse(bytes)
                let sections = try Epub.sections(book)
                try Task.checkCancellation()
                summary = "\(book.title)\n\(book.author ?? "")\n\(sections.count) sections\n\n" + String(sections.prefix(3).map(MacNotebookModel.pageText).joined(separator: "\n\n").prefix(6000))
            default:
                let page = try await MacImportFile.html(bytes, name: url.lastPathComponent)
                try Task.checkCancellation()
                let sections = page["sections"]?.array ?? []
                let warnings = page["warnings"]?.array?.compactMap(\.string).joined(separator: "\n") ?? ""
                summary = "\(page.str("title")) · \(sections.count) pages\n\(warnings)\n\n" + String(sections.map(MacNotebookModel.pageText).joined(separator: "\n\n").prefix(6000))
            }
            prepared = bytes
        } catch { if !Task.isCancelled { previewError = error.localizedDescription } }
    }

    private func run() {
        busy = true
        let batch = pending
        Task {
            defer { busy = false }
            for url in batch {
                if let id = await app.library.importFile(url: url, folderId: folder, upload: upload,
                                                       drafts: problems ? drafts : nil, prepared: selected == url ? prepared : nil,
                                                       slides: slides) {
                    finished[url] = id
                    failures[url] = nil
                    app.failedImports.removeAll { $0.url == url }
                } else {
                    failures[url] = app.library.importError ?? "Couldn’t import this file."
                    app.library.importError = nil
                    if selected == url && !problems { prepared = nil }
                }
            }
        }
    }
}
