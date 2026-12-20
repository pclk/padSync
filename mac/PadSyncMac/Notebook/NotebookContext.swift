import AppKit
import PadData
import PadModel

struct NotebookContextOptions: Sendable {
    var picked: Set<String> = []
    var selectionPage: String?
    var restoredIDs: Set<String>?
    var restoredBox: CGRect?
    mutating func clearRestoredInk() {
        restoredIDs = nil
        restoredBox = nil
    }
    var highlighted = ""
    var lasso: [CGPoint] = []
    var renders = true
    var notes = true
    var images = true
    var solutions = false
    var recent = false
    var edits = false

    func pageIDs(_ ids: [String], focus: String?, scope: MacChatModel.ContextScope, view: NotebookViewport) -> [String] {
        switch scope {
        case .none: return []
        case .wholeNotebook: return ids
        case .picked: return ids.filter(picked.contains)
        case .selection: return ids.filter { $0 == selectionPage }
        case .screen: return ids.filter { view.regions[$0] != nil }
        case .activePage, .above, .below:
            guard let i = ids.firstIndex(where: { $0 == focus }) else { return [] }
            let start = scope == .above ? max(0, i - 1) : i
            let end = scope == .below ? min(ids.count - 1, i + 1) : i
            return Array(ids[start...end])
        }
    }

    /// Only selected strokes are drawn. A lasso must never attach the underlying page.
    func inkSelection(_ strokes: [QuartzRenderer.StrokeSpec], ids: [String] = []) -> (QuartzRenderer.PageSpec, CGRect)? {
        guard restoredIDs != nil || lasso.count > 2 else { return nil }
        let path = CGMutablePath()
        path.addLines(between: lasso)
        path.closeSubpath()
        var bounds = CGRect.null
        let selected = strokes.enumerated().filter { index, stroke in
            let points = stride(from: 0, to: stroke.pts.count - 1, by: stroke.stride).map {
                CGPoint(x: stroke.pts[$0], y: stroke.pts[$0 + 1])
            }
            if let restoredIDs {
                guard ids.indices.contains(index), restoredIDs.contains(ids[index]) else { return false }
            } else if !points.contains(where: { path.contains($0) }) { return false }
            for point in points { bounds = bounds.union(CGRect(origin: point, size: CGSize(width: 1, height: 1))) }
            return true
        }.map(\.element)
        guard !selected.isEmpty else { return nil }
        bounds = bounds.insetBy(dx: -18, dy: -18)
        return (.init(width: bounds.maxX, height: bounds.maxY, template: "plain", pdf: nil,
                      strokes: selected, texts: [], images: []), bounds)
    }
}

extension MacNotebookModel.SectionBundle {
    var selectableText: String {
        ([MacNotebookModel.pageText(entity.data)] + texts.map(\.text)).filter { !$0.isEmpty }.joined(separator: "\n\n")
    }
}

extension MacNotebookModel {
    nonisolated static func pageText(_ data: JSONValue) -> String {
        let blocks = (data["blocks"]?.array ?? []).compactMap { block in
            AskBundles.studyBlockMarkdown(block, answers: false) ?? block["text"]?.string ?? block["code"]?.string ?? block["caption"]?.string
        }
        let html = data["html"]?["semantic"]?["text"]?.string ?? AskBundles.htmlText(data["html"]?["body"]?.string ?? "")
        return (blocks + [html, data["pdf"]?["text"]?.string ?? ""])
            .filter { !$0.isEmpty }.joined(separator: "\n\n")
    }
}

extension MacNotebookModel {
    var contextFocus: String? { remoteFollowTarget?.sectionId ?? activeSectionId ?? sections.first?.id }

    func contextPages(_ scope: MacChatModel.ContextScope, view: NotebookViewport) -> [SectionBundle] {
        let ids = contextOptions.pageIDs(sections.map(\.id), focus: contextFocus, scope: scope, view: view)
        let chosen = Set(ids)
        let cutoff = Int64(Date.now.timeIntervalSince1970 * 1000) - 86_400_000
        return sections.filter {
            chosen.contains($0.id) && (!contextOptions.recent || scope == .selection || scope == .screen || $0.lastActivity >= cutoff)
        }
    }

    func contextSections(_ scope: MacChatModel.ContextScope) -> [SectionBundle] {
        let view = scope == .screen ? (remoteFollowTarget?.viewport ?? column?.viewport() ?? .init()) : .init()
        return contextPages(scope, view: view)
    }

    func buildChatContext(scope: MacChatModel.ContextScope) async throws -> MacChatModel.Attachment {
        guard scope != .none else { return .init() }
        let options = contextOptions
        let view = scope == .screen ? (remoteFollowTarget?.viewport ?? column?.viewport() ?? .init()) : .init()
        let pages = contextPages(scope, view: view)
        guard !pages.isEmpty else {
            throw MacChatClient.Failure.server(scope == .screen ? "Screen unavailable. Scroll the notebook and try again." : "No matching pages. Check your context selection.")
        }
        let pdfs = pdfDocuments.mapValues(SendablePDFDoc.init)
        let arts = artifactDocuments.mapValues(SendablePDFDoc.init)
        let snapshot = sections
        let name = title
        return try await Task.detached(priority: .userInitiated) {
            func document(_ id: String) -> CGPDFDocument? {
                id.hasPrefix("art:") ? arts[String(id.dropFirst(4))]?.document : pdfs[id]?.document
            }
            func pngData(_ spec: QuartzRenderer.PageSpec, crop: CGRect?) throws -> JSONValue {
                guard let png = QuartzRenderer.renderPNG(page: spec, scale: 1, crop: crop, pdfProvider: document) else {
                    throw MacChatClient.Failure.server("Couldn’t render the selected area.")
                }
                return .string(png.base64EncodedString())
            }
            func image(_ spec: QuartzRenderer.PageSpec, crop: CGRect? = nil) throws -> JSONValue {
                return .object(["base64": try pngData(spec, crop: crop),
                                "width": .double(crop.map { Double($0.width) } ?? spec.width), "height": .double(crop.map { Double($0.height) } ?? spec.height)])
            }
            let ids = pages.map(\.id)
            let label = "\(scope.chip) · \(pages.count) page\(pages.count == 1 ? "" : "s")"
            var attachment = MacChatModel.Attachment(label: label, ids: ids, scope: scope.wireName, allowEdits: options.edits)
            var selection: JSONValue?
            var specs: [QuartzRenderer.PageSpec] = []
            if scope == .selection, let page = pages.first {
                var sel: [String: JSONValue] = ["sectionId": .string(page.id), "text": .string(options.highlighted)]
                if let (ink, rect) = options.inkSelection(page.strokes, ids: page.strokeIDs) { sel["crop"] = try image(ink, crop: rect) }
                else if options.restoredIDs != nil {
                    throw MacChatClient.Failure.server("The selected ink is unavailable. Wait for sync or choose another context.")
                }
                selection = .object(sel)
            } else if scope == .screen || options.renders {
                for page in pages {
                    var ref = page.pdfRef
                    if ref == nil, let rev = page.layoutRevision {
                        ref = .init(documentId: "art:\(rev)", page: 1, pdfWidth: page.width, height: page.artifactHeight ?? page.height)
                    }
                    if let ref, document(ref.documentId) == nil {
                        throw MacChatClient.Failure.server("Page \(page.index + 1) is still loading. Try again after it appears.")
                    }
                    let spec = QuartzRenderer.PageSpec(width: page.width, height: page.height, template: page.template,
                        pdf: ref, strokes: page.strokes, compiledStrokes: page.compiledStrokes, texts: options.notes || scope == .screen ? page.texts : [], images: page.images)
                    if scope == .screen {
                        guard let crop = view.regions[page.id] else { throw MacChatClient.Failure.server("Screen unavailable.") }
                        let pixels = try pngData(spec, crop: crop)
                        attachment.files.append(.object(["path": .string("pages/page-\(page.index + 1).png"),
                                                         "mime": .string("image/png"), "base64": pixels]))
                    } else { specs.append(spec) }
                }
            }
            // Screen sharing is pixel-only. Never append source text from outside the visible crop.
            if scope == .screen {
                attachment.tokens = Int64(attachment.files.count * 1600)
                return attachment
            }

            // Use the same text, answer masking, editable JSON and asset paths as the iPad and web.
            var settings = AskBundles.Options()
            settings.scope = scope == .selection ? "selection" : "sections"
            settings.sectionIds = ids
            settings.renders = specs.count == 1
            settings.notes = options.notes
            settings.solutions = options.solutions
            settings.images = options.images
            settings.allowEdits = options.edits
            let single = specs.count == 1 ? try image(specs[0]) : nil
            let selected = Set(ids)
            let inputs = snapshot.map { page -> JSONValue in
                var input: [String: JSONValue] = ["id": .string(page.id)]
                if selected.contains(page.id) {
                    input["data"] = page.entity.data
                    input["notes"] = .array(page.texts.map { .string($0.text) })
                    input["render"] = single
                }
                return .object(input)
            }
            let built = AskBundles.build(title: name, sections: inputs, selection: selection, settings)
            if let message = built["error"]?.string { throw MacChatClient.Failure.server(message) }
            if let skipped = built["skipped"]?.array?.first?.string {
                throw MacChatClient.Failure.server("Couldn’t include \(skipped). Pick fewer pages or change the attachment options.")
            }
            attachment.files = built["files"]?.array ?? []
            attachment.tokens = built["tokens"]?.int
            // One vector document keeps multipage handwriting sharp without a file per page.
            if specs.count > 1 {
                guard let pdf = QuartzRenderer.buildVectorPDF(pages: specs, pdfProvider: document) else {
                    throw MacChatClient.Failure.server("Couldn’t render the selected pages.")
                }
                attachment.files.append(.object(["path": .string("pages.pdf"), "mime": .string("application/pdf"),
                                                 "base64": .string(pdf.base64EncodedString())]))
                attachment.tokens = (attachment.tokens ?? 0) + Int64(specs.count * 1600)
            }
            return attachment
        }.value
    }
}
