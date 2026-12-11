import AppKit
import CoreGraphics
import Foundation
import GRDB
import Observation
import PadData
import PadModel
import PDFKit

/// Thread-safe Sendable handle around a parsed `CGPDFDocument` (which isn't natively Sendable in Swift 6).
final class SendablePDFDoc: @unchecked Sendable {
    let document: CGPDFDocument
    init(_ document: CGPDFDocument) { self.document = document }
}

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
        let texts: [QuartzRenderer.TextBoxSpec]
        let images: [QuartzRenderer.ImageSpec]
        let hasPrintedContent: Bool
        let layoutRevision: String?
    }

    let notebookId: String
    private(set) var title: String = "Notebook"
    private(set) var sections: [SectionBundle] = []
    private(set) var pdfDocuments: [String: CGPDFDocument] = [:]
    private(set) var artifactDocuments: [String: CGPDFDocument] = [:]
    private(set) var loaded = false
    private(set) var statusMessage: String?

    var zoom: CGFloat = 0.72
    var followIPad: Bool = true
    var showChatPanel: Bool = true
    var activeSectionId: String?

    @ObservationIgnored private let store: MacStore
    @ObservationIgnored private let artifactMaker: ArtifactMaker
    @ObservationIgnored private var observation: Task<Void, Never>?
    @ObservationIgnored private var loadingPDFs = Set<String>()
    @ObservationIgnored private var loadingArtifacts = Set<String>()

    init(notebookId: String, store: MacStore, artifactMaker: ArtifactMaker) {
        self.notebookId = notebookId
        self.store = store
        self.artifactMaker = artifactMaker
        observeNotebook()
    }

    deinit { observation?.cancel() }

    private func observeNotebook() {
        let nbId = notebookId
        let db = store.database
        observation = Task { [weak self] in
            let values = ValueObservation.tracking { raw in
                try Self.readNotebook(raw, notebookId: nbId)
            }.values(in: db.writer)
            do {
                for try await (nbTitle, bundles) in values {
                    guard let self else { break }
                    self.title = nbTitle
                    self.sections = bundles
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

            let strokes: [QuartzRenderer.StrokeSpec] = (strokesBySection[sec.id] ?? []).compactMap { s in
                guard let ptsArr = s.data["pts"]?.array else { return nil }
                let pts = ptsArr.compactMap(\.double)
                guard pts.count >= 4 else { return nil }
                let stride = pts.count % 6 == 0 ? 6 : 4
                return QuartzRenderer.StrokeSpec(
                    tool: s.data["tool"]?.string ?? "pen",
                    color: s.data["color"]?.string ?? "#111827",
                    size: s.data["size"]?.double ?? 3.2,
                    opacity: 1.0,
                    pts: pts,
                    stride: stride
                )
            }

            let texts: [QuartzRenderer.TextBoxSpec] = (textsBySection[sec.id] ?? []).compactMap { t in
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

            let images: [QuartzRenderer.ImageSpec] = (imagesBySection[sec.id] ?? []).compactMap { im in
                guard let src = im.data["src"]?.string else { return nil }
                return QuartzRenderer.ImageSpec(
                    x: im.data["x"]?.double ?? 40,
                    y: im.data["y"]?.double ?? 40,
                    w: im.data["w"]?.double ?? 200,
                    h: im.data["h"]?.double ?? 200,
                    src: src
                )
            }

            let inkBottom = Self.maxStrokeY(strokes)
            let textBottom = texts.map { $0.y + 80 }.max() ?? 0
            let imageBottom = images.map { $0.y + $0.h }.max() ?? 0
            let minH = d["minHeight"]?.double ?? 1100
            let hasPrinted = LayoutRevision.hasPrintedContent(d)
            let rev = hasPrinted ? LayoutRevision.revision(d, index: index) : nil
            let cachedArtHeight = rev.flatMap { LayoutArtifacts.cached($0)?.geometry.snapshotHeight } ?? 0
            let height = ceil(max(minH, pdfRef?.height ?? 0, cachedArtHeight, inkBottom + 48, textBottom + 48, imageBottom + 48))

            bundles.append(SectionBundle(
                id: sec.id,
                index: index,
                entity: sec,
                title: title,
                template: template,
                width: 1376,
                height: height,
                pdfRef: pdfRef,
                strokes: strokes,
                texts: texts,
                images: images,
                hasPrintedContent: hasPrinted,
                layoutRevision: rev
            ))
        }
        return (nbTitle, bundles)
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
                if let box { self.pdfDocuments[docId] = box.document }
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
                if let box { self.artifactDocuments[rev] = box.document }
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
