import CoreGraphics
import Foundation

/// What a notebook's PDF says about its pages: its bookmarks, and an annotation pack's page map.
struct PDFContents: Sendable, Equatable {
    struct Bookmark: Sendable, Equatable {
        var label: String
        /// 1-based page in the PDF.
        var page: Int
        var depth: Int
    }

    var bookmarks: [Bookmark] = []
    /// `padsync-pack.json` (src/lib/pack.ts), by 0-based page; nil when the PDF has none.
    var pack: [PackPage]?
    /// The pack's own file name (`Pack.file`): references to it point into this PDF.
    var packFile: String?
}

/// Where a question's material is (`PackRef` in src/lib/pack.ts): a page of an imported file.
struct PackRef: Sendable, Equatable, Hashable {
    var kind: String
    var label: String
    var file: String
    var page: Int
}

/// One page of an annotation pack's page map (`PackPage` in src/lib/pack.ts), what Contents needs of it.
struct PackPage: Sendable, Equatable {
    var role: String
    var title: String
    var doc: String
    var chapter: String
    var material: [PackRef] = []

    var isQuestion: Bool { role == "question" }

    static let attachment = "padsync-pack.json"

    /// `parsePack`'s file name, for references into the pack's own PDF.
    static func file(_ data: Data) -> String? {
        (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["file"] as? String
    }

    /// `parsePack`: the pages of a page map, or nil if it isn't one. Unknown roles are plain material;
    /// bad references are dropped.
    static func parse(_ data: Data) -> [PackPage]? {
        guard let d = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              d["format"] as? String == "padsync.pack", d["version"] as? Int == 1, d["file"] is String,
              let pages = d["pages"] as? [Any] else { return nil }
        let roles: Set<String> = ["question", "answer", "sheet", "material"]
        return pages.map { raw in
            let p = raw as? [String: Any] ?? [:]
            let role = p["role"] as? String ?? ""
            let kinds: Set<String> = ["answer", "sheet", "taught", "worked", "reading"]
            let material = (p["material"] as? [Any] ?? []).compactMap { m -> PackRef? in
                guard let m = m as? [String: Any], let kind = m["kind"] as? String, kinds.contains(kind), let label = m["label"] as? String,
                      let file = m["file"] as? String, let n = m["page"] as? NSNumber, !CFNumberIsFloatType(n) || n.doubleValue.rounded() == n.doubleValue,
                      n.intValue > 0 else { return nil }
                return PackRef(kind: kind, label: label, file: file, page: n.intValue)
            }
            return PackPage(role: roles.contains(role) ? role : "material", title: p["title"] as? String ?? "",
                            doc: p["doc"] as? String ?? "", chapter: p["chapter"] as? String ?? "", material: material)
        }
    }

    /// The page map embedded in a PDF (pdfPack in src/lib/pack.ts): the catalog's EmbeddedFiles name tree.
    static func embedded(in doc: CGPDFDocument) -> [PackPage]? {
        guard let catalog = doc.catalog else { return nil }
        var names: CGPDFDictionaryRef?
        var files: CGPDFDictionaryRef?
        guard CGPDFDictionaryGetDictionary(catalog, "Names", &names), let names,
              CGPDFDictionaryGetDictionary(names, "EmbeddedFiles", &files), let files,
              let data = file(named: attachment, in: files, depth: 0) else { return nil }
        return parse(data)
    }

    /// The pack file name embedded in a PDF, with its pages.
    static func embeddedPack(in doc: CGPDFDocument) -> (file: String, pages: [PackPage])? {
        guard let catalog = doc.catalog else { return nil }
        var names: CGPDFDictionaryRef?
        var files: CGPDFDictionaryRef?
        guard CGPDFDictionaryGetDictionary(catalog, "Names", &names), let names,
              CGPDFDictionaryGetDictionary(names, "EmbeddedFiles", &files), let files,
              let data = file(named: attachment, in: files, depth: 0), let pages = parse(data), let f = file(data) else { return nil }
        return (f, pages)
    }

    private static func file(named target: String, in node: CGPDFDictionaryRef, depth: Int) -> Data? {
        guard depth < 8 else { return nil }
        var list: CGPDFArrayRef?
        if CGPDFDictionaryGetArray(node, "Names", &list), let list {
            var i = 0
            while i + 1 < CGPDFArrayGetCount(list) {
                defer { i += 2 }
                var key: CGPDFStringRef?
                var spec: CGPDFDictionaryRef?
                guard CGPDFArrayGetDictionary(list, i + 1, &spec), let spec else { continue }
                var name = CGPDFArrayGetString(list, i, &key) ? key.flatMap { CGPDFStringCopyTextString($0) as String? } : nil
                if name != target {
                    var fn: CGPDFStringRef?
                    if CGPDFDictionaryGetString(spec, "UF", &fn) || CGPDFDictionaryGetString(spec, "F", &fn) {
                        name = fn.flatMap { CGPDFStringCopyTextString($0) as String? }
                    }
                }
                guard name == target else { continue }
                var ef: CGPDFDictionaryRef?
                var stream: CGPDFStreamRef?
                guard CGPDFDictionaryGetDictionary(spec, "EF", &ef), let ef, CGPDFDictionaryGetStream(ef, "F", &stream), let stream else { continue }
                var format = CGPDFDataFormat.raw
                return CGPDFStreamCopyData(stream, &format) as Data?
            }
        }
        var kids: CGPDFArrayRef?
        if CGPDFDictionaryGetArray(node, "Kids", &kids), let kids {
            for i in 0..<CGPDFArrayGetCount(kids) {
                var kid: CGPDFDictionaryRef?
                if CGPDFArrayGetDictionary(kids, i, &kid), let kid, let data = file(named: target, in: kid, depth: depth + 1) { return data }
            }
        }
        return nil
    }
}

/// A notebook's table of contents for the iPad's Contents sheet: where each part starts, and for
/// an annotation pack which pages are questions. From the best source the notebook has: a pack's
/// page map, else its PDF's bookmarks (packs list each problem as "Q · …"), else a book's
/// chapters, else the section titles.
enum NotebookContents {
    struct Entry: Equatable, Identifiable {
        var sectionId: String
        var title: String
        /// 0: a heading (a lecture, a chapter), 1 and 2: inside it.
        var depth: Int
        var isQuestion: Bool
        /// Pages the entry spans in a book chapter; 1 elsewhere.
        var pages: Int = 1
        /// Unique even when two entries jump to the same section.
        var id: String { "\(sectionId)|\(depth)|\(title)" }
    }

    /// The bookmark prefix the pack builder gives question pages.
    static let questionPrefix = "Q · "

    /// `pdfs`: what each PDF the sections come from says about itself, by document id.
    static func entries(sections: [Entity], pdfs: [String: PDFContents]) -> [Entry] {
        if let pack = packEntries(sections, pdfs), !pack.isEmpty { return pack }
        if let marks = bookmarkEntries(sections, pdfs), !marks.isEmpty { return marks }
        if sections.contains(where: { !(($0.data["chapter"]?.string ?? "").isEmpty) }) { return chapterEntries(sections) }
        return sections.enumerated().map { i, s in Entry(sectionId: s.id, title: title(s, index: i), depth: 0, isQuestion: false) }
    }

    /// "Questions only": the questions, under the headings that have any.
    static func questionsOnly(_ entries: [Entry]) -> [Entry] {
        var out: [Entry] = []
        var heading: Entry?
        for e in entries {
            if e.isQuestion {
                if let h = heading { out.append(h); heading = nil }
                out.append(e)
            } else if e.depth == 0 {
                heading = e
            }
        }
        return out
    }

    /// The entry the screen is in: the last one starting at or before the current section.
    static func current(_ entries: [Entry], sections: [Entity], sectionId: String?) -> Entry.ID? {
        guard let sectionId, let at = sections.firstIndex(where: { $0.id == sectionId }) else { return nil }
        let index = Dictionary(sections.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        return entries.last { (index[$0.sectionId] ?? .max) <= at }?.id
    }

    /// A section's title, or "Page N" (an imported PDF page's title is only its number, or its file and page).
    static func title(_ s: Entity, index: Int) -> String {
        let t = s.data["title"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if t.isEmpty || pdfPage(s) != nil && t.allSatisfy(\.isNumber) || (s.data["pdf"]?["name"]?.string).map({ t.hasPrefix($0) }) == true { return "Page \(index + 1)" }
        return t
    }

    private static func pdfPage(_ s: Entity) -> (doc: String, page: Int)? {
        guard let doc = s.data["pdf"]?["documentId"]?.string, let page = s.data["pdf"]?["page"]?.int else { return nil }
        return (doc, Int(page))
    }

    /// The page map: a heading where each document of the pack starts (a lecture's slides, a
    /// problem set), and each question page under it.
    private static func packEntries(_ sections: [Entity], _ pdfs: [String: PDFContents]) -> [Entry]? {
        var out: [Entry] = []
        var any = false
        var lastHeading: String?
        for (i, s) in sections.enumerated() {
            guard let (doc, page) = pdfPage(s), let pack = pdfs[doc]?.pack else { continue }
            any = true
            guard pack.indices.contains(page - 1) else { continue }
            let p = pack[page - 1]
            let heading = p.doc.isEmpty ? (p.chapter.isEmpty ? "Cover" : p.chapter) : p.doc
            if heading != lastHeading {
                lastHeading = heading
                out.append(Entry(sectionId: s.id, title: heading, depth: 0, isQuestion: false))
            }
            if p.isQuestion {
                out.append(Entry(sectionId: s.id, title: p.title.isEmpty ? "Question, page \(i + 1)" : p.title, depth: 1, isQuestion: true))
            }
        }
        return any ? out : nil
    }

    /// The PDFs' bookmarks, each on the section showing its page, in the order the sections are.
    private static func bookmarkEntries(_ sections: [Entity], _ pdfs: [String: PDFContents]) -> [Entry]? {
        var at: [String: [Int: String]] = [:]
        var docs: [String] = []
        for s in sections {
            guard let (doc, page) = pdfPage(s), at[doc]?[page] == nil else { continue }
            if at[doc] == nil { docs.append(doc) }
            at[doc, default: [:]][page] = s.id
        }
        let order = Dictionary(sections.enumerated().map { ($1.id, $0) }, uniquingKeysWith: { a, _ in a })
        var out: [(Int, Int, Entry)] = []
        for doc in docs {
            for (n, b) in (pdfs[doc]?.bookmarks ?? []).enumerated() {
                guard let id = at[doc]?[b.page], let i = order[id] else { continue }
                let question = b.label.hasPrefix(questionPrefix)
                let label = question ? String(b.label.dropFirst(questionPrefix.count)) : b.label
                let title = label.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !title.isEmpty else { continue }
                out.append((i, n, Entry(sectionId: id, title: title, depth: min(b.depth, 2), isQuestion: question)))
            }
        }
        guard !out.isEmpty else { return nil }
        // Stable by section, then by the bookmark's own order.
        return out.sorted { ($0.0, $0.1) < ($1.0, $1.1) }.map(\.2)
    }

    /// A book: one entry per chapter, at its first section.
    private static func chapterEntries(_ sections: [Entity]) -> [Entry] {
        var out: [Entry] = []
        for (i, s) in sections.enumerated() {
            let chapter = s.data["chapter"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !chapter.isEmpty, let last = out.last, last.title == chapter, last.depth == 0 {
                out[out.count - 1].pages += 1
                continue
            }
            out.append(Entry(sectionId: s.id, title: chapter.isEmpty ? title(s, index: i) : chapter, depth: 0, isQuestion: false))
        }
        return out
    }
}
