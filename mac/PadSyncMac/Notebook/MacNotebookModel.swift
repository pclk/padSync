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
        var height: Double
        let pdfRef: QuartzRenderer.PdfPageRef?
        var strokeIDs: [String] = []
        let strokes: [QuartzRenderer.StrokeSpec]
        let compiledStrokes: [QuartzRenderer.CompiledStroke]
        let texts: [QuartzRenderer.TextBoxSpec]
        let images: [QuartzRenderer.ImageSpec]
        var objects: [NotebookObject] = []
        let hasPrintedContent: Bool
        let layoutRevision: String?
        /// O(1) fingerprint of settled ink/text/images so `SectionSettledInkView` skips redundant redraws.
        let settledKey: String
        var lastActivity: Int64 = 0
        var artifactHeight: Double?
    }

    let notebookId: String
    let chat: MacChatModel
    let editor: MacNotebookEditor
    private(set) var title: String = "Notebook"
    private(set) var sections: [SectionBundle] = []
    @ObservationIgnored private var sectionIndex: [String: Int] = [:]
    private(set) var sectionsRevision: Int = 0
    private(set) var pdfDocuments: [String: CGPDFDocument] = [:]
    private(set) var artifactDocuments: [String: CGPDFDocument] = [:]
    /// Where each printed page's drop-downs are, by its layout revision (NotebookFold).
    @ObservationIgnored private(set) var artifactFolds: [String: [ArtifactGeometry.Fold]] = [:]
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
    var activePage: SectionBundle? {
        guard let id = activeSectionId, let index = sectionIndex[id] else { return nil }
        return sections[index]
    }
    struct Jump: Equatable {
        let token = UUID()
        let section: String
        let offset: Double
    }
    var jump: Jump?
    var findPages = 0
    /// What ⌘K asks the open page to do, through the same code as its own buttons.
    struct ViewRequest: Equatable {
        enum Kind: Equatable { case visit(String), fitWidth, follow }
        let token = UUID()
        let kind: Kind
    }
    private(set) var request: ViewRequest?
    func ask(_ kind: ViewRequest.Kind) { request = ViewRequest(kind: kind) }
    /// How far into a page the window's top is, for opening the same place on the iPad.
    func innerOffset(_ section: String) -> Double {
        guard let column, let top = column.yOffset(for: section, innerOffsetY: 0) else { return 0 }
        return max(0, Double(column.visibleRect.minY - top + MacNotebookCanvas.jumpInset))
    }
    var ignoreFramesThrough: Int64 = 0
    func requestJump(_ section: String, offset: Double) {
        ignoreFramesThrough = max(store.latestRemoteView?.at ?? 0, Int64(Date.now.timeIntervalSince1970 * 1000))
        activeSectionId = section
        jump = Jump(section: section, offset: offset)
    }
    @ObservationIgnored weak var column: NotebookColumnView?

    @ObservationIgnored private let store: MacStore
    @ObservationIgnored private let artifactMaker: ArtifactMaker
    @ObservationIgnored private var observation: Task<Void, Never>?
    private var loadingPDFs = Set<String>()
    private var loadingArtifacts = Set<String>()

    init(notebookId: String, store: MacStore, artifactMaker: ArtifactMaker) {
        self.notebookId = notebookId
        self.editor = MacNotebookEditor(book: notebookId, store: store)
        self.chat = MacChatModel(scopeId: notebookId)
        self.chat.contextScope = .screen
        self.store = store
        self.artifactMaker = artifactMaker
        self.chat.contextProvider = { [weak self] scope in
            guard let self, !self.loaded || !self.sections.isEmpty else { return .init() }
            return try await self.buildChatContext(scope: scope)
        }
        chat.onToggleDialogue = { [weak self] on in self?.setDialogue(on) }
        observeNotebook()
    }

    var contextOptions = NotebookContextOptions()
    var lecture: JSONValue?

    func restorePassage(_ passage: JSONValue?) {
        if contextOptions.restoredIDs != nil {
            contextOptions.clearRestoredInk()
            contextOptions.selectionPage = nil
            if chat.contextScope == .selection { chat.contextScope = .screen }
        }
        guard let passage, let page = passage["sectionId"]?.string, let box = passage["box"],
              let x = box["minX"]?.jsNumber, let y = box["minY"]?.jsNumber,
              let right = box["maxX"]?.jsNumber, let bottom = box["maxY"]?.jsNumber,
              right >= x, bottom >= y else { return }
        contextOptions.restoredBox = CGRect(x: x, y: y, width: max(1, right - x), height: max(1, bottom - y))
        contextOptions.restoredIDs = Set(passage["ids"]?.array?.compactMap(\.string) ?? [])
        contextOptions.selectionPage = page
        contextOptions.highlighted = ""
        contextOptions.lasso = []
        chat.contextScope = .selection
        showChatPanel = true
    }

    func screenPages(_ view: LiveViewFrame) -> [SectionBundle] {
        let ids = view.screen.isEmpty ? [view.sectionId] : Array(view.screen.keys)
        return ids.compactMap { sectionIndex[$0] }.sorted().map { sections[$0] }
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
            }.removeDuplicates().values(in: db.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await _ in stamps {
                    let (nbTitle, bundles) = try await db.writer.read { raw in
                        try Self.readNotebook(raw, notebookId: nbId)
                    }
                    guard let self else { break }
                    self.title = nbTitle
                    let oldIndex = self.activeSectionId.flatMap { self.sectionIndex[$0] }
                    self.sectionIndex = Dictionary(uniqueKeysWithValues: bundles.enumerated().map { ($1.id, $0) })
                    self.sections = bundles
                    if let selected = self.editor.selection {
                        if let index = self.sectionIndex[selected.row.parentId] {
                            self.editor.reconcile(bundles[index].objects.first { $0.row.id == selected.row.id })
                        } else { self.editor.select(nil) }
                    }
                    self.store.retireSavedInk(in: nbId) { section, stroke in
                        guard let index = self.sectionIndex[section] else { return false }
                        return bundles[index].strokeIDs.contains(stroke)
                    }
                    self.sectionsRevision &+= 1
                    self.loaded = true
                    if self.activeSectionId == nil {
                        self.activeSectionId = bundles.first?.id
                    } else if let oldIndex, let id = self.activeSectionId, self.sectionIndex[id] == nil {
                        // The page was removed. An unknown live iPad page, by contrast, may still be syncing.
                        if bundles.isEmpty { self.activeSectionId = nil }
                        else { self.requestJump(bundles[min(oldIndex, bundles.count - 1)].id, offset: 0) }
                    }
                    self.warmAssets(for: bundles)
                }
            } catch {}
        }
    }

    nonisolated static func readNotebook(_ db: Database, notebookId: String) throws -> (String, [SectionBundle]) {
        let nb = try Entity.fetchOne(db, key: notebookId)
        let nbTitle = MacWeekPage.title(nb?.data ?? .null)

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
        var strokeIDs: [String] = []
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
            strokeIDs.append(s.id)
            strokes.append(spec)
            if let compiled = Self.cachedCompiledStroke(id: s.id, hlc: s.hlc, spec: spec) {
                compiledStrokes.append(compiled)
            }
        }

        // Same back-to-front order as Quartz. Keep the row identity for hit-testing and edits.
        let objects = (imageRows + textRows).compactMap(NotebookObject.init)
        let images = objects.compactMap(\.image)
        let texts = objects.compactMap(\.text)

        let maxChildHLC = (secStrokes.map(\.hlc) + textRows.map(\.hlc) + imageRows.map(\.hlc)).max() ?? ""
        let settledKey = "\(sec.hlc)|\(secStrokes.count)|\(textRows.count)|\(imageRows.count)|\(maxChildHLC)"

        let inkBottom = Self.maxStrokeY(strokes)
        let textBottom = objects.filter { $0.row.kind == .textbox }
            .map { max($0.frame.minY + 120, $0.frame.maxY) }.max() ?? 0
        let imageBottom = images.map { $0.y + $0.h }.max() ?? 0
        let minH = d["minHeight"]?.double ?? 0
        let hasPrinted = LayoutRevision.hasPrintedContent(d)
        let rev = hasPrinted ? LayoutRevision.revision(d, index: index) : nil
        let geometry = rev.flatMap { LayoutArtifacts.cached($0)?.geometry }
        // Match iPad SectionView growth so signed offsets agree across page boundaries.
        let height = ceil(max(minH, pdfRef?.height ?? 0, (geometry?.contentHeight ?? 0) + 80, inkBottom + 360, textBottom + 200, imageBottom + 200))

        return SectionBundle(
            id: sec.id,
            index: index,
            entity: sec,
            title: title,
            template: template,
            width: 1376,
            height: height,
            pdfRef: pdfRef,
            strokeIDs: strokeIDs,
            strokes: strokes,
            compiledStrokes: compiledStrokes,
            texts: texts,
            images: images,
            objects: objects,
            hasPrintedContent: hasPrinted,
            layoutRevision: rev,
            settledKey: settledKey,
            lastActivity: HLC.wall(max(sec.hlc, maxChildHLC)) ?? 0,
            artifactHeight: geometry?.snapshotHeight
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
                    // First open can precede the layout artifact. Adopt its real height once ready.
                    if let i = self.sections.firstIndex(where: { $0.layoutRevision == rev }) {
                        self.sections[i].artifactHeight = art.geometry.snapshotHeight
                        let h = ceil(art.geometry.contentHeight + 80)
                        if self.sections[i].height < h { self.sections[i].height = h }
                    }
                    self.artifactFolds[rev] = art.geometry.folds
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
        guard followIPad, !editor.isEditing, let v = store.latestRemoteView, v.at > ignoreFramesThrough, v.notebookId == notebookId else { return nil }
        return v
    }

    /// The drop-down under a point of a page, in the page's units, with a little slack.
    func fold(on section: String, at p: CGPoint) -> (page: Entity, fold: ArtifactGeometry.Fold)? {
        guard let page = sections.first(where: { $0.id == section }), let rev = page.layoutRevision,
              let hit = artifactFolds[rev]?.first(where: { CGRect(x: $0.x, y: $0.y, width: $0.w, height: $0.h).insetBy(dx: -4, dy: -4).contains(p) }) else { return nil }
        return (page.entity, hit)
    }

    /// The iPad's screen in this notebook, for the chat to send. It stays the iPad's while this Mac has
    /// scrolled away; nil when the iPad is elsewhere, and the chat sends this Mac's screen instead.
    var iPadScreen: LiveViewFrame? {
        guard let v = store.latestRemoteView, v.notebookId == notebookId,
              v.screen.keys.contains(where: { sectionIndex[$0] != nil }) else { return nil }
        return v
    }

    enum PageState: Equatable { case loading, ready, failed }

    func pageState(_ page: SectionBundle) -> PageState {
        if let pdf = page.pdfRef {
            if loadingPDFs.contains(pdf.documentId) { return .loading }
            return pdfDocuments[pdf.documentId]?.page(at: pdf.page) == nil ? .failed : .ready
        }
        if let rev = page.layoutRevision {
            if loadingArtifacts.contains(rev) { return .loading }
            return artifactDocuments[rev]?.page(at: 1) == nil ? .failed : .ready
        }
        return .ready
    }

    var pendingPages: [SectionBundle] { sections.filter { pageState($0) != .ready } }
    func retryPages() {
        for page in pendingPages where pageState(page) == .failed {
            if let ref = page.pdfRef { pdfDocuments[ref.documentId] = nil }
            if let rev = page.layoutRevision { artifactDocuments[rev] = nil }
        }
        statusMessage = nil
        warmAssets(for: sections)
    }

    private func waitForAssets(sectionID: String?) async -> Bool {
        let deadline = Date.now.addingTimeInterval(120)
        repeat {
            if loaded {
                let pages = sectionID.map { id in sections.filter { $0.id == id } } ?? sections
                guard !pages.isEmpty else { return false }
                let states = pages.map { pageState($0) }
                if states.contains(.failed) { return false }
                if !states.contains(.loading) { return true }
            }
            do { try await Task.sleep(for: .milliseconds(60)) } catch { return false }
        } while Date.now < deadline
        return false
    }

    static func exportError(_ message: String = "Some pages are unavailable. Retry loading them before exporting.") {
        Task { await PadDialog.present("Couldn’t export the complete document", message: message, warning: true) }
    }

    // MARK: - Native Quartz Vector PDF Export & Section PNG Copy

    func buildVectorPDFData() async -> Data? {
        guard await waitForAssets(sectionID: nil) else { return nil }
        let snapshotSections = sections
        let pdfs = pdfDocuments.mapValues(SendablePDFDoc.init)
        var arts = artifactDocuments.mapValues(SendablePDFDoc.init)
        // A page with drop-downs is followed by one of what they hold: a PDF can't open them.
        var opened: [String: Double] = [:]
        for sec in snapshotSections where sec.hasPrintedContent {
            guard let made = try? await artifactMaker.opened(sec.entity, index: sec.index),
                  let doc = CGDataProvider(data: made.pdf as CFData).flatMap(CGPDFDocument.init) else { continue }
            arts["open:\(sec.id)"] = SendablePDFDoc(doc)
            opened[sec.id] = made.height
        }
        return await Task.detached(priority: .userInitiated) { [arts, opened] in
            let specs: [QuartzRenderer.PageSpec] = snapshotSections.flatMap { sec in
                var effectivePDF = sec.pdfRef
                if effectivePDF == nil, let rev = sec.layoutRevision, arts[rev] != nil {
                    effectivePDF = QuartzRenderer.PdfPageRef(documentId: "art:\(rev)", page: 1, pdfWidth: sec.width, height: sec.artifactHeight ?? sec.height)
                }
                let page = QuartzRenderer.PageSpec(
                    width: sec.width,
                    height: sec.height,
                    template: sec.template,
                    pdf: effectivePDF,
                    strokes: sec.strokes,
                    compiledStrokes: sec.compiledStrokes,
                    texts: sec.texts,
                    images: sec.images
                )
                guard let height = opened[sec.id] else { return [page] }
                return [page, QuartzRenderer.PageSpec(width: sec.width, height: height, template: "plain",
                                                      pdf: .init(documentId: "art:open:\(sec.id)", page: 1, pdfWidth: sec.width, height: height),
                                                      strokes: [], compiledStrokes: [], texts: [], images: [])]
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
        guard let data = await buildVectorPDFData() else { return Self.exportError() }
        let panel = NSSavePanel()
        panel.allowedContentTypes = [.pdf]
        let safeName = title.replacingOccurrences(of: "/", with: "-")
        panel.nameFieldStringValue = "\(safeName).pdf"
        guard panel.runModal() == .OK, let dest = panel.url else { return }
        do { try data.write(to: dest, options: .atomic) } catch { Self.exportError(error.localizedDescription) }
    }

    func copySectionPNGToClipboard(sectionId: String?) async {
        guard await waitForAssets(sectionID: sectionId) else {
            statusMessage = "Page unavailable. Retry before copying."
            return
        }
        guard let target = sections.first(where: { $0.id == sectionId }) ?? sections.first else { return }
        let pdfs = pdfDocuments.mapValues(SendablePDFDoc.init)
        let arts = artifactDocuments.mapValues(SendablePDFDoc.init)
        let png = await Task.detached(priority: .userInitiated) { () -> Data? in
            var effectivePDF = target.pdfRef
            if effectivePDF == nil, let rev = target.layoutRevision, arts[rev] != nil {
                effectivePDF = QuartzRenderer.PdfPageRef(documentId: "art:\(rev)", page: 1, pdfWidth: target.width, height: target.artifactHeight ?? target.height)
            }
            let spec = QuartzRenderer.PageSpec(
                width: target.width,
                height: target.height,
                template: target.template,
                pdf: effectivePDF,
                strokes: target.strokes,
                compiledStrokes: target.compiledStrokes,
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
        }.removeDuplicates().values(in: store.database.writer, bufferingPolicy: .bufferingNewest(1))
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
