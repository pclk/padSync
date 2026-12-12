import AppKit
import CoreGraphics
import Foundation
import GRDB
import Observation
import PadData
import PadModel
import PDFKit

/// Native macOS Notebook model: observes sections, strokes, textboxes, images from GRDB,
/// loads PDFKit documents & canonical LayoutArtifacts off the main thread, follows live iPad
/// frames, and exports true vector PDFs via Quartz.
@MainActor @Observable
final class MacNotebookModel {
    struct SectionBundle: Identifiable, Sendable {
        let id: String
        let index: Int
        let entity: Entity
        let title: String
        let template: String
        let width: Double
        let height: Double
        let pdfRef: QuartzRenderer.PdfPageRef?
        let strokes: [QuartzRenderer.StrokeSpec]
        let compiledStrokes: [QuartzRenderer.CompiledStroke]
        let texts: [QuartzRenderer.TextBoxSpec]
        let images: [QuartzRenderer.ImageSpec]
        let hasPrintedContent: Bool
        let layoutRevision: String?
        /// O(1) fingerprint of settled ink/text/images so `SectionSettledInkView` skips redundant redraws.
        let settledKey: String
    }

    let notebookId: String
    let chat: MacChatModel
    private(set) var title: String = "Notebook"
    private(set) var sections: [SectionBundle] = []
    @ObservationIgnored private var sectionIndex: [String: Int] = [:]
    private(set) var sectionsRevision: Int = 0
    private(set) var pdfDocuments: [String: CGPDFDocument] = [:]
    private(set) var artifactDocuments: [String: CGPDFDocument] = [:]
    private(set) var documentsRevision: Int = 0
    private(set) var loaded = false
    private(set) var statusMessage: String?

    var zoom: CGFloat = 0.72
    /// The page fits the pane's width (and refits as the chat or outline opens) until you zoom yourself.
    var fitsWidth = true
    var followIPad: Bool = true
    var showChatPanel = UserDefaults.standard.object(forKey: "padsync.mac.showChat") as? Bool ?? true
    var pausedForScroll = false
    var activeSectionId: String?

    @ObservationIgnored private let store: MacStore
    @ObservationIgnored private let artifactMaker: ArtifactMaker
    @ObservationIgnored private var observation: Task<Void, Never>?
    @ObservationIgnored private var loadingPDFs = Set<String>()
    @ObservationIgnored private var loadingArtifacts = Set<String>()

    init(notebookId: String, store: MacStore, artifactMaker: ArtifactMaker) {
        self.notebookId = notebookId
        self.chat = MacChatModel(scopeId: notebookId)
        self.store = store
        self.artifactMaker = artifactMaker
        self.chat.contextProvider = { [weak self] scope in
            guard let self else { return .init() }
            return await self.buildChatContext(scope: scope)
        }
        chat.onToggleDialogue = { [weak self] on in self?.setDialogue(on) }
        observeNotebook()
    }

    // Both the page indicators and the upload use the same selection. While following,
    // the Mac viewport's centre can be a different page from the iPad's anchor.
    func contextSections(_ scope: MacChatModel.ContextScope) -> [SectionBundle] {
        switch scope {
        case .none: return []
        case .wholeNotebook: return Array(sections.prefix(8))
        case .activePage:
            let id = remoteFollowTarget?.sectionId ?? activeSectionId
            return (id.flatMap { sectionIndex[$0] }.map { sections[$0] } ?? sections.first).map { [$0] } ?? []
        }
    }

    func screenPages(_ view: LiveViewFrame) -> [SectionBundle] {
        let ids = view.screen.isEmpty ? [view.sectionId] : Array(view.screen.keys)
        return ids.compactMap { sectionIndex[$0] }.sorted().map { sections[$0] }
    }

    func buildChatContext(scope: MacChatModel.ContextScope) async -> MacChatModel.PageContext {
        let targetSections = contextSections(scope)
        guard !targetSections.isEmpty else { return .init() }

        let pdfs = pdfDocuments.mapValues(SendablePDFDoc.init)
        let arts = artifactDocuments.mapValues(SendablePDFDoc.init)
        let rendered: [JSONValue] = await Task.detached(priority: .userInitiated) {
            var files: [JSONValue] = []
            for sec in targetSections {
                var textParts: [String] = ["# \(sec.title)"]
                for t in sec.texts where !t.text.isEmpty { textParts.append(t.text) }
                if let pdfText = sec.entity.data["pdf"]?["text"]?.string, !pdfText.isEmpty {
                    textParts.append(pdfText)
                }
                if textParts.count > 1 {
                    files.append(.object([
                        "path": .string("pages/page-\(sec.index + 1).md"),
                        "mime": .string("text/markdown"),
                        "text": .string(textParts.joined(separator: "\n\n")),
                    ]))
                }
                // Include a snapshot for the first three pages and any page without a text attachment.
                if sec.index < 3 || scope == .activePage || textParts.count == 1 {
                    var effectivePDF = sec.pdfRef
                    if effectivePDF == nil, let rev = sec.layoutRevision, arts[rev] != nil {
                        effectivePDF = QuartzRenderer.PdfPageRef(documentId: "art:\(rev)", page: 1, pdfWidth: sec.width, height: sec.height)
                    }
                    let spec = QuartzRenderer.PageSpec(
                        width: sec.width,
                        height: sec.height,
                        template: sec.template,
                        pdf: effectivePDF,
                        strokes: sec.strokes,
                        texts: sec.texts,
                        images: sec.images
                    )
                    if let png = QuartzRenderer.renderPNG(page: spec, scale: 1.0, pdfProvider: { key in
                        key.hasPrefix("art:") ? arts[String(key.dropFirst(4))]?.document : pdfs[key]?.document
                    }) {
                        files.append(.object([
                            "path": .string("pages/page-\(sec.index + 1).png"),
                            "mime": .string("image/png"),
                            "base64": .string(png.base64EncodedString()),
                        ]))
                    }
                }
            }
            return files
        }.value
        let label = scope == .activePage
            ? (targetSections.first?.title ?? "Current page")
            : "\(targetSections.count) page\(targetSections.count == 1 ? "" : "s")"
        return .init(files: rendered, label: label, scope: scope == .activePage ? "section" : "notebook",
                     sectionIds: targetSections.map(\.id))
    }

    deinit { observation?.cancel() }

    private func observeNotebook() {
        let nbId = notebookId
        let db = store.database
        observation = Task { [weak self] in
            // Scope observation to this notebook's content rows only so presence heartbeats and
            // writes to other notebooks/cards/sources never re-read or re-compile strokes.
            let stamps = ValueObservation.tracking { raw -> String in
                let row = try Row.fetchOne(
                    raw,
                    sql: """
                    SELECT count(*) AS c,
                           coalesce(max(hlc), '') AS m,
                           coalesce(sum(deleted), 0) AS d
                    FROM entity
                    WHERE (id = ? AND kind = 'notebook')
                       OR (notebookId = ? AND kind IN ('section', 'stroke', 'textbox', 'image'))
                    """,
                    arguments: [nbId, nbId]
                )
                let c: Int = row?["c"] ?? 0
                let m: String = row?["m"] ?? ""
                let d: Int = row?["d"] ?? 0
                return "\(c)|\(m)|\(d)"
            }.removeDuplicates().values(in: db.writer)
            do {
                for try await _ in stamps {
                    let (nbTitle, bundles) = try await db.writer.read { raw in
                        try Self.readNotebook(raw, notebookId: nbId)
                    }
                    guard let self else { break }
                    self.title = nbTitle
                    self.sectionIndex = Dictionary(uniqueKeysWithValues: bundles.enumerated().map { ($1.id, $0) })
                    self.sections = bundles
                    self.sectionsRevision &+= 1
                    self.loaded = true
                    if self.activeSectionId == nil { self.activeSectionId = bundles.first?.id }
                    self.warmAssets(for: bundles)
                }
            } catch {}
        }
    }

    nonisolated static func readNotebook(_ db: Database, notebookId: String) throws -> (String, [SectionBundle]) {
        let nb = try Entity.fetchOne(db, key: notebookId)
        let nbTitle = nb?.data["title"]?.string ?? "Untitled notebook"

        let rawSections = try Entity.fetchAll(
            db,
            sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'section' AND deleted = 0",
            arguments: [notebookId]
        ).sorted { a, b in
            let oa = a.data["order"]?.double ?? 0
            let ob = b.data["order"]?.double ?? 0
            return oa != ob ? oa < ob : Library.codeUnitCompare(a.id, b.id) < 0
        }

        let rawStrokes = try Entity.fetchAll(
            db,
            sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'stroke' AND deleted = 0",
            arguments: [notebookId]
        )
        let rawTexts = try Entity.fetchAll(
            db,
            sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'textbox' AND deleted = 0",
            arguments: [notebookId]
        )
        let rawImages = try Entity.fetchAll(
            db,
            sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'image' AND deleted = 0",
            arguments: [notebookId]
        )

        let strokesBySection = Dictionary(grouping: rawStrokes, by: \.parentId)
        let textsBySection = Dictionary(grouping: rawTexts, by: \.parentId)
        let imagesBySection = Dictionary(grouping: rawImages, by: \.parentId)

        var bundles: [SectionBundle] = []
        bundles.reserveCapacity(rawSections.count)

        for (index, sec) in rawSections.enumerated() {
            bundles.append(makeBundle(sec, index: index, strokes: strokesBySection[sec.id] ?? [], texts: textsBySection[sec.id] ?? [], images: imagesBySection[sec.id] ?? []))
        }
        return (nbTitle, bundles)
    }

    private final class CompiledStrokeBox: @unchecked Sendable {
        let compiled: QuartzRenderer.CompiledStroke
        init(_ compiled: QuartzRenderer.CompiledStroke) { self.compiled = compiled }
    }

    private nonisolated(unsafe) static let compiledStrokeCache: NSCache<NSString, CompiledStrokeBox> = {
        let c = NSCache<NSString, CompiledStrokeBox>()
        c.countLimit = 40_000
        return c
    }()

    private nonisolated static func cachedCompiledStroke(
        id: String,
        hlc: String,
        spec: QuartzRenderer.StrokeSpec
    ) -> QuartzRenderer.CompiledStroke? {
        if !hlc.isEmpty {
            let key = "\(id)|\(hlc)" as NSString
            if let hit = compiledStrokeCache.object(forKey: key) {
                return hit.compiled
            }
            guard let compiled = QuartzRenderer.compileStroke(spec) else { return nil }
            compiledStrokeCache.setObject(CompiledStrokeBox(compiled), forKey: key)
            return compiled
        }
        return QuartzRenderer.compileStroke(spec)
    }

    /// One page's drawing data from its section row and its strokes, text boxes and images.
    nonisolated static func makeBundle(_ sec: Entity, index: Int, strokes strokeRows: [Entity], texts textRows: [Entity], images imageRows: [Entity]) -> SectionBundle {
        let d = sec.data
        let title = d["title"]?.string ?? "Page \(index + 1)"
        let template = d["template"]?.string ?? "dots"
        var pdfRef: QuartzRenderer.PdfPageRef?
        if let pdf = d["pdf"]?.object,
           let docId = pdf["documentId"]?.string,
           let page = pdf["page"]?.int {
            let pdfW = pdf["width"]?.double ?? 1376
            let pdfH = pdf["height"]?.double ?? 1948
            pdfRef = QuartzRenderer.PdfPageRef(documentId: docId, page: Int(page), pdfWidth: pdfW, height: pdfH)
        }

        let secStrokes = strokeRows
        var strokes: [QuartzRenderer.StrokeSpec] = []
        var compiledStrokes: [QuartzRenderer.CompiledStroke] = []
        strokes.reserveCapacity(secStrokes.count)
        compiledStrokes.reserveCapacity(secStrokes.count)
        for s in secStrokes {
            guard let ptsArr = s.data["pts"]?.array else { continue }
            let pts = ptsArr.compactMap(\.double)
            guard pts.count >= 4 else { continue }
            let stride = pts.count % 6 == 0 ? 6 : 4
            let spec = QuartzRenderer.StrokeSpec(
                tool: s.data["tool"]?.string ?? "pen",
                color: s.data["color"]?.string ?? "#111827",
                size: s.data["size"]?.double ?? 3.2,
                opacity: 1.0,
                pts: pts,
                stride: stride
            )
            strokes.append(spec)
            if let compiled = Self.cachedCompiledStroke(id: s.id, hlc: s.hlc, spec: spec) {
                compiledStrokes.append(compiled)
            }
        }

        let secTexts = textRows
        let texts: [QuartzRenderer.TextBoxSpec] = secTexts.compactMap { t in
            guard let text = t.data["text"]?.string else { return nil }
            return QuartzRenderer.TextBoxSpec(
                x: t.data["x"]?.double ?? 40,
                y: t.data["y"]?.double ?? 40,
                w: t.data["w"]?.double ?? 320,
                text: text,
                fontSize: t.data["fontSize"]?.double ?? 18,
                color: t.data["color"]?.string ?? "#111827"
            )
        }

        let secImages = imageRows
        let images: [QuartzRenderer.ImageSpec] = secImages.compactMap { im in
            guard let src = im.data["src"]?.string else { return nil }
            return QuartzRenderer.ImageSpec(
                x: im.data["x"]?.double ?? 40,
                y: im.data["y"]?.double ?? 40,
                w: im.data["w"]?.double ?? 200,
                h: im.data["h"]?.double ?? 200,
                src: src
            )
        }

        let maxChildHLC = (secStrokes.map(\.hlc) + secTexts.map(\.hlc) + secImages.map(\.hlc)).max() ?? ""
        let settledKey = "\(sec.hlc)|\(secStrokes.count)|\(secTexts.count)|\(secImages.count)|\(maxChildHLC)"

        let inkBottom = Self.maxStrokeY(strokes)
        let textBottom = texts.map { $0.y + 80 }.max() ?? 0
        let imageBottom = images.map { $0.y + $0.h }.max() ?? 0
        let minH = d["minHeight"]?.double ?? 1100
        let hasPrinted = LayoutRevision.hasPrintedContent(d)
        let rev = hasPrinted ? LayoutRevision.revision(d, index: index) : nil
        let cachedArtHeight = rev.flatMap { LayoutArtifacts.cached($0)?.geometry.snapshotHeight } ?? 0
        let height = ceil(max(minH, pdfRef?.height ?? 0, cachedArtHeight, inkBottom + 48, textBottom + 48, imageBottom + 48))

        return SectionBundle(
            id: sec.id,
            index: index,
            entity: sec,
            title: title,
            template: template,
            width: 1376,
            height: height,
            pdfRef: pdfRef,
            strokes: strokes,
            compiledStrokes: compiledStrokes,
            texts: texts,
            images: images,
            hasPrintedContent: hasPrinted,
            layoutRevision: rev,
            settledKey: settledKey
        )
    }

    nonisolated static func maxStrokeY(_ strokes: [QuartzRenderer.StrokeSpec]) -> Double {
        var m = 0.0
        for s in strokes {
            let step = max(4, s.stride)
            var i = 1
            while i < s.pts.count {
                if s.pts[i] > m { m = s.pts[i] }
                i += step
            }
        }
        return m
    }

    // MARK: - Background PDF & Artifact warming

    private func warmAssets(for bundles: [SectionBundle]) {
        // 1. PDF documents
        let docIds = Set(bundles.compactMap { $0.pdfRef?.documentId })
        for docId in docIds where pdfDocuments[docId] == nil && !loadingPDFs.contains(docId) {
            loadingPDFs.insert(docId)
            Task { [weak self] in
                guard let self else { return }
                defer { self.loadingPDFs.remove(docId) }
                guard let url = try? await self.store.pdfURL(documentId: docId) else { return }
                let box = await Task.detached(priority: .userInitiated) {
                    CGPDFDocument(url as CFURL).map(SendablePDFDoc.init)
                }.value
                if let box {
                    self.pdfDocuments[docId] = box.document
                    self.documentsRevision &+= 1
                }
            }
        }

        // 2. Canonical LayoutArtifacts for printed Markdown/HTML sections
        for sec in bundles where sec.hasPrintedContent {
            guard let rev = sec.layoutRevision,
                  artifactDocuments[rev] == nil,
                  !loadingArtifacts.contains(rev) else { continue }
            loadingArtifacts.insert(rev)
            Task { [weak self] in
                guard let self else { return }
                defer { self.loadingArtifacts.remove(rev) }
                guard let art = await self.store.produceArtifactIfMissing(for: sec.entity, index: sec.index, using: self.artifactMaker) else { return }
                let box = await Task.detached(priority: .userInitiated) {
                    CGPDFDocument(art.pdf as CFURL).map(SendablePDFDoc.init)
                }.value
                if let box {
                    self.artifactDocuments[rev] = box.document
                    self.documentsRevision &+= 1
                }
            }
        }
    }

    /// Live strokes arriving over WebSocket for a specific section right now.
    func liveStrokes(for sectionId: String) -> [QuartzRenderer.StrokeSpec] {
        store.liveStrokes.values
            .filter { $0.notebookId == notebookId && $0.sectionId == sectionId }
            .map {
                QuartzRenderer.StrokeSpec(tool: $0.tool, color: $0.color, size: $0.size, opacity: 1.0, pts: $0.pts, stride: $0.pts.count % 6 == 0 ? 6 : 4)
            }
    }

    /// True if the iPad actively wrote or scrolled in this notebook within the last 15 seconds.
    var iPadRecentlyActive: Bool {
        guard let view = store.latestRemoteView, view.notebookId == notebookId,
              let at = store.lastRemoteActivityAt else { return false }
        return Date.now.timeIntervalSince(at) < 15
    }

    var remoteFollowTarget: LiveViewFrame? {
        guard followIPad, let v = store.latestRemoteView, v.notebookId == notebookId else { return nil }
        return v
    }

    // MARK: - Native Quartz Vector PDF Export & Section PNG Copy

    func buildVectorPDFData() async -> Data? {
        let snapshotSections = sections
        let pdfs = pdfDocuments.mapValues(SendablePDFDoc.init)
        let arts = artifactDocuments.mapValues(SendablePDFDoc.init)
        return await Task.detached(priority: .userInitiated) {
            let specs: [QuartzRenderer.PageSpec] = snapshotSections.map { sec in
                var effectivePDF = sec.pdfRef
                if effectivePDF == nil, let rev = sec.layoutRevision, arts[rev] != nil {
                    effectivePDF = QuartzRenderer.PdfPageRef(documentId: "art:\(rev)", page: 1, pdfWidth: sec.width, height: sec.height)
                }
                return QuartzRenderer.PageSpec(
                    width: sec.width,
                    height: sec.height,
                    template: sec.template,
                    pdf: effectivePDF,
                    strokes: sec.strokes,
                    texts: sec.texts,
                    images: sec.images
                )
            }
            return QuartzRenderer.buildVectorPDF(pages: specs) { key in
                if key.hasPrefix("art:") {
                    return arts[String(key.dropFirst(4))]?.document
                }
                return pdfs[key]?.document
            }
        }.value
    }

    func exportVectorPDFWithSavePanel() async {
        statusMessage = "Exporting vector PDF…"
        defer { statusMessage = nil }
        guard let data = await buildVectorPDFData() else { return }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.pdf]
        let safeName = title.replacingOccurrences(of: "/", with: "-")
        panel.nameFieldStringValue = "\(safeName).pdf"
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        try? data.write(to: dest, options: .atomic)
    }

    func copySectionPNGToClipboard(sectionId: String?) async {
        guard let target = sections.first(where: { $0.id == sectionId }) ?? sections.first else { return }
        let pdfs = pdfDocuments.mapValues(SendablePDFDoc.init)
        let arts = artifactDocuments.mapValues(SendablePDFDoc.init)
        let png = await Task.detached(priority: .userInitiated) { () -> Data? in
            var effectivePDF = target.pdfRef
            if effectivePDF == nil, let rev = target.layoutRevision, arts[rev] != nil {
                effectivePDF = QuartzRenderer.PdfPageRef(documentId: "art:\(rev)", page: 1, pdfWidth: target.width, height: target.height)
            }
            let spec = QuartzRenderer.PageSpec(
                width: target.width,
                height: target.height,
                template: target.template,
                pdf: effectivePDF,
                strokes: target.strokes,
                texts: target.texts,
                images: target.images
            )
            return QuartzRenderer.renderPNG(page: spec, scale: 2.0) { key in
                key.hasPrefix("art:") ? arts[String(key.dropFirst(4))]?.document : pdfs[key]?.document
            }
        }.value
        guard let png else { return }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setData(png, forType: .png)
        statusMessage = "Copied page image"
        Task {
            try? await Task.sleep(for: .seconds(1.8))
            if statusMessage == "Copied page image" { statusMessage = nil }
        }
    }
}


// MARK: - The iPad's notebook mic and subtitles (src/lib/dialogue.ts)
extension MacNotebookModel {
    private func publish(_ id: String, _ fields: [String: JSONValue], deleted: Bool = false) {
        var data = fields
        data["at"] = .int(Int64(Date.now.timeIntervalSince1970 * 1000))
        if id.hasPrefix("dialogue-status-") {
            var frame = data.mapValues(\.any)
            frame["t"] = "dialogue"
            frame["notebookId"] = notebookId
            _ = store.socket.sendFrame(frame)
        }
        let row = Entity(id: id, kind: .presence, notebookId: notebookId, parentId: "",
                         data: .object(data), hlc: "", deleted: deleted, dirty: true)
        do {
            try store.database.save([row])
            store.sync.requestSync(reason: "dialogue")
        } catch { chat.error = error.localizedDescription }
    }

    func setDialogue(_ on: Bool) {
        publish("dialogue-on-\(notebookId)", ["deviceKind": .string("dialogue"), "on": .bool(on),
                                            "by": .string(store.database.device)])
    }

    func publishFocus(closed: Bool = false) {
        let device = store.database.device
        publish("chatfocus-\(device)", ["deviceKind": .string("chat"), "device": .string(device),
                                       "chatThreadId": .string(chat.selectedThreadId ?? "")], deleted: closed)
    }

    func publishStatus(closed: Bool = false) {
        let device = store.database.device
        let engine = chat.dialogue
        let phase = closed || engine.phase == .idle ? "off" : engine.phase == .recording ? "hearing" : engine.phase.rawValue
        publish("dialogue-status-\(device)", ["deviceKind": .string("dialogue"), "device": .string(device),
            "phase": .string(phase), "caption": .string(closed ? "" : String(engine.caption.prefix(2000)))])
    }

    func observeDialogue() async {
        let key = "dialogue-on-\(notebookId)"
        let controls = ValueObservation.tracking { db in
            try Entity.fetchOne(db, key: key)
        }.removeDuplicates().values(in: store.database.writer)
        do {
            for try await row in controls {
                guard !Task.isCancelled, let row, !row.deleted,
                      row.data["deviceKind"]?.string == "dialogue",
                      let sender = row.data["by"]?.string, sender != store.database.device else { continue }
                if row.data["on"]?.bool != true {
                    chat.stopDialogue()
                } else if let at = row.data["at"]?.double,
                          abs(Date.now.timeIntervalSince1970 * 1000 - at) < 30_000 {
                    // Never open the microphone for an old switch left on after a crash.
                    if row.data["interrupt"] != nil { chat.interruptDialogue() }
                    else { chat.dialogue.start() }
                }
            }
        } catch { if !Task.isCancelled { chat.error = error.localizedDescription } }
    }
}
