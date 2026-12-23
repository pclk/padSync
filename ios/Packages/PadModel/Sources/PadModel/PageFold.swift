import Foundation

/// What a drop-down on a printed page holds, read from the page's own HTML: its words as Markdown
/// with their maths, its pictures, and the drop-downs inside it. A page is drawn with its drop-downs
/// closed, so the iPad shows one in a card (PageFoldCard.swift); src/lib/page-folds.ts takes the same
/// drop-down out of the same HTML on the web.
public struct PageFold: Equatable, Sendable {
    public indirect enum Piece: Equatable, Sendable {
        case text(String)
        /// A picture's `src` (a data URL: pages carry their pictures) and what it shows.
        case picture(src: String, alt: String)
        case fold(PageFold)
    }

    public var title: String
    public var pieces: [Piece]

    public init(title: String, pieces: [Piece]) { self.title = title; self.pieces = pieces }

    /// How many pictures it holds, the ones inside its own drop-downs too.
    public var pictures: Int {
        pieces.reduce(0) { n, p in
            switch p {
            case .text: n
            case .picture: n + 1
            case .fold(let f): n + f.pictures
            }
        }
    }

    /// The `n`th drop-down of a page's body, counted as its `<summary>`s are, nested ones too.
    public static func read(body: String, at n: Int) -> PageFold? {
        guard n >= 0, let html = fragment(body, n) else { return nil }
        var reader = Reader()
        for token in Epub.tokens(html) { reader.read(token) }
        return reader.finish()
    }

    /// The `n`th drop-down's HTML, from its `<details` to the matching end. Found by its tags alone, so
    /// a page of large pictures isn't parsed whole.
    static func fragment(_ body: String, _ n: Int) -> String? {
        let ns = body as NSString
        var open: [Int] = []
        var from = 0, seen = 0, wanted: Int?
        let tags = JSRegex.re("<(/?)(details|summary)(?=[\\s>/])", .caseInsensitive)
        for m in tags.matches(in: body, range: NSRange(location: 0, length: ns.length)) {
            let closing = m.range(at: 1).length > 0, details = ns.substring(with: m.range(at: 2)).lowercased() == "details"
            if details, !closing { open.append(m.range.location) }
            else if details, let start = open.popLast() {
                if wanted == open.count {
                    let end = ns.range(of: ">", options: [], range: NSRange(location: m.range.location, length: ns.length - m.range.location))
                    from = start
                    return ns.substring(with: NSRange(location: from, length: (end.location == NSNotFound ? ns.length : end.upperBound) - from))
                }
            } else if !details, !closing {
                if seen == n { guard !open.isEmpty else { return nil }; wanted = open.count - 1 }
                seen += 1
            }
        }
        return nil
    }

    // MARK: HTML to pieces

    private struct Reader {
        /// Drop-downs being read, outermost first; the first is the one asked for.
        private var folds: [PageFold] = []
        private var done: PageFold?
        private var buf = ""
        private var lists: [(ordered: Bool, n: Int)] = []
        private var rows = 0
        private var skip = 0
        private var pre = false
        private var display = false
        /// What each open element writes at its end.
        private var ends: [(name: String, end: (inout Reader) -> Void)] = []

        private static let dropped: Set<String> = ["script", "style", "svg", "iframe", "noscript", "template", "title", "button"]
        private static let void: Set<String> = ["br", "img", "hr", "input", "wbr", "source", "track", "col"]
        private static let blocks: Set<String> = ["p", "div", "section", "article", "aside", "figure", "figcaption", "blockquote", "header", "footer", "dl", "dt", "dd", "table"]

        mutating func finish() -> PageFold? {
            while let e = ends.popLast() { e.end(&self) }
            return done
        }

        /// Ends the paragraph being written.
        private mutating func flush() {
            let text = (pre || buf.hasPrefix("```") ? buf : JSRegex.replace(buf, " *(\\n+) *") { $0[1] ?? "\n" }).trimmingCharacters(in: .whitespacesAndNewlines)
            buf = ""
            guard !text.isEmpty, !folds.isEmpty else { return }
            let i = folds.count - 1
            if case .text(let before)? = folds[i].pieces.last { folds[i].pieces[folds[i].pieces.count - 1] = .text(before + "\n\n" + text) }
            else { folds[i].pieces.append(.text(text)) }
        }

        private mutating func block() { if lists.isEmpty && rows == 0 { flush() } else if !buf.hasSuffix(" ") { buf += " " } }

        mutating func read(_ token: Epub.Token) {
            switch token {
            case .text(let s):
                guard skip == 0 else { return }
                if pre { buf += s; return }
                let t = JSRegex.replace(s, "\\s+") { _ in " " }
                let words = display || ends.contains(where: { $0.name == "maths" }) ? t : PageFold.markdown(t, inline: !lists.isEmpty || rows > 0 || ends.contains { $0.name == "summary" })
                buf += buf.isEmpty || buf.hasSuffix(" ") || buf.hasSuffix("\n") ? String(words.drop { $0 == " " }) : words
            case .close(let name, _, _):
                if skip > 0 { if PageFold.Reader.dropped.contains(name) { skip -= 1 }; return }
                guard let i = ends.lastIndex(where: { $0.name == name }) else { return }
                while ends.count > i { let e = ends.removeLast(); e.end(&self) }
            case .open(let name, let attrs, let selfClosing, _, _):
                if skip > 0 { if PageFold.Reader.dropped.contains(name), !selfClosing { skip += 1 }; return }
                if PageFold.Reader.dropped.contains(name) { if !selfClosing { skip = 1 }; return }
                open(name, attrs)
            }
        }

        private mutating func open(_ name: String, _ attrs: [(String, String)]) {
            let attr = { (k: String) in attrs.first { $0.0 == k }?.1 }
            let classes = Set((attr("class") ?? "").split(separator: " ").map(String.init))
            func ends(_ end: @escaping (inout Reader) -> Void) { self.ends.append((name, end)) }
            /// Marks around a run of words, left out when it turns out empty.
            func wrap(_ before: String, _ after: String) {
                buf += before
                let at = buf.count
                ends { r in
                    let inner = r.buf.count >= at ? String(r.buf.dropFirst(at)) : ""
                    guard r.buf.count >= at else { return }
                    let words = inner.trimmingCharacters(in: .whitespaces)
                    r.buf = String(r.buf.prefix(at - before.count)) + (words.isEmpty ? inner : before + words + after + (inner.hasSuffix(" ") ? " " : ""))
                }
            }
            if let math = attr("data-math") {
                let shown = math == "display" && lists.isEmpty
                if shown { flush() }
                buf += shown ? "\\[" : "\\("
                self.ends.append(("maths", { $0.buf += shown ? "\\]" : "\\)"; if shown { $0.flush() } }))
                // Closed by its own tag's name.
                self.ends[self.ends.count - 1].name = name
                display = true
                let end = self.ends[self.ends.count - 1].end
                self.ends[self.ends.count - 1].end = { end(&$0); $0.display = false }
                return
            }
            switch name {
            case "details":
                flush()
                folds.append(PageFold(title: "", pieces: []))
                let outer = (lists, rows)
                lists = []; rows = 0
                ends { r in
                    r.flush()
                    (r.lists, r.rows) = outer
                    guard let f = r.folds.popLast() else { return }
                    if r.folds.isEmpty { r.done = f } else { r.folds[r.folds.count - 1].pieces.append(.fold(f)) }
                }
            case "summary":
                flush()
                ends { r in
                    if !r.folds.isEmpty { r.folds[r.folds.count - 1].title = r.buf.trimmingCharacters(in: .whitespacesAndNewlines) }
                    r.buf = ""
                }
            case "img":
                block()
                if lists.isEmpty, rows == 0 { flush() }
                if let src = attr("src"), !src.isEmpty, !folds.isEmpty {
                    let kept = buf
                    buf = ""
                    folds[folds.count - 1].pieces.append(.picture(src: src, alt: attr("alt") ?? ""))
                    buf = kept
                }
            case "br": buf += lists.isEmpty && rows == 0 ? "\n" : " "
            case "hr": flush(); buf = "---"; flush()
            case "h1", "h2", "h3", "h4", "h5", "h6":
                flush(); buf = "### "
                ends { r in if r.buf == "### " { r.buf = "" }; r.flush() }
            case "ul", "ol":
                if lists.isEmpty { flush() }
                lists.append((name == "ol", Int(attr("start") ?? "") ?? 1))
                ends { r in _ = r.lists.popLast(); if r.lists.isEmpty { r.flush() } }
            case "li":
                guard let i = lists.indices.last else { return }
                buf = buf.trimmingCharacters(in: .whitespaces) + (buf.isEmpty ? "" : "\n") + (lists[i].ordered ? "\(lists[i].n). " : "- ")
                lists[i].n += 1
                ends { _ in }
            case "tr":
                if rows == 0 { flush() }
                buf += "|"
                let first = rows == 0
                rows += 1
                ends { r in
                    let cells = r.buf.split(separator: "\n").last.map { $0.filter { $0 == "|" }.count - 1 } ?? 0
                    r.buf += "\n" + (first ? "|" + String(repeating: "---|", count: max(1, cells)) + "\n" : "")
                }
            case "td", "th": buf += " "; ends { $0.buf += " |" }
            case "table": flush(); ends { r in r.rows = 0; r.flush() }
            case "b", "strong": wrap("**", "**")
            case "i", "em": wrap("*", "*")
            case "code": if !pre { wrap("`", "`") } else { ends { _ in } }
            case "pre":
                flush(); pre = true; buf = "```\n"
                ends { r in r.pre = false; r.buf += "\n```"; r.flush() }
            case "span" where classes.contains("refs"):
                buf += buf.isEmpty || buf.hasSuffix(" ") ? "— " : " — "
                wrap("*", "*")
            case _ where PageFold.Reader.blocks.contains(name):
                block()
                if classes.contains("label") || classes.contains("qtitle") || classes.contains("q") { wrap("**", "**") }
                else if classes.contains("cite") || classes.contains("why") || name == "figcaption" { wrap("*", "*") }
                else { ends { _ in } }
                let end = self.ends[self.ends.count - 1].end
                self.ends[self.ends.count - 1].end = { end(&$0); $0.block() }
            case _ where PageFold.Reader.void.contains(name): break
            default: ends { _ in }
            }
        }
    }

    /// A run of a page's words as Markdown: its own marks escaped, its maths left as it is, and maths
    /// set on its own line put on one (inline where a line of its own can't be: a list, a table).
    static func markdown(_ s: String, inline: Bool) -> String {
        var out = "", rest = Substring(s)
        func plain(_ t: Substring) { for c in t { if "\\*_`<>$#|~".contains(c) { out.append("\\") }; out.append(c) } }
        while let start = rest.firstIndex(where: { $0 == "\\" }) {
            let next = rest.index(after: start)
            guard next < rest.endIndex, rest[next] == "(" || rest[next] == "[",
                  let end = rest[next...].range(of: rest[next] == "(" ? "\\)" : "\\]") else {
                plain(rest[..<next]); rest = rest[next...]; continue
            }
            plain(rest[..<start])
            let latex = rest[rest.index(after: next)..<end.lowerBound].trimmingCharacters(in: .whitespaces)
            out += rest[next] == "(" || inline ? "\\(\(latex)\\)" : "\n\n\\[\(latex)\\]\n\n"
            rest = rest[end.upperBound...]
        }
        plain(rest)
        return out
    }
}
