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
        /// Its drop-downs, opened in the page (PadData.PageOpening): everything above is as it shows with
        /// them so. Nil until the page and its fold sheet are both here, all closed.
        var opening: PageOpening?
        var dividers: [PageOpening.Divider] {
            FoldSheet.column(of: entity.data) > 0 ? opening?.dividers ?? [] : []
        }

        var writingLineHeight: Double {
            switch template {
            case "dots", "grid", "lines-narrow": 28
            case "graph", "grid-small", "dots-small": 20
            case "dots-large": 44
            case "lines-wide", "grid-large", "checklist": 48
            case "college": 32
            case "legal": 34
            case "isometric", "isometric-dots": 30
            default: 36
            }
        }
        /// What's written on closed ones, which isn't among the page's ink.
        var foldedIDs: Set<String> = []
        /// The document it's drawn from in `artifactDocuments`: the page's own, or as it shows opened.
        var artifactKey: String?
        /// Every drop-down's line, for the canvas to mark and a click to find.
        var lines: [PageOpening.Line] = []
        /// The closed ones with something written behind them.
        var hiding: Set<Int> = []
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

    func typeInChat(_ text: String) {
        if !editor.isEditing, let view = store.latestRemoteView,
           view.notebookId == notebookId, view.deviceKind == "ipad" {
            ask(.follow)
        }
        showChatPanel = true
        chat.beginNotebookDraft()
        chat.draft += text
        chat.focusRequested = true
    }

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
    @ObservationIgnored private var loadingSheets = Set<String>()
    /// Pages whose fold sheet couldn't be had: asked for again when a line is pressed.
    @ObservationIgnored private var withoutSheet = Set<String>()
    /// Openings that couldn't be drawn, by `artifactKey`.
    @ObservationIgnored private var undrawn = Set<String>()

    init(notebookId: String, store: MacStore, artifactMaker: ArtifactMaker, chatClient: MacChatClient = MacChatClient()) {
        self.notebookId = notebookId
        self.editor = MacNotebookEditor(book: notebookId, store: store)
        self.chat = MacChatModel(scopeId: notebookId, client: chatClient)
        self.chat.contextScope = .screen
        self.store = store
        self.artifactMaker = artifactMaker
        self.chat.contextProvider = { [weak self] scope in
            guard let self, !self.loaded || !self.sections.isEmpty else { return .init() }
            return try await self.buildChatContext(scope: scope)
        }
        chat.onToggleDialogue = { [weak self] on in self?.setDialogue(on) }
        editor.shown = { [weak self] row in self?.shown(row) }
        editor.stored = { [weak self] row in self?.stored(row) ?? row }
        observeNotebook()
    }

    var contextOptions = NotebookContextOptions()
    var lecture: JSONValue?
    /// When the newest prompt shown here was sent. One from before this notebook opened is history,
    /// give or take the devices' clocks (as in useChat.ts).
    @ObservationIgnored private var lastPing = Date.now.timeIntervalSince1970 * 1000 - 60_000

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
                       OR (notebookId = ? AND kind IN ('section', 'stroke', 'textbox', 'image', 'fold'))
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
                    // A page someone just opened a line of is drawn before it changes, not blank meanwhile.
                    await self.drawOpened(bundles, changed: true)
                    self.title = nbTitle
                    let oldIndex = self.activeSectionId.flatMap { self.sectionIndex[$0] }
                    let turned = Set(bundles.filter { page in self.sectionIndex[page.id].map { self.sections[$0].artifactKey != page.artifactKey } ?? false }.map(\.id))
                    self.sectionIndex = Dictionary(uniqueKeysWithValues: bundles.enumerated().map { ($1.id, $0) })
                    self.sections = bundles
                    if let selected = self.editor.selection {
                        if let index = self.sectionIndex[selected.row.parentId] {
                            let fresh = bundles[index].objects.first { $0.row.id == selected.row.id }
                            if turned.contains(selected.row.parentId) { self.editor.select(fresh) }
                            else { self.editor.reconcile(fresh) }
                        } else { self.editor.select(nil) }
                    }
                    self.store.retireSavedInk(in: nbId) { section, stroke in
                        guard let index = self.sectionIndex[section] else { return false }
                        return bundles[index].strokeIDs.contains(stroke) || bundles[index].foldedIDs.contains(stroke)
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

        let rawFolds = try Entity.fetchAll(
            db,
            sql: "SELECT * FROM entity WHERE notebookId = ? AND kind = 'fold' AND deleted = 0",
            arguments: [notebookId]
        )
        let foldsBySection = Dictionary(grouping: rawFolds, by: \.parentId)
        let strokesBySection = Dictionary(grouping: rawStrokes, by: \.parentId)
        let textsBySection = Dictionary(grouping: rawTexts, by: \.parentId)
        let imagesBySection = Dictionary(grouping: rawImages, by: \.parentId)

        var bundles: [SectionBundle] = []
        bundles.reserveCapacity(rawSections.count)

        for (index, sec) in rawSections.enumerated() {
            // What's written on an opening is under its `fold` row.
            let folds = foldsBySection[sec.id] ?? []
            func on(_ rows: [String: [Entity]]) -> [Entity] { ([sec.id] + folds.map(\.id)).flatMap { rows[$0] ?? [] } }
            bundles.append(makeBundle(sec, index: index, strokes: on(strokesBySection), texts: on(textsBySection), images: on(imagesBySection), folds: folds))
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
            // Where it shows is part of it: a line opened above it moves it.
            let key = "\(id)|\(hlc)|\(spec.pts.count > 1 ? spec.pts[1] : 0)" as NSString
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
    nonisolated static func makeBundle(_ sec: Entity, index: Int, strokes keptStrokes: [Entity], texts keptTexts: [Entity], images keptImages: [Entity], folds: [Entity] = []) -> SectionBundle {
        let d = sec.data
        let hasPrinted = LayoutRevision.hasPrintedContent(d)
        let rev = hasPrinted ? LayoutRevision.revision(d, index: index) : nil
        let page = rev.flatMap { LayoutArtifacts.cached($0) }
        // A page rewritten without the lines that were opened still has what was written on them.
        let sheet = page.flatMap { FoldSheet.needed($0.geometry) ? LayoutArtifacts.cached(FoldSheet.revision(of: $0.revision)) : folds.isEmpty && FoldSheet.column(of: d) == 0 ? nil : $0 }
        let opening = page.flatMap { page in sheet.map { PageOpening(closed: page.geometry, sheet: $0.geometry, rows: folds.compactMap(FoldRow.init)) } }
        // Everything below is where it shows with the page's lines open as they are.
        func shown(_ rows: [Entity]) -> [Entity] {
            opening.map { o in rows.compactMap { o.shown($0, section: sec.id) } } ?? rows.filter { $0.parentId == sec.id }
        }
        let strokeRows = shown(keptStrokes), textRows = shown(keptTexts), imageRows = shown(keptImages)
        let lines = opening?.lines() ?? page.map { PageOpening.closedLines($0.geometry) } ?? []
        let kept = keptStrokes + keptTexts + keptImages, written = Set(kept.map(\.parentId)).subtracting([sec.id]), seen = Set((strokeRows + textRows + imageRows).map(\.id))
        let geometry = opening?.isOpen == true ? opening?.geometry() : page?.geometry
        let key = rev.map { rev in opening.map { OpenedPage.key(rev, $0) } ?? rev }
        var title = d["title"]?.string ?? "Page \(index + 1)"
        // An imported PDF's pages are titled with only a number (`pageName`, src/lib/pdf-meta.ts).
        if d["pdf"]?.object != nil, title.allSatisfy(\.isNumber) { title = "Page \(index + 1)" }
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
        let settledKey = "\(sec.hlc)|\(secStrokes.count)|\(textRows.count)|\(imageRows.count)|\(maxChildHLC)|\(opening?.isOpen == true ? key ?? "" : "")"

        let inkBottom = Self.maxStrokeY(strokes)
        let textBottom = objects.filter { $0.row.kind == .textbox }
            .map { max($0.frame.minY + 120, $0.frame.maxY) }.max() ?? 0
        let imageBottom = images.map { $0.y + $0.h }.max() ?? 0
        let minH = d["minHeight"]?.double ?? 0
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
            artifactHeight: geometry?.snapshotHeight,
            opening: opening,
            foldedIDs: Set(kept.lazy.map(\.id).filter { !seen.contains($0) }),
            artifactKey: key,
            lines: lines,
            hiding: opening.map { o in Set(lines.map(\.n).filter { o.hides($0, written: written) }) } ?? []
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

        // 2. Canonical LayoutArtifacts for printed Markdown/HTML sections, and what their lines open
        for sec in bundles where sec.hasPrintedContent {
            guard let rev = sec.layoutRevision, let key = sec.artifactKey, !loadingArtifacts.contains(rev), !loadingSheets.contains(rev),
                  artifactDocuments[rev] == nil || (artifactDocuments[key] == nil && !undrawn.contains(key))
                    || (sec.opening == nil && !sec.lines.isEmpty && !withoutSheet.contains(rev)) else { continue }
            loadingArtifacts.insert(rev)
            Task { [weak self] in
                guard let self else { return }
                if self.artifactDocuments[rev] == nil,
                   let art = await self.store.produceArtifactIfMissing(for: sec.entity, index: sec.index, using: self.artifactMaker),
                   let box = await Self.document(art.pdf) {
                    self.artifactDocuments[rev] = box.document
                    self.documentsRevision &+= 1
                    await self.refresh(sec.id)
                }
                // The page shows meanwhile: only its drop-downs wait for this.
                self.loadingArtifacts.remove(rev)
                guard let page = LayoutArtifacts.cached(rev), FoldSheet.needed(page.geometry) else { return }
                let sheet = FoldSheet.revision(of: rev)
                if LayoutArtifacts.cached(sheet) == nil {
                    self.loadingSheets.insert(rev)
                    defer { self.loadingSheets.remove(rev) }
                    if await self.store.produceSheetIfMissing(for: sec.entity, index: sec.index, using: self.artifactMaker) == nil {
                        self.withoutSheet.insert(rev)
                        return
                    }
                }
                await self.refresh(sec.id)
            }
        }
    }

    private nonisolated static func document(_ url: URL) async -> SendablePDFDoc? {
        await Task.detached(priority: .userInitiated) { CGPDFDocument(url as CFURL).map(SendablePDFDoc.init) }.value
    }

    /// Draws each page whose lines are open, before it's shown (`changed`: only one that was showing
    /// another way until now).
    private func drawOpened(_ bundles: [SectionBundle], changed: Bool = false) async {
        for page in bundles {
            guard let opening = page.opening, opening.isOpen, let key = page.artifactKey, let rev = page.layoutRevision, artifactDocuments[key] == nil,
                  !changed || artifactDocuments[rev] != nil else { continue }
            let made = await Task.detached(priority: .userInitiated) { () -> SendablePDFDoc? in
                guard let own = LayoutArtifacts.cached(rev) else { return nil }
                let sheet = LayoutArtifacts.cached(FoldSheet.revision(of: rev)) ?? own
                return OpenedPage.artifact(own, sheet: sheet, opening: opening).flatMap { CGPDFDocument($0.pdf as CFURL) }.map(SendablePDFDoc.init)
            }.value
            guard let made else { undrawn.insert(key); continue }
            // One drawing of a page at a time, besides its own.
            for old in artifactDocuments.keys where old.hasPrefix(rev + "+") { artifactDocuments[old] = nil }
            artifactDocuments[key] = made.document
            documentsRevision &+= 1
        }
    }

    /// Reads one page again: its layout or its fold sheet arrived after the notebook was read.
    private func refresh(_ id: String) async {
        let nb = notebookId
        guard let index = sectionIndex[id],
              let fresh = try? await store.database.writer.read({ db -> SectionBundle? in
                  guard let sec = try Entity.fetchOne(db, key: id), !sec.deleted, sec.notebookId == nb else { return nil }
                  let folds = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE parentId = ? AND kind = 'fold' AND deleted = 0", arguments: [id])
                  let parents = [id] + folds.map(\.id)
                  let rows = try Entity.filter(parents.contains(Column("parentId"))).filter(sql: "deleted = 0 AND kind IN ('stroke', 'textbox', 'image')").fetchAll(db)
                  return Self.makeBundle(sec, index: index, strokes: rows.filter { $0.kind == .stroke }, texts: rows.filter { $0.kind == .textbox },
                                         images: rows.filter { $0.kind == .image }, folds: folds)
              }) else { return }
        await drawOpened([fresh])
        guard let i = sectionIndex[id], sections[i].entity.hlc == fresh.entity.hlc else { return }
        // First open can precede the layout artifact. Adopt its real height once ready.
        sections[i] = fresh
        sectionsRevision &+= 1
    }

    // MARK: - Drop-downs, opened in the page

    /// The line of a drop-down under a point of a page, in the page's units, with a little slack.
    func line(on section: String, at p: CGPoint) -> PageOpening.Line? {
        sectionIndex[section].flatMap { sections[$0].lines.last { CGRect(x: $0.x, y: $0.y, width: $0.w, height: $0.h).insetBy(dx: -4, dy: -4).contains(p) } }
    }

    /// Join the notebook's existing sheet request, including the first press on a cold page.
    func sheet(for page: SectionBundle) async -> LayoutArtifact? {
        guard let rev = page.layoutRevision else { return nil }
        let key = FoldSheet.revision(of: rev)
        if page.opening != nil, let cached = LayoutArtifacts.cached(key) { return cached }
        withoutSheet.remove(rev)
        warmAssets(for: [page])
        for _ in 0..<60 {
            guard !Task.isCancelled, !withoutSheet.contains(rev),
                  let i = sectionIndex[page.id], sections[i].layoutRevision == rev else { return nil }
            if sections[i].opening != nil { return LayoutArtifacts.cached(key) }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return nil
    }

    /// Opens a page's drop-down in the page, or closes it, on every device.
    func toggle(_ n: Int, on section: String) {
        guard let index = sectionIndex[section] else { return }
        let page = sections[index]
        guard let opening = page.opening else {
            statusMessage = "Getting what this line holds…"
            Task {
                let ready = await sheet(for: page) != nil
                statusMessage = ready ? nil : "Couldn’t open this line. Try again when you’re online."
                if ready { toggle(n, on: section) }
            }
            return
        }
        guard let row = opening.toggled(n, section: section, ink: boxes(on: page), column: FoldSheet.column(of: page.entity.data)) else { return }
        saveOpening(row, section: section)
    }

    func resizeSpace(_ divider: PageOpening.Divider, on section: String, delta: Double?) {
        guard let index = sectionIndex[section], editor.available else { return }
        let page = sections[index]
        guard page.dividers.contains(divider) else { return }
        let row = divider.resized(section: section, ink: boxes(on: page), column: FoldSheet.column(of: page.entity.data), line: page.writingLineHeight, delta: delta)
        if row.space != divider.space || Set(row.keep) != Set(divider.keep) { saveOpening(row, section: section) }
    }

    private func boxes(on page: SectionBundle) -> [PageOpening.InkBox] {
        zip(page.strokeIDs, page.strokes).map { id, s in
            let xs = stride(from: 0, to: s.pts.count - 1, by: s.stride).map { s.pts[$0] }, ys = stride(from: 1, to: s.pts.count, by: s.stride).map { s.pts[$0] }
            return PageOpening.InkBox(id: id, x0: xs.min() ?? 0, y0: ys.min() ?? 0, x1: xs.max() ?? 0, y1: ys.max() ?? 0, start: s.pts[1])
        } + page.objects.map { PageOpening.InkBox(id: $0.row.id, x0: $0.frame.minX, y0: $0.frame.minY, x1: $0.frame.maxX, y1: $0.frame.maxY, start: $0.frame.minY) }
    }

    private func saveOpening(_ row: FoldRow, section: String) {
        do {
            try store.database.save([Entity(id: row.id, kind: .fold, notebookId: notebookId, parentId: section, data: row.data, hlc: "", deleted: false, dirty: true)])
            store.sync.requestEditSync(reason: "drop-down")
        } catch { statusMessage = error.localizedDescription }
    }

    /// A row as it shows on its page, and the other way, as it's kept (PadData.PageOpening).
    func shown(_ row: Entity) -> Entity? {
        guard let page = sections.first(where: { $0.id == row.parentId || row.parentId.hasPrefix("fold-\($0.id)-") }) else { return row }
        guard let opening = page.opening else { return row.parentId == page.id ? row : nil }
        return opening.shown(row, section: page.id)
    }

    func stored(_ row: Entity) -> Entity {
        sectionIndex[row.parentId].flatMap { sections[$0].opening?.stored(row, section: row.parentId) } ?? row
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
            guard artifactDocuments[rev]?.page(at: 1) != nil else { return .failed }
            // With its lines open it's drawn right after its own layout is here.
            let key = page.artifactKey ?? rev
            return artifactDocuments[key] != nil ? .ready : undrawn.contains(key) ? .failed : .loading
        }
        return .ready
    }

    var pendingPages: [SectionBundle] { sections.filter { pageState($0) != .ready } }
    func retryPages() {
        for page in pendingPages where pageState(page) == .failed {
            if let ref = page.pdfRef { pdfDocuments[ref.documentId] = nil }
            if let rev = page.layoutRevision {
                artifactDocuments[rev] = nil
                undrawn = undrawn.filter { !$0.hasPrefix(rev) }
            }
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
                if effectivePDF == nil, let rev = sec.artifactKey, arts[rev] != nil {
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
            if effectivePDF == nil, let rev = target.artifactKey, arts[rev] != nil {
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

    /// Opens the chat the iPad just sent a prompt to (its `chatping-` row, src/lib/chat-handoff.ts).
    /// The iPad shows nothing about a sent prompt, so this chat is the only place its reply appears.
    func observePrompts() async {
        let book = notebookId, mine = "chatping-\(store.database.device)"
        let pings = ValueObservation.tracking { db in
            try Entity.fetchOne(db, sql: """
                SELECT * FROM entity WHERE kind = 'presence' AND deleted = 0 AND notebookId = ?
                AND id LIKE 'chatping-%' AND id <> ?
                ORDER BY json_extract(data, '$.at') DESC LIMIT 1
                """, arguments: [book, mine])
        }.removeDuplicates().values(in: store.database.writer, bufferingPolicy: .bufferingNewest(1))
        do {
            for try await row in pings {
                guard !Task.isCancelled, let row, let at = row.data["at"]?.double, at > lastPing,
                      let thread = row.data["chatThreadId"]?.string, !thread.isEmpty else { continue }
                showChatPanel = true
                if await chat.showAsked(in: thread) { lastPing = at }
            }
        } catch { if !Task.isCancelled { chat.error = error.localizedDescription } }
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
