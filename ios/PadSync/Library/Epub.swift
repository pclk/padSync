import Foundation
import UIKit

/// EPUB import (plan 3.8b, `importBook` in src/components/PdfImport.tsx): PadModel's `Epub` reads
/// the book (port of src/lib/epub.ts), pictures are encoded here as the web's `encodeImage` and
/// `encodeCover` do, and the book is saved as a notebook on the Books shelf.
enum EpubImport {
    /// `MAX_IMAGE_PX` and `MAX_IMAGE_SRC` in src/lib/page-images.ts.
    static let maxImagePx: CGFloat = 2400
    static let maxImageSrc = 1_100_000

    @MainActor
    static func importBook(_ url: URL, into importer: Importer) async throws -> String {
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        guard size > 0, size <= Epub.maxBytes else { throw Importer.Failure.message("Choose an EPUB up to 100 MiB.") }
        let (book, sections, cover) = try await Task.detached(priority: .userInitiated) { () async throws -> (EpubBook, [JSONValue], String?) in
            let bytes = try Data(contentsOf: url)
            let book = try await Epub.parse(bytes) { data, mime, _ in encodeImage(data, mime: mime) }
            let sections = try Epub.sections(book)
            let cover = book.cover.flatMap { encodeCover($0.bytes) }
            return (book, sections, cover)
        }.value
        var reading: [String: JSONValue] = ["format": "epub", "companion": .bool(true), "reached": .int(0), "shelf": .bool(true)]
        if let author = book.author { reading["author"] = .string(author) }
        if let cover { reading["cover"] = .string(cover) }
        let id = newId()
        try importer.createNotebook(id: id, title: book.title, description: book.author.map { "by \($0)" }, folder: nil, reading: .object(reading),
                                    sections: sections.compactMap(\.object))
        if !book.warnings.isEmpty { importer.note("\(book.title): \(book.warnings.joined(separator: " "))") }
        return id
    }

    /// `encodeImage`: at most 2400 px on the long side, PNG if it fits the sync limit, else JPEG at
    /// falling quality; nil when nothing fits or it can't be decoded. UIKit can't rasterise SVG, so
    /// a drawing (already sanitised by `Epub.sanitizeSvg`) is kept as SVG, which every renderer draws.
    nonisolated static func encodeImage(_ data: Data, mime: String) -> String? {
        if mime == "image/svg+xml" {
            let src = "data:image/svg+xml;base64," + data.base64EncodedString()
            return src.utf8.count <= maxImageSrc ? src : nil
        }
        guard let image = UIImage(data: data), image.size.width > 0, image.size.height > 0 else { return nil }
        let px = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
        let k = min(1, maxImagePx / max(px.width, px.height))
        let target = CGSize(width: max(1, (px.width * k).rounded()), height: max(1, (px.height * k).rounded()))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let scaled = UIGraphicsImageRenderer(size: target, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: target)) }
        if let png = scaled.pngData() {
            let src = "data:image/png;base64," + png.base64EncodedString()
            if src.utf8.count <= maxImageSrc { return src }
        }
        for q in [0.85, 0.7, 0.5] {
            if let jpg = scaled.jpegData(compressionQuality: q) {
                let src = "data:image/jpeg;base64," + jpg.base64EncodedString()
                if src.utf8.count <= maxImageSrc { return src }
            }
        }
        return nil
    }

    /// `encodeCover`: at most 360 px tall, JPEG at 0.8, small enough to keep on the notebook row.
    nonisolated static func encodeCover(_ data: Data) -> String? {
        guard let image = UIImage(data: data), image.size.height > 0 else { return nil }
        let px = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
        let k = min(1, 360 / px.height)
        let target = CGSize(width: max(1, (px.width * k).rounded()), height: max(1, (px.height * k).rounded()))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let scaled = UIGraphicsImageRenderer(size: target, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: target)) }
        guard let jpg = scaled.jpegData(compressionQuality: 0.8) else { return nil }
        let src = "data:image/jpeg;base64," + jpg.base64EncodedString()
        return src.utf8.count <= 120_000 ? src : nil
    }
}
