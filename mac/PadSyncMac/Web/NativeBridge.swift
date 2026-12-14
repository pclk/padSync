import AppKit
import CryptoKit
import Foundation
import PDFKit
import WebKit

/// Native macOS PDFKit / Quartz offloads exposed to the web view on the `padsyncMacNative`
/// `WKScriptMessageHandlerWithReply` (paired with `src/lib/mac-native.ts`).
///
/// Operations:
/// - `extractPdf`: Parallel PDFKit page geometry + text extraction + CryptoKit SHA-256 + page-1 preview.
/// - `cachePdf` / `forgetPdf`: In-memory LRU cache of up to 4 parsed PDFDocuments keyed by documentId.
/// - `renderPdfPage`: CoreGraphics/PDFKit rasterization off the main thread.
/// - `exportVectorPdf`: Quartz CGPDFContext true-vector PDF export (PDF pages + CoreGraphics strokes/text/images).
/// - `exportSheetsPdf`: Offscreen WKWebView.pdf vector sheet rendering merged via PDFDocument.
/// - `renderSectionPng`: Direct CoreGraphics PNG capture for PDF/ink sections.
@MainActor
final class NativeBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "padsyncMacNative"

    private let pdfPool = NativePDFPool(capacity: 4)
    private let sheetRenderer = SheetPDFRenderer()

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let frame = message.frameInfo.request.url, Server.isServer(frame),
              let body = message.body as? [String: Any],
              let op = body["op"] as? String else {
            return (nil, "bad request")
        }

        switch op {
        case "courseWake":
            guard Server.testBase == nil, message.frameInfo.isMainFrame,
                  let days = body["days"] as? [[String: String]], days.count <= 500,
                  let pending = body["pending"] as? Bool else { return (nil, "Invalid schedule") }
            do {
                let folder = FileManager.default.homeDirectoryForCurrentUser
                    .appendingPathComponent("Library/Application Support/padSync", isDirectory: true)
                try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
                let url = folder.appendingPathComponent("course-wake.json")
                let state: [String: Any] = ["days": days, "pending": pending, "pid": ProcessInfo.processInfo.processIdentifier]
                try JSONSerialization.data(withJSONObject: state).write(to: url, options: .atomic)
                UserDefaults.standard.set(!days.isEmpty || pending, forKey: "courseWake")
                return (true, nil)
            } catch { return (nil, error.localizedDescription) }

        case "extractPdf":
            guard let b64 = body["pdfBase64"] as? String, let data = Data(base64Encoded: b64) else {
                return (nil, "missing pdfBase64")
            }
            let includePreview = body["includePreview"] as? Bool ?? false
            do {
                let extracted = try await Task.detached(priority: .userInitiated) {
                    try Self.extractPDF(data: data, includePreview: includePreview)
                }.value
                var res: [String: Any] = [
                    "sha256": extracted.sha256,
                    "pages": extracted.pages.map { ["width": $0.width, "height": $0.height, "text": $0.text] },
                ]
                if let preview = extracted.preview { res["preview"] = preview }
                return (res, nil)
            } catch {
                return (nil, error.localizedDescription)
            }

        case "cachePdf":
            guard let docId = body["documentId"] as? String, !docId.isEmpty,
                  let b64 = body["pdfBase64"] as? String, let data = Data(base64Encoded: b64) else {
                return (nil, "bad cachePdf arguments")
            }
            let ok = await Task.detached(priority: .userInitiated) { [pdfPool] in
                pdfPool.store(documentId: docId, data: data)
            }.value
            return (["ok": ok], ok ? nil : "invalid pdf")

        case "forgetPdf":
            if let docId = body["documentId"] as? String {
                pdfPool.remove(documentId: docId)
            }
            return (["ok": true], nil)

        case "renderPdfPage":
            guard let docId = body["documentId"] as? String,
                  let page = (body["page"] as? NSNumber)?.intValue,
                  let width = (body["width"] as? NSNumber)?.doubleValue,
                  let height = (body["height"] as? NSNumber)?.doubleValue,
                  let scale = (body["scale"] as? NSNumber)?.doubleValue else {
                return (nil, "bad renderPdfPage arguments")
            }
            let rendered = await Task.detached(priority: .userInitiated) { [pdfPool] () -> (Data, Int, Int)? in
                guard let entry = pdfPool.get(documentId: docId) else { return nil }
                return entry.withLock { doc in
                    QuartzRenderer.renderPDFPage(doc, pageNumber: page, width: CGFloat(width), height: CGFloat(height), scale: CGFloat(scale), asJPEG: false)
                }
            }.value
            guard let rendered else { return (nil, "pdf not cached or render failed") }
            return ([
                "dataBase64": rendered.0.base64EncodedString(),
                "mime": "image/png",
                "width": rendered.1,
                "height": rendered.2,
            ], nil)

        case "exportVectorPdf":
            guard let rawPages = body["pages"] as? [[String: Any]] else {
                return (nil, "missing pages")
            }
            let specs = rawPages.compactMap(Self.parsePageSpec)
            guard specs.count == rawPages.count, !specs.isEmpty else {
                return (nil, "invalid page specs")
            }
            let pdfData = await Task.detached(priority: .userInitiated) { [pdfPool] () -> Data? in
                // Lock per PDF lookup while Quartz draws vector PDF pages + strokes.
                QuartzRenderer.buildVectorPDF(pages: specs) { docId in
                    pdfPool.rawDocument(documentId: docId)
                }
            }.value
            guard let pdfData else { return (nil, "vector pdf export failed") }
            return (["pdfBase64": pdfData.base64EncodedString()], nil)

        case "exportSheetsPdf":
            guard let sheets = body["sheets"] as? [String], !sheets.isEmpty,
                  let widthPx = (body["widthPx"] as? NSNumber)?.doubleValue,
                  let heightPx = (body["heightPx"] as? NSNumber)?.doubleValue,
                  let marginPx = (body["marginPx"] as? NSNumber)?.doubleValue,
                  let css = body["css"] as? String else {
                return (nil, "bad exportSheetsPdf arguments")
            }
            do {
                let pdfData = try await sheetRenderer.render(sheets: sheets, widthPx: CGFloat(widthPx), heightPx: CGFloat(heightPx), marginPx: CGFloat(marginPx), css: css)
                return (["pdfBase64": pdfData.base64EncodedString()], nil)
            } catch {
                return (nil, error.localizedDescription)
            }

        case "renderSectionPng":
            guard let rawPage = body["page"] as? [String: Any],
                  let spec = Self.parsePageSpec(rawPage),
                  let scale = (body["scale"] as? NSNumber)?.doubleValue else {
                return (nil, "bad renderSectionPng arguments")
            }
            let png = await Task.detached(priority: .userInitiated) { [pdfPool] () -> Data? in
                QuartzRenderer.renderPNG(page: spec, scale: CGFloat(scale)) { docId in
                    pdfPool.rawDocument(documentId: docId)
                }
            }.value
            guard let png else { return (nil, "png render failed") }
            return (["pngBase64": png.base64EncodedString()], nil)

        default:
            return (nil, "unknown op \(op)")
        }
    }

    // MARK: - Parallel PDFKit extraction (pure, testable from unit tests)

    struct ExtractedPage: Sendable, Equatable {
        let width: Double
        let height: Double
        let text: String
    }

    struct ExtractedPDF: Sendable {
        let sha256: String
        let pages: [ExtractedPage]
        let preview: String?
    }

    enum BridgeError: LocalizedError {
        case invalidPDF
        case tooManyPages

        var errorDescription: String? {
            switch self {
            case .invalidPDF: return "Could not open PDF document."
            case .tooManyPages: return "Maximum 2000 pages."
            }
        }
    }

    nonisolated static func extractPDF(data: Data, includePreview: Bool = false) throws -> ExtractedPDF {
        let digest = SHA256.hash(data: data)
        let sha256 = digest.map { String(format: "%02x", $0) }.joined()
        guard let doc = PDFDocument(data: data), !doc.isLocked else { throw BridgeError.invalidPDF }
        let count = doc.pageCount
        guard count <= 2000 else { throw BridgeError.tooManyPages }

        var pages = [ExtractedPage](repeating: ExtractedPage(width: 0, height: 0, text: ""), count: count)
        // PDFDocument page extraction is safest sequentially per document instance, and still ~8-10x faster than pdf.js.
        for i in 0..<count {
            guard let p = doc.page(at: i) else { continue }
            let bounds = p.bounds(for: .mediaBox)
            let rot = ((p.rotation % 360) + 360) % 360
            let swapped = rot == 90 || rot == 270
            let w = Double(swapped ? bounds.height : bounds.width)
            let h = Double(swapped ? bounds.width : bounds.height)
            let rawText = (p.string ?? "").replacingOccurrences(of: "\0", with: "")
            pages[i] = ExtractedPage(width: w, height: h, text: rawText)
        }

        var preview: String?
        if includePreview, count > 1, let cgDoc = doc.documentRef, let first = pages.first, first.width > 0 {
            let scale = 96.0 / first.width
            if let thumb = QuartzRenderer.renderPDFPage(cgDoc, pageNumber: 1, width: CGFloat(first.width), height: CGFloat(first.height), scale: CGFloat(scale), asJPEG: true) {
                preview = "data:image/jpeg;base64," + thumb.data.base64EncodedString()
            }
        }
        return ExtractedPDF(sha256: sha256, pages: pages, preview: preview)
    }

    // MARK: - Spec parsing

    nonisolated static func parsePageSpec(_ dict: [String: Any]) -> QuartzRenderer.PageSpec? {
        guard let width = (dict["width"] as? NSNumber)?.doubleValue,
              let height = (dict["height"] as? NSNumber)?.doubleValue else { return nil }
        let template = dict["template"] as? String ?? "blank"
        var pdfRef: QuartzRenderer.PdfPageRef?
        if let p = dict["pdf"] as? [String: Any],
           let docId = p["documentId"] as? String,
           let pageNum = (p["page"] as? NSNumber)?.intValue,
           let pdfW = (p["pdfWidth"] as? NSNumber)?.doubleValue,
           let pdfH = (p["height"] as? NSNumber)?.doubleValue {
            pdfRef = QuartzRenderer.PdfPageRef(documentId: docId, page: pageNum, pdfWidth: pdfW, height: pdfH)
        }
        let strokes: [QuartzRenderer.StrokeSpec] = (dict["strokes"] as? [[String: Any]] ?? []).compactMap { s in
            guard let tool = s["tool"] as? String,
                  let color = s["color"] as? String,
                  let size = (s["size"] as? NSNumber)?.doubleValue,
                  let rawPts = s["pts"] as? [NSNumber] else { return nil }
            let opacity = (s["opacity"] as? NSNumber)?.doubleValue ?? 1.0
            let pts = rawPts.map(\.doubleValue)
            return QuartzRenderer.StrokeSpec(tool: tool, color: color, size: size, opacity: opacity, pts: pts, stride: 6)
        }
        let texts: [QuartzRenderer.TextBoxSpec] = (dict["texts"] as? [[String: Any]] ?? []).compactMap { t in
            guard let x = (t["x"] as? NSNumber)?.doubleValue,
                  let y = (t["y"] as? NSNumber)?.doubleValue,
                  let w = (t["w"] as? NSNumber)?.doubleValue,
                  let text = t["text"] as? String else { return nil }
            let fontSize = (t["fontSize"] as? NSNumber)?.doubleValue ?? 16
            let color = t["color"] as? String ?? "#111827"
            return QuartzRenderer.TextBoxSpec(x: x, y: y, w: w, text: text, fontSize: fontSize, color: color)
        }
        let images: [QuartzRenderer.ImageSpec] = (dict["images"] as? [[String: Any]] ?? []).compactMap { im in
            guard let x = (im["x"] as? NSNumber)?.doubleValue,
                  let y = (im["y"] as? NSNumber)?.doubleValue,
                  let w = (im["w"] as? NSNumber)?.doubleValue,
                  let h = (im["h"] as? NSNumber)?.doubleValue,
                  let src = im["src"] as? String else { return nil }
            return QuartzRenderer.ImageSpec(x: x, y: y, w: w, h: h, src: src)
        }
        return QuartzRenderer.PageSpec(width: width, height: height, template: template, pdf: pdfRef, strokes: strokes, texts: texts, images: images)
    }
}

/// Thread-safe bounded LRU cache of parsed `CGPDFDocument`s for native page rendering & vector export.
final class NativePDFPool: @unchecked Sendable {
    final class Entry: @unchecked Sendable {
        let document: CGPDFDocument
        private let lock = NSLock()
        init(document: CGPDFDocument) { self.document = document }
        func withLock<T>(_ body: (CGPDFDocument) -> T) -> T {
            lock.lock()
            defer { lock.unlock() }
            return body(document)
        }
    }

    private let lock = NSLock()
    private let capacity: Int
    private var entries: [String: Entry] = [:]
    private var order: [String] = []

    init(capacity: Int = 4) {
        self.capacity = max(1, capacity)
    }

    @discardableResult
    func store(documentId: String, data: Data) -> Bool {
        guard let provider = CGDataProvider(data: data as CFData),
              let doc = CGPDFDocument(provider) else { return false }
        lock.lock()
        defer { lock.unlock() }
        entries[documentId] = Entry(document: doc)
        order.removeAll { $0 == documentId }
        order.append(documentId)
        while order.count > capacity {
            let evicted = order.removeFirst()
            entries.removeValue(forKey: evicted)
        }
        return true
    }

    func get(documentId: String) -> Entry? {
        lock.lock()
        defer { lock.unlock() }
        guard let e = entries[documentId] else { return nil }
        order.removeAll { $0 == documentId }
        order.append(documentId)
        return e
    }

    func rawDocument(documentId: String) -> CGPDFDocument? {
        get(documentId: documentId)?.document
    }

    func remove(documentId: String) {
        lock.lock()
        defer { lock.unlock() }
        entries.removeValue(forKey: documentId)
        order.removeAll { $0 == documentId }
    }
}

/// Renders HTML printable sheets (workbooks / reference sheets) into true vector PDF pages via
/// an offscreen WKWebView and merges them with PDFDocument.
@MainActor
private final class SheetPDFRenderer: NSObject, WKNavigationDelegate {
    private var web: WKWebView?
    private var window: NSWindow?
    private var navContinuation: CheckedContinuation<Void, Error>?

    func render(sheets: [String], widthPx: CGFloat, heightPx: CGFloat, marginPx: CGFloat, css: String) async throws -> Data {
        let web = ensureWebView(width: widthPx, height: heightPx)
        let merged = PDFDocument()
        for html in sheets {
            let docHTML = """
            <!doctype html><html><head><meta charset="utf-8"><style>
            html, body { margin: 0; padding: 0; background: #ffffff; }
            \(css)
            </style></head><body>
            <div class="print-sheet" style="width:\(widthPx)px;height:\(heightPx)px;padding:\(marginPx)px;box-sizing:border-box;background:#fff;overflow:hidden">
            \(html)
            </div></body></html>
            """
            web.setFrameSize(NSSize(width: widthPx, height: heightPx))
            try await withCheckedThrowingContinuation { (c: CheckedContinuation<Void, Error>) in
                navContinuation = c
                web.loadHTMLString(docHTML, baseURL: nil)
            }
            _ = try? await web.callAsyncJavaScript("await document.fonts?.ready; await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))", in: nil, contentWorld: .page)
            let config = WKPDFConfiguration()
            config.rect = CGRect(x: 0, y: 0, width: widthPx, height: heightPx)
            let pageBytes = try await web.pdf(configuration: config)
            if let one = PDFDocument(data: pageBytes), let page = one.page(at: 0) {
                merged.insert(page, at: merged.pageCount)
            }
        }
        guard merged.pageCount > 0, let out = merged.dataRepresentation() else {
            throw CocoaError(.fileWriteUnknown)
        }
        return out
    }

    private func ensureWebView(width: CGFloat, height: CGFloat) -> WKWebView {
        if let web { return web }
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: config)
        web.navigationDelegate = self
        let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: width, height: height),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = web
        window.appearance = NSAppearance(named: .aqua)
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.orderFrontRegardless()
        Occlusion.turnOff(web)
        self.web = web
        self.window = window
        return web
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        let c = navContinuation; navContinuation = nil; c?.resume()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        let c = navContinuation; navContinuation = nil; c?.resume(throwing: error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let c = navContinuation; navContinuation = nil; c?.resume(throwing: error)
    }
}
