import CoreGraphics
import CryptoKit
import Foundation
import PadModel
import WebKit

/// Lays a section's printed content out with the web's own components, in a web view that has the bundled
/// page renderer open (ios/renderer, built into ios/PadSync/Renderer): its vector PDF, and its geometry
/// (src/lib/artifact-geometry.ts). The iPad's `PageMaker` and the Mac's `ArtifactMaker` both keep their web
/// views' pages this way, so a page is the same whichever of them made it.
@MainActor
enum PageRenderer {
    static let width: CGFloat = 1376
    /// The tallest PDF page WebKit makes; past it a section is taken in strips.
    static let tallestPage: CGFloat = 14_400
    static let stripHeight: CGFloat = 8_000

    struct Made: Sendable {
        /// Raw PDF bytes (avoids base64 encode→decode round-trip for native callers).
        let pdfData: Data
        /// Base64 of the vector PDF (for WebKit JS bridge callers).
        var pdf: String { pdfData.base64EncodedString() }
        /// The geometry's JSON text.
        let geometry: String
    }

    nonisolated static var folder: URL? { Bundle.main.url(forResource: "Renderer", withExtension: nil) }

    /// Who lays out: the engine ("webkit-mac", "webkit-ios"), this file's version and the renderer bundle's digest.
    /// It names what's kept of a page drawn with lines open too (OpenedPage.key), so a change here that draws
    /// differently takes the next number. 3: strips are cut at their edges.
    nonisolated static func producer(_ engine: String) -> String { "\(engine):3-\(folder.map(resourceDigest(in:)) ?? "missing")" }

    /// The section as the renderer takes it.
    nonisolated static func json(_ section: Entity) -> String {
        String(decoding: JSONValue.object(["id": .string(section.id), "kind": .string(section.kind.rawValue), "hlc": .string(section.hlc), "data": section.data]).serialized(), as: UTF8.self)
    }

    /// The page, or with `sheet` its fold sheet: the page with every drop-down open, which its lines open
    /// out of (PadData.PageOpening). `resize` gives the web view its height.
    static func render(_ sectionJSON: String, index: Int, sheet: Bool, producer: String, in web: WKWebView, resize: (CGFloat) -> Void) async throws -> Made {
        let result = try await web.callAsyncJavaScript("return await padsyncRender(JSON.parse(entity), index)",
                                                        arguments: ["entity": sectionJSON, "index": index], in: nil, contentWorld: .page)
        guard let dict = result as? [String: Any], var snap = (dict["snapshotHeight"] as? NSNumber)?.doubleValue else { throw CocoaError(.coderReadCorrupt) }
        if sheet {
            let open = try await web.callAsyncJavaScript("return await padsyncSheet()", in: nil, contentWorld: .page) as? [String: Any]
            guard let tall = (open?["height"] as? NSNumber)?.doubleValue else { throw CocoaError(.coderValueNotFound) }
            snap = tall.rounded(.up)
        }
        let height = max(1, CGFloat(snap))
        resize(height)
        // Single animation frame after resize is enough for WebKit layout/paint commit.
        _ = try? await web.callAsyncJavaScript("await new Promise(r => requestAnimationFrame(r))", in: nil, contentWorld: .page)
        let geometry = try await web.callAsyncJavaScript("return JSON.stringify(\(sheet ? "padsyncSheetGeometry(producer)" : "padsyncGeometry(producer, snap)"))",
                                                          arguments: ["producer": producer, "snap": snap], in: nil, contentWorld: .page)
        guard let text = geometry as? String else { throw CocoaError(.coderReadCorrupt) }
        return Made(pdfData: try await onePage(web, height: height), geometry: text)
    }

    /// The web view as a PDF of one page, however tall. WebKit starts a second page at 14,400
    /// units, and every reader of an artifact draws its first: a chapter's slides on one section
    /// would end there. It also leaves out the top of a picture that crosses that line, so a tall
    /// section is taken in strips and the strips are drawn under one another.
    private static func onePage(_ web: WKWebView, height: CGFloat) async throws -> Data {
        func strip(_ y: CGFloat, _ h: CGFloat) async throws -> Data {
            let config = WKPDFConfiguration()
            config.rect = CGRect(x: 0, y: y, width: width, height: h)
            return try await web.pdf(configuration: config)
        }
        guard height > tallestPage else { return try await strip(0, height) }
        let out = NSMutableData()
        var box = CGRect(x: 0, y: 0, width: width, height: height)
        guard let consumer = CGDataConsumer(data: out), let ctx = CGContext(consumer: consumer, mediaBox: &box, nil) else { throw CocoaError(.fileWriteUnknown) }
        ctx.beginPDFPage(nil)
        var y: CGFloat = 0
        while y < height {
            let h = min(stripHeight, height - y)
            let part = try await strip(y, h)
            guard let provider = CGDataProvider(data: part as CFData), let page = CGPDFDocument(provider)?.page(at: 1) else { throw CocoaError(.coderReadCorrupt) }
            ctx.saveGState()
            ctx.translateBy(x: 0, y: height - y - h)
            // A strip can hold more than it shows: the column's backdrop is the whole page's height, and would
            // cover the strips above.
            ctx.clip(to: CGRect(x: 0, y: 0, width: width, height: h))
            ctx.drawPDFPage(page)
            ctx.restoreGState()
            y += h
        }
        ctx.endPDFPage()
        ctx.closePDF()
        return out as Data
    }

    /// Every file's relative path and bytes, so another build of the renderer has another name.
    nonisolated static func resourceDigest(in directory: URL) -> String {
        let root = directory.standardizedFileURL.path
        var files: [(String, URL)] = []
        let walk = FileManager.default.enumerator(at: directory, includingPropertiesForKeys: [.isRegularFileKey])
        while let url = walk?.nextObject() as? URL {
            guard (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
            let path = url.standardizedFileURL.path
            files.append((path.hasPrefix(root) ? String(path.dropFirst(root.count)) : path, url))
        }
        var hasher = SHA256()
        for (relative, url) in files.sorted(by: { $0.0 < $1.0 }) {
            hasher.update(data: Data(relative.utf8) + Data([0]))
            if let bytes = try? Data(contentsOf: url, options: .mappedIfSafe) { hasher.update(data: bytes) }
            hasher.update(data: Data([0]))
        }
        return hasher.finalize().prefix(16).map { String(format: "%02x", $0) }.joined()
    }
}
