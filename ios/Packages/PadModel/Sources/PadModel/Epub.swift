import Foundation

// EPUB import: port of src/lib/epub.ts. The book's spine, chapter by chapter, as Markdown sections
// a screen or so tall with a ruled notes margin on the right. Text and pictures only. Goldens:
// tests/golden/epub.golden.ts. Strings are handled in UTF-16 (NSString) where the TypeScript
// slices by index, so cut-outs match.

public struct EpubBook: Sendable {
    public var title: String
    public var author: String?
    /// Each chapter: its title and blocks (JSON as `Block` in src/lib/schema.ts).
    public var chapters: [(title: String, blocks: [JSONValue])]
    public var cover: (bytes: Data, mime: String)?
    public var warnings: [String]
    /// Each problem where it happened (kind, chapter index and title, detail).
    public var diagnostics: [JSONValue]
}

public enum Epub {
    public static let maxBytes = 100 * 1024 * 1024
    public static let chunkChars = 3200
    public static let maxBookSections = 3000
    public static let readingMargin = 0.32

    /// Turns a picture into an image block's src (a data: URL), or nil to leave it out.
    public typealias ImageResolver = @Sendable (Data, String, String) async -> String?

    public static func signature(_ bytes: Data) -> Bool {
        bytes.count >= 4 && bytes[bytes.startIndex] == 0x50 && bytes[bytes.startIndex + 1] == 0x4b && bytes[bytes.startIndex + 2] == 3 && bytes[bytes.startIndex + 3] == 4
    }

    // MARK: Tokens

    enum Token {
        case open(name: String, attrs: [(String, String)], selfClosing: Bool, at: Int, end: Int)
        case close(name: String, at: Int, end: Int)
        case text(String)
    }

    static let named: [String: String] = [
        "amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": "\u{00A0}", "mdash": "—", "ndash": "–", "hellip": "…", "lsquo": "‘", "rsquo": "’", "ldquo": "“", "rdquo": "”",
        "laquo": "«", "raquo": "»", "copy": "©", "shy": "", "eacute": "é", "egrave": "è", "agrave": "à", "ccedil": "ç", "uuml": "ü", "ouml": "ö", "auml": "ä", "thinsp": "\u{2009}", "emsp": "\u{2003}", "ensp": "\u{2002}",
    ]

    public static func decodeEntities(_ s: String) -> String {
        guard s.contains("&") else { return s }
        return JSRegex.replace(s, "&(#x[0-9a-f]+|#\\d+|[a-z]+);", .caseInsensitive) { g in
            let e = g[1]!
            if e.hasPrefix("#") {
                let x = e.dropFirst()
                let code = x.first == "x" || x.first == "X" ? UInt32(x.dropFirst(), radix: 16) : UInt32(x, radix: 10)
                guard let code, code > 0, code <= 0x10ffff, let scalar = Unicode.Scalar(code) else { return "" }
                return String(Character(scalar))
            }
            return named[e.lowercased()] ?? g[0]!
        }
    }

    static func local(_ name: String) -> String {
        let n = name.lowercased()
        if let i = n.lastIndex(of: ":") { return String(n[n.index(after: i)...]) }
        return n
    }

    static func attr(_ a: [(String, String)], _ name: String) -> String? {
        a.first { $0.0 == name }?.1 ?? a.first { $0.0.hasSuffix(":\(name)") }?.1
    }

    static let tokenPattern = #"<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[!?][^>]*>|<\/\s*([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|[^<]+|<"#
    static let attrPattern = #"([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?"#

    static func tokens(_ src: String) -> [Token] {
        let ns = src as NSString
        var out: [Token] = []
        for m in JSRegex.re(tokenPattern).matches(in: src, range: NSRange(location: 0, length: ns.length)) {
            func g(_ i: Int) -> String? { let r = m.range(at: i); return r.location == NSNotFound ? nil : ns.substring(with: r) }
            let s = ns.substring(with: m.range)
            let at = m.range.location, end = m.range.location + m.range.length
            if let cdata = g(1) { out.append(.text(cdata)) }
            else if let close = g(2), !close.isEmpty { out.append(.close(name: local(close), at: at, end: end)) }
            else if let open = g(3), !open.isEmpty {
                var attrs: [(String, String)] = []
                for a in JSRegex.matches(g(4) ?? "", attrPattern) {
                    let key = a[1]!.lowercased(), value = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "")
                    if let i = attrs.firstIndex(where: { $0.0 == key }) { attrs[i].1 = value } else { attrs.append((key, value)) }
                }
                out.append(.open(name: local(open), attrs: attrs, selfClosing: g(5) == "/", at: at, end: end))
            } else if !s.hasPrefix("<") { out.append(.text(decodeEntities(s))) }
            else if s == "<" { out.append(.text("<")) }
        }
        return out
    }

    static func elementTexts(_ xml: String, _ name: String) -> [String] {
        var out: [String] = []
        var depth = 0, buf = ""
        for tok in tokens(xml) {
            switch tok {
            case .open(let n, _, let selfClosing, _, _) where n == name && !selfClosing:
                if depth == 0 { buf = "" }
                depth += 1
            case .close(let n, _, _) where n == name && depth > 0:
                depth -= 1
                if depth == 0 { out.append(JSRegex.replace(buf, #"\s+"#, with: " ").jsTrim) }
            case .text(let t) where depth > 0:
                buf += t
            default: break
            }
        }
        return out.filter { !$0.isEmpty }
    }

    // MARK: Paths

    public static func resolvePath(_ base: String, _ href: String) -> String {
        let stripped = JSRegex.replace(href, "[#?].*$", with: "")
        let clean = stripped.removingPercentEncoding ?? stripped
        if clean.isEmpty { return "" }
        var parts: [String] = clean.hasPrefix("/") ? [] : Array(base.components(separatedBy: "/").dropLast())
        for p in clean.components(separatedBy: "/") {
            if p == ".." { _ = parts.popLast() } else if !p.isEmpty && p != "." { parts.append(p) }
        }
        return parts.joined(separator: "/")
    }

    // MARK: Markdown

    public static func escapeMd(_ s: String) -> String {
        JSRegex.replace(s, #"[\\`*_\[\]<>$~|{}]"#, with: #"\\$0"#)
    }

    static func escapeStart(_ s: String) -> String {
        JSRegex.replace(s, #"^(\s*)(#{1,6}(?=\s)|[-+](?=\s)|(\d+)([.)])(?=\s)|=+\s*$|:::)"#, global: false) { g in
            let ws = g[1] ?? "", mark = g[2] ?? ""
            if let num = g[3], let dot = g[4] { return "\(ws)\(num)\\\(dot)" }
            return "\(ws)\\\(mark)"
        }
    }

    static let block: Set<String> = ["p", "div", "section", "article", "header", "footer", "aside", "main", "figure", "figcaption", "li", "dd", "dt", "tr", "table", "pre", "center", "address", "body", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "dl", "nav"]
    static let skipTags: Set<String> = ["head", "script", "style", "title", "noscript", "template"]
    static let svgShapes: Set<String> = ["path", "circle", "rect", "line", "polygon", "polyline", "ellipse", "text", "use"]

    public enum Piece: Sendable, Equatable {
        case md(String)
        case image(String, alt: String)
        case svg(String, alt: String)
    }

    static func subtree(_ toks: [Token], _ i: inout Int, name: String, attrs: [(String, String)]) -> MathNode {
        // A stack of (name, attrs, children); closed nodes fold into their parent.
        var stack: [(name: String, attrs: [(String, String)], children: [MathNode])] = [(name, attrs, [])]
        func fold(to depth: Int) {
            while stack.count > depth {
                let n = stack.removeLast()
                stack[stack.count - 1].children.append(.element(name: n.name, attrs: n.attrs, children: n.children))
            }
        }
        while i < toks.count {
            let tok = toks[i]
            i += 1
            switch tok {
            case .open(let n, let a, let selfClosing, _, _):
                if selfClosing { stack[stack.count - 1].children.append(.element(name: n, attrs: a, children: [])) }
                else { stack.append((n, a, [])) }
            case .close(let n, _, _):
                guard let idx = stack.map(\.name).lastIndex(of: n) else { continue }
                if idx == 0 {
                    fold(to: 1)
                    let root = stack[0]
                    return .element(name: root.name, attrs: root.attrs, children: root.children)
                }
                fold(to: idx)
            case .text(let t):
                stack[stack.count - 1].children.append(.text(t))
            }
        }
        fold(to: 1)
        return .element(name: stack[0].name, attrs: stack[0].attrs, children: stack[0].children)
    }

    static func svgElement(_ src: String, _ toks: [Token], _ i: inout Int, attrs: [(String, String)], at: Int, openEnd: Int) -> (source: String, alt: String, shapes: Bool, images: [String]) {
        var depth = 1, end = openEnd, title = "", desc = "", inTitle = 0, inDesc = 0, shapes = false
        var images: [String] = []
        loop: while i < toks.count {
            let tok = toks[i]
            i += 1
            switch tok {
            case .open(let n, let a, let selfClosing, _, _):
                if n == "svg" && !selfClosing { depth += 1 }
                if n == "title" && !selfClosing && title.isEmpty { inTitle += 1 }
                if n == "desc" && !selfClosing && desc.isEmpty { inDesc += 1 }
                if svgShapes.contains(n) { shapes = true }
                if n == "image", let href = attr(a, "href"), !href.isEmpty { images.append(href) }
            case .close(let n, _, let e):
                end = e
                if n == "title" { inTitle = 0 }
                if n == "desc" { inDesc = 0 }
                if n == "svg" { depth -= 1; if depth == 0 { break loop } }
            case .text(let t):
                if inTitle > 0 { title += t } else if inDesc > 0 { desc += t }
            }
        }
        func clean(_ s: String?) -> String { JSRegex.replace(s ?? "", #"\s+"#, with: " ").jsTrim }
        let label = clean(attrs.first { $0.0 == "aria-label" }?.1)
        let alt = !label.isEmpty ? label : !clean(title).isEmpty ? clean(title) : clean(desc)
        return ((src as NSString).substring(with: NSRange(location: at, length: end - at)), alt, shapes, images)
    }

    /// `xhtmlPieces`: one XHTML document as Markdown paragraphs and picture references, in order.
    public static func pieces(_ xhtml: String) -> (pieces: [Piece], heading: String?, mathFallbacks: Int) {
        var pieces: [Piece] = []
        var heading: String?
        var mathFallbacks = 0
        var stack: [(name: String, buf: String)] = [("", "")]
        var skip = 0, quote = 0, list = 0, pre = 0, head = 0, hidden = 0

        func close(_ name: String) {
            guard let i = stack.map(\.name).lastIndex(of: name), i > 0 else { return }
            while stack.count > i {
                let (n, buf) = stack.removeLast()
                let mark = n == "b" || n == "strong" ? "**" : "*"
                let core = buf.jsTrim
                let parentBuf = stack[stack.count - 1].buf
                let lead = JSRegex.test(parentBuf, #"(^|\s)$"#) ? "" : String(buf.dropLast(buf.jsTrimStart.count))
                let trail = String(buf.dropFirst(buf.jsTrimEnd.count))
                stack[stack.count - 1].buf += !core.isEmpty && !JSRegex.test(core, #"^\\?[*]+$"#) ? "\(lead)\(mark)\(core)\(mark)\(trail)" : buf
            }
        }
        func flush() {
            while stack.count > 1 { close(stack[stack.count - 1].name) }
            let raw = JSRegex.replace(stack[0].buf, "[ \\t\\r\\f\u{00A0}]*\\n[ \\t\\r\\f\u{00A0}]*", with: "\n").jsTrim
            stack[0].buf = ""
            if JSRegex.replace(raw, #"\\"#, with: "").jsTrim.isEmpty { return }
            var md = raw.components(separatedBy: "\n").enumerated().map { $0.offset == 0 ? escapeStart($0.element) : $0.element }.joined(separator: "  \n")
            if head > 0 {
                if heading == nil { heading = JSRegex.replace(JSRegex.replace(raw, #"\\(.)"#, with: "$1"), "[*]", with: "").jsTrim }
                md = "\(head <= 2 ? "##" : "###") \(JSRegex.replace(md, " {2}\\n", with: " "))"
            } else if list > 0 { md = "- \(md)" }
            if quote > 0 { md = md.components(separatedBy: "\n").map { "> \($0)" }.joined(separator: "\n") }
            pieces.append(.md(md))
        }
        func text(_ s: String) {
            var t = pre > 0 ? s : JSRegex.replace(s, "[ \\t\\n\\r\\f]+", with: " ")
            let top = stack[stack.count - 1].buf
            if pre == 0 && (JSRegex.test(top, "[ \\n]$") || (top.isEmpty && stack.count == 1)) { t = JSRegex.replace(t, "^ ", global: false, with: "") }
            stack[stack.count - 1].buf += escapeMd(t)
        }

        let toks = tokens(xhtml)
        var i = 0
        while i < toks.count {
            let tok = toks[i]
            i += 1
            switch tok {
            case .open(let n, let attrs, let selfClosing, let at, let end):
                if skipTags.contains(n) { if !selfClosing { skip += 1 }; continue }
                if skip > 0 { continue }
                if hidden > 0 && !selfClosing { hidden += 1; continue }
                if hidden > 0 { continue }
                if attrs.contains(where: { $0.0 == "hidden" }) || JSRegex.test(attrs.first { $0.0 == "style" }?.1 ?? "", #"display\s*:\s*none"#, .caseInsensitive)
                    || JSRegex.test(attr(attrs, "type") ?? "", "pagebreak") {
                    if !selfClosing { hidden = 1 }
                    continue
                }
                if n == "math" {
                    if selfClosing { continue }
                    let math = subtree(toks, &i, name: n, attrs: attrs)
                    let display = math.attr("display") == "block" || math.attr("mode") == "display"
                    if let latex = MathML.toLatex(math) {
                        if display { flush(); pieces.append(.md("$$\n\(latex)\n$$")) }
                        else { stack[stack.count - 1].buf += "$\(latex)$" }
                    } else {
                        mathFallbacks += 1
                        let fallback = MathML.fallback(math)
                        if display { flush(); if !fallback.isEmpty { pieces.append(.md(escapeMd(fallback))) } }
                        else if !fallback.isEmpty { text(fallback) }
                    }
                    continue
                }
                if n == "svg" {
                    if selfClosing { continue }
                    let svg = svgElement(xhtml, toks, &i, attrs: attrs, at: at, openEnd: end)
                    let raster = svg.images.filter { !JSRegex.test($0, "^(data:|https?:)") }
                    flush()
                    if !svg.shapes && !raster.isEmpty { for image in raster { pieces.append(.image(image, alt: svg.alt)) } }
                    else { pieces.append(.svg(svg.source, alt: svg.alt)) }
                    continue
                }
                if n == "img" || n == "image" {
                    let src = n == "img" ? (attrs.first { $0.0 == "src" }?.1 ?? "") : (attr(attrs, "href") ?? "")
                    if !src.isEmpty && !JSRegex.test(src, "^(data:|https?:)") {
                        flush()
                        pieces.append(.image(src, alt: attrs.first { $0.0 == "alt" }?.1 ?? ""))
                    }
                    continue
                }
                if n == "br" {
                    stack[stack.count - 1].buf = JSRegex.replace(stack[stack.count - 1].buf, " $", global: false, with: "") + "\n"
                    continue
                }
                if n == "hr" { flush(); pieces.append(.md("* * *")); continue }
                if block.contains(n) { flush() }
                if selfClosing { continue }
                if JSRegex.test(n, "^h[1-6]$") { head = Int(String(n.last!))! }
                else if n == "blockquote" { quote += 1 }
                else if n == "ul" || n == "ol" { list += 1 }
                else if n == "pre" { pre += 1 }
                else if ["em", "i", "strong", "b", "cite"].contains(n) { stack.append((n == "cite" ? "i" : n, "")) }
            case .close(let n, _, _):
                if skipTags.contains(n) { skip = max(0, skip - 1); continue }
                if skip > 0 { continue }
                if hidden > 0 { hidden -= 1; continue }
                if ["em", "i", "strong", "b", "cite"].contains(n) { close(n == "cite" ? "i" : n) }
                else if block.contains(n) {
                    flush()
                    if JSRegex.test(n, "^h[1-6]$") { head = 0 }
                    else if n == "blockquote" { quote = max(0, quote - 1) }
                    else if n == "ul" || n == "ol" { list = max(0, list - 1) }
                    else if n == "pre" { pre = max(0, pre - 1) }
                }
            case .text(let t):
                if skip == 0 && hidden == 0 { text(t) }
            }
        }
        flush()
        return (pieces, heading, mathFallbacks)
    }

    // MARK: The package

    static let fontObfuscation = ["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"]
    static let imageMime = ["jpg": "image/jpeg", "jpeg": "image/jpeg", "png": "image/png", "gif": "image/gif", "webp": "image/webp", "svg": "image/svg+xml"]
    static let drm = "This EPUB is DRM-protected. Use a DRM-free copy (Standard Ebooks, Project Gutenberg, or a DRM-free store)."

    struct ManifestItem { var href: String; var type: String; var props: String }

    static func ext(_ path: String) -> String { (path.components(separatedBy: ".").last ?? "").lowercased() }

    /// `parseEpub`.
    public static func parse(_ bytes: Data, image: ImageResolver = { _, _, _ in nil }) async throws -> EpubBook {
        func fail(_ m: String) -> ZipReader.Failure { .message(m) }
        guard signature(bytes) else { throw fail("Not an EPUB file.") }
        let zip = try ZipReader(bytes)
        if zip.has("META-INF/rights.xml") { throw fail(drm) }
        if zip.has("META-INF/encryption.xml") {
            let enc = try zip.text("META-INF/encryption.xml")
            let algorithms = JSRegex.matches(enc, #"Algorithm\s*=\s*["']([^"']+)["']"#).compactMap { $0[1] }
            let methods = JSRegex.matches(enc, #"<(?:\w+:)?EncryptionMethod[^>]*Algorithm\s*=\s*["']([^"']+)["']"#).compactMap { $0[1] }
            if (methods.isEmpty ? algorithms : methods).contains(where: { !fontObfuscation.contains($0) }) { throw fail(drm) }
        }
        guard let container = try? zip.text("META-INF/container.xml") else { throw fail("Not an EPUB: META-INF/container.xml is missing.") }
        var opfPath = ""
        for tok in tokens(container) {
            if case .open("rootfile", let a, _, _, _) = tok, let p = a.first(where: { $0.0 == "full-path" })?.1, !p.isEmpty { opfPath = p; break }
        }
        guard !opfPath.isEmpty else { throw fail("Not an EPUB: no package file.") }
        let opf = try zip.text(opfPath)

        var manifest: [String: ManifestItem] = [:]
        var manifestOrder: [String] = []
        var spine: [String] = []
        var ncxId = "", coverId = ""
        for tok in tokens(opf) {
            guard case .open(let name, let a, _, _, _) = tok else { continue }
            let get = { (k: String) in a.first { $0.0 == k }?.1 }
            if name == "meta", get("name") == "cover", let c = get("content"), !c.isEmpty { coverId = c }
            if name == "item", let id = get("id"), !id.isEmpty, let href = get("href"), !href.isEmpty {
                if manifest[id] == nil { manifestOrder.append(id) }
                manifest[id] = ManifestItem(href: resolvePath(opfPath, href), type: get("media-type") ?? "", props: get("properties") ?? "")
            } else if name == "itemref", let ref = get("idref"), !ref.isEmpty, get("linear") != "no" { spine.append(ref) }
            else if name == "spine" { ncxId = get("toc") ?? "" }
        }
        let items = manifestOrder.compactMap { manifest[$0] }
        let title = elementTexts(opf, "title").first ?? "Untitled book"
        let author = elementTexts(opf, "creator").first

        let toc = tableOfContents(zip, items: items, manifest: manifest, ncxId: ncxId)
        var chapters: [(title: String, blocks: [JSONValue])] = []
        var images: [String: String?] = [:]
        var mathFallbacks = 0, svgFallbacks = 0
        var diagnostics: [JSONValue] = []
        for (n, id) in spine.enumerated() {
            guard let item = manifest[id], JSRegex.test(item.type, "x?html"), zip.has(item.href) else { continue }
            let (parts, heading, fellBack) = pieces(try zip.text(item.href))
            mathFallbacks += fellBack
            var blocks: [JSONValue] = []
            var here: [(kind: String, detail: String)] = []
            if fellBack > 0 { here.append(("unsupported-math", "\(fellBack) equation\(fellBack == 1 ? "" : "s") shown as plain text")) }
            func picture(_ src: String?, _ alt: String, svg: Bool, path: String) {
                if let src {
                    var b: [String: JSONValue] = ["type": "image", "src": .string(src), "width": .double(0.7)]
                    if !alt.isEmpty { b["alt"] = .string(alt.jsPrefix(500)) }
                    blocks.append(.object(b))
                } else if svg {
                    svgFallbacks += 1
                    here.append(("svg-fallback", !alt.isEmpty ? "illustration \"\(alt.jsPrefix(80))\" kept as its description" : "an illustration without a description was left out"))
                    blocks.append(.object(["type": "markdown", "text": .string(!alt.isEmpty ? "*Illustration: \(escapeMd(alt.jsPrefix(500)))*" : "*Illustration omitted*")]))
                } else {
                    here.append(("missing-illustration", "picture \(path.components(separatedBy: "/").last ?? path) couldn't be read"))
                }
            }
            for (k, p) in parts.enumerated() {
                switch p {
                case .md(let md):
                    blocks.append(.object(["type": "markdown", "text": .string(md)]))
                case .svg(let source, let alt):
                    let path = "\(item.href)#svg-\(k)"
                    picture(await image(Data(sanitizeSvg(source).utf8), "image/svg+xml", path), alt, svg: true, path: path)
                case .image(let src, let alt):
                    let path = resolvePath(item.href, src)
                    guard zip.has(path) else {
                        here.append(("missing-illustration", "picture \(src.components(separatedBy: "/").last ?? src) isn't in the book\(!alt.isEmpty ? " (\"\(alt.jsPrefix(60))\")" : "")"))
                        continue
                    }
                    let mime = imageMime[ext(path)] ?? ""
                    if images[path] == nil {
                        if mime.isEmpty { images[path] = .some(nil) }
                        else {
                            let data: Data? = mime == "image/svg+xml" ? (try? zip.text(path)).map { Data(sanitizeSvg($0).utf8) } : try? zip.bytes(of: path)
                            images[path] = .some(data != nil ? await image(data!, mime, path) : nil)
                        }
                    }
                    picture(images[path]!, alt, svg: mime == "image/svg+xml", path: path)
                }
            }
            if blocks.isEmpty { continue }
            let chapterTitle = toc[item.href] ?? heading ?? (n == 0 ? title : "Part \(chapters.count + 1)")
            for d in here {
                diagnostics.append(.object(["kind": .string(d.kind), "chapter": .int(Int64(chapters.count)), "chapterTitle": .string(chapterTitle), "detail": .string(d.detail)]))
            }
            chapters.append((chapterTitle, blocks))
        }
        guard !chapters.isEmpty else { throw fail("This EPUB has no readable chapters.") }
        let coverItem = items.first { $0.props.split(whereSeparator: \.isWhitespace).contains("cover-image") } ?? manifest[coverId]
        var cover: (Data, String)?
        if let c = coverItem {
            let mime = imageMime[ext(c.href)] ?? c.type
            if mime != "image/svg+xml", mime.hasPrefix("image/"), zip.has(c.href), let data = try? zip.bytes(of: c.href) { cover = (data, mime) }
        }
        var warnings: [String] = []
        if mathFallbacks > 0 { warnings.append("\(mathFallbacks) equation\(mathFallbacks == 1 ? "" : "s") couldn't be converted and \(mathFallbacks == 1 ? "is" : "are") shown as plain text.") }
        if svgFallbacks > 0 { warnings.append("\(svgFallbacks) illustration\(svgFallbacks == 1 ? "" : "s") couldn't be converted; \(svgFallbacks == 1 ? "its description is" : "their descriptions are") kept in place.") }
        return EpubBook(title: title, author: author, chapters: chapters, cover: cover, warnings: warnings, diagnostics: diagnostics)
    }

    static func tableOfContents(_ zip: ZipReader, items: [ManifestItem], manifest: [String: ManifestItem], ncxId: String) -> [String: String] {
        var out: [String: String] = [:]
        func add(_ base: String, _ href: String?, _ label: String) {
            let path = href.map { resolvePath(base, $0) } ?? ""
            let clean = JSRegex.replace(label, #"\s+"#, with: " ").jsTrim
            if !path.isEmpty, !clean.isEmpty, out[path] == nil { out[path] = clean.jsPrefix(200) }
        }
        if let nav = items.first(where: { $0.props.split(whereSeparator: \.isWhitespace).contains("nav") }), zip.has(nav.href), let src = try? zip.text(nav.href) {
            var inToc = false, depth = 0, inA = false, label = ""
            var href: String?
            loop: for tok in tokens(src) {
                switch tok {
                case .open("nav", let a, _, _, _):
                    if inToc { depth += 1 }
                    else if JSRegex.test(attr(a, "type") ?? "", "toc") || a.first(where: { $0.0 == "id" })?.1 == "toc" { inToc = true }
                case .close("nav", _, _) where inToc:
                    if depth > 0 { depth -= 1 } else { break loop }
                case .open("a", let a, _, _, _) where inToc:
                    inA = true
                    href = a.first { $0.0 == "href" }?.1
                    label = ""
                case .close("a", _, _) where inToc:
                    inA = false
                    add(nav.href, href, label)
                case .text(let t) where inA:
                    label += t
                default: break
                }
            }
            if !out.isEmpty { return out }
        }
        if let ncx = manifest[ncxId] ?? items.first(where: { $0.type == "application/x-dtbncx+xml" }), zip.has(ncx.href), let src = try? zip.text(ncx.href) {
            var label = "", inText = false
            for tok in tokens(src) {
                switch tok {
                case .open("navpoint", _, _, _, _): label = ""
                case .open("text", _, _, _, _): inText = true
                case .close("text", _, _): inText = false
                case .text(let t) where inText: label += t
                case .open("content", let a, _, _, _) where !label.isEmpty:
                    add(ncx.href, a.first { $0.0 == "src" }?.1, label)
                    label = ""
                default: break
                }
            }
        }
        return out
    }

    // MARK: SVG

    /// `sanitizeSvg`: no scripts, foreign HTML, handlers, animation, entities or outside links.
    public static func sanitizeSvg(_ svg: String) -> String {
        var out = svg
        var before: String
        let ci: NSRegularExpression.Options = [.caseInsensitive]
        let banned = "script|foreignObject|iframe|animate|animateMotion|animateTransform|animateColor|set|handler|listener"
        repeat {
            before = out
            out = JSRegex.replace(out, #"<!DOCTYPE[^\[>]*(\[[\s\S]*?\])?\s*>"#, ci, with: "")
            out = JSRegex.replace(out, #"<!ENTITY[\s\S]*?>"#, ci, with: "")
            out = JSRegex.replace(out, #"<\?xml-stylesheet[\s\S]*?\?>"#, ci, with: "")
            out = JSRegex.replace(out, #"<((?:[\w.-]+:)?(?:"# + banned + #"))\b[^>]*?\/>"#, ci, with: "")
            out = JSRegex.replace(out, #"<((?:[\w.-]+:)?(?:"# + banned + #"))\b[\s\S]*?<\/\1\s*>"#, ci, with: "")
            out = JSRegex.replace(out, #"<\/?(?:[\w.-]+:)?(?:script|foreignObject|iframe)\b[^>]*>"#, ci, with: "")
            out = JSRegex.replace(out, #"\s(?:[\w.-]+:)?on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)"#, ci, with: "")
            out = JSRegex.replace(out, #"\s((?:[\w.-]+:)?href)\s*=\s*("([^"]*)"|'([^']*)'|[^\s>]+)"#, ci) { g in
                let m = g[0]!
                let value = (g[3] ?? g[4] ?? JSRegex.replace(m, #"^[^=]*=\s*"#, global: false, with: "")).jsTrim
                return JSRegex.test(value, #"^#|^data:image\/(png|jpe?g|gif|webp);"#, ci) ? m : ""
            }
            out = JSRegex.replace(out, #"@import[^;]*;?"#, ci, with: "")
            out = JSRegex.replace(out, #"url\(\s*(['"]?)(?!#|data:image\/(png|jpe?g|gif|webp);)[^)]*\)"#, ci, with: "none")
            out = JSRegex.replace(out, "javascript:", ci, with: "")
        } while out != before
        let final = out
        out = JSRegex.replace(out, #"^\s*<((?:[\w.-]+:)?svg)\b([^>]*)>"#, ci, global: false) { g in
            let m = g[0]!, tag = g[1]!, attrs = g[2] ?? ""
            var extra = ""
            let prefix = tag.contains(":") ? String(tag.split(separator: ":")[0]) : ""
            let hasNs = prefix.isEmpty ? JSRegex.test(attrs, #"\sxmlns\s*="#) : JSRegex.test(attrs, "\\sxmlns:\(prefix)\\s*=")
            if !hasNs { extra += " xmlns\(prefix.isEmpty ? "" : ":\(prefix)")=\"http://www.w3.org/2000/svg\"" }
            if JSRegex.test(final, #"\bxlink:"#) && !JSRegex.test(attrs, #"\sxmlns:xlink\s*="#) { extra += " xmlns:xlink=\"http://www.w3.org/1999/xlink\"" }
            return extra.isEmpty ? m : "<\(tag)\(extra)\(attrs)>"
        }
        return out
    }

    // MARK: Sections

    /// `bookSections`: each chapter split at paragraph breaks into parts of about `chunkChars`,
    /// pictures in place, every section with the notes margin (`Omit<SectionData, "order" | "createdAt">`).
    public static func sections(_ book: EpubBook) throws -> [JSONValue] {
        var out: [JSONValue] = []
        for ch in book.chapters {
            var blocks: [JSONValue] = [], text: [String] = []
            var chars = 0, part = 0
            func flushText() {
                if !text.isEmpty { blocks.append(.object(["type": "markdown", "text": .string(text.joined(separator: "\n\n"))])) }
                text = []
            }
            func flushSection() {
                flushText()
                guard !blocks.isEmpty else { return }
                var s: [String: JSONValue] = ["chapter": .string(ch.title), "blocks": .array(blocks), "template": "plain", "minHeight": 360,
                                              "margin": .object(["side": "right", "width": .double(readingMargin)])]
                if part > 0 { s["part"] = .int(Int64(part)) }
                out.append(.object(s))
                blocks = []
                chars = 0
                part += 1
            }
            for b in ch.blocks {
                if b["type"]?.string == "markdown" {
                    let t = b["text"]?.string ?? ""
                    if chars > chunkChars / 2 && JSRegex.test(t, "^#{2,3} ") { flushSection() }
                    text.append(t)
                    chars += t.jsLength
                } else {
                    flushText()
                    blocks.append(b)
                    chars += 600
                }
                if chars >= chunkChars { flushSection() }
            }
            flushSection()
        }
        if out.count > maxBookSections { throw ZipReader.Failure.message("This book is too long to import (over \(maxBookSections) pages).") }
        return out
    }
}
