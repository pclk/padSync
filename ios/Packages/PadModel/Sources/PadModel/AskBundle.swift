import Foundation

// What a prompt sends to the AI (plan 8.1, D11), ported from src/lib/context.ts `buildBundle` and
// what it uses: blocks.ts (study blocks as Markdown, masked answers), section-span.ts (the screen
// view), reading.ts (the reading companion), hints.ts (a hint's bundle), study-file.ts (`study.md`)
// and html-page.ts `htmlText`. Same JSON in and out as the renderer's `padsyncBundle` and
// `padsyncStudy` (ios/renderer/main.tsx), so the app sends exactly what the web would.
// Goldens: tests/golden/bundle.golden.ts.

public enum AskBundles {
    public static let maxBytes = 3_200_000
    public static let maxFiles = 64
    static let pageWidth = 1376.0

    // MARK: Small helpers

    static func trim(_ s: String?) -> String { (s ?? "").jsTrim }
    static func num(_ v: JSONValue?) -> Double? { v?.jsNumber }
    static func utf16(_ s: String?) -> Int { (s ?? "").utf16.count }
    static func round(_ d: Double) -> Int { Int(jsRound(d)) }
    static func firstMatch(_ s: String, _ pattern: String) -> [String?]? { JSRegex.matches(s, pattern).first }

    /// A value in a template literal: `${v}`.
    static func interp(_ v: JSONValue?) -> String {
        switch v {
        case nil: "undefined"
        case .null?: "null"
        case .bool(let b)?: b ? "true" : "false"
        case .int(let i)?: String(i)
        case .double(let d)?: JSJSON.number(d)
        case .string(let s)?: s
        case .array(let a)?: a.map { $0 == .null ? "" : interp($0) }.joined(separator: ",")
        case .object?: "[object Object]"
        }
    }

    /// `slug`: NFKD, lower case, runs of anything else as `-`, at most 40.
    public static func slug(_ s: String?, fallback: String = "section") -> String {
        var out = (s ?? "").decomposedStringWithCompatibilityMapping.lowercased()
        out = JSRegex.replace(out, "[^a-z0-9]+") { _ in "-" }
        out = JSRegex.replace(out, "^-+|-+$") { _ in "" }
        out = String(out.prefix(40))
        out = JSRegex.replace(out, "-+$") { _ in "" }
        return out.isEmpty ? fallback : out
    }

    /// `contentHash`: cyrb53 over UTF-16 code units, in base 36.
    public static func contentHash(_ s: String) -> String {
        var h1: UInt32 = 0xdeadbeef, h2: UInt32 = 0x41c6ce57
        for ch in s.utf16 {
            h1 = (h1 ^ UInt32(ch)) &* 2654435761
            h2 = (h2 ^ UInt32(ch)) &* 1597334677
        }
        h1 = ((h1 ^ (h1 >> 16)) &* 2246822507) ^ ((h2 ^ (h2 >> 13)) &* 3266489909)
        h2 = ((h2 ^ (h2 >> 16)) &* 2246822507) ^ ((h1 ^ (h1 >> 13)) &* 3266489909)
        let v = UInt64(2097151 & h2) * 4294967296 + UInt64(h1)
        return String(v, radix: 36)
    }

    public static func imageRef(_ sectionId: String, _ src: String) -> String? {
        guard JSRegex.test(sectionId, "^[A-Za-z0-9_-]{1,60}$") else { return nil }
        if let m = firstMatch(src, "^data:image\\/(png|jpeg|gif|webp);base64,") {
            let ext = m[1]! == "jpeg" ? "jpg" : m[1]!
            return "assets/\(sectionId)-\(contentHash(src)).\(ext)"
        }
        if src.hasPrefix("https:") { return "assets/\(sectionId)-\(contentHash(src)).url" }
        return nil
    }

    public static func assetPath(_ sectionId: String, _ src: String) -> String? {
        guard let p = imageRef(sectionId, src), !p.hasSuffix(".url") else { return nil }
        return p
    }

    static func partPath(_ render: String, _ k: Int) -> String { JSRegex.replace(render, "\\.png$", global: false) { _ in "-part\(k + 1).png" } }
    static func renderPath(_ index: Int, _ title: String?) -> String { "renders/\(String(format: "%02d", index + 1))-\(slug(title)).png" }
    static func imageTokens(_ r: JSONValue) -> Int { min(1600, Int(((num(r["width"]) ?? 0) * (num(r["height"]) ?? 0) / 750).rounded(.up))) }

    public static func kb(_ bytes: Int) -> String {
        bytes < 1_000_000 ? "\(max(1, round(Double(bytes) / 1000))) KB" : "\(String(format: "%.1f", Double(bytes) / 1_000_000)) MB"
    }

    // MARK: Study blocks (blocks.ts)

    static let clozePattern = "\\{\\{([^{}]+)\\}\\}"

    static func label(_ s: String) -> String {
        let spaced = s.replacingOccurrences(of: "-", with: " ")
        return JSRegex.replace(spaced, "^\\w", global: false) { $0[0]!.uppercased() }
    }

    public static func clozeParts(_ text: String) -> [(text: String, blank: Bool)] {
        let ns = text as NSString
        var out: [(String, Bool)] = []
        var last = 0
        for m in JSRegex.re(clozePattern).matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            if m.range.location > last { out.append((ns.substring(with: NSRange(location: last, length: m.range.location - last)), false)) }
            out.append((ns.substring(with: m.range(at: 1)).jsTrim, true))
            last = m.range.location + m.range.length
        }
        if last < ns.length { out.append((ns.substring(from: last), false)) }
        return out
    }

    /// `studyBlockMarkdown`.
    public static func studyBlockMarkdown(_ b: JSONValue, answers: Bool) -> String? {
        let s = { (k: String) in b[k]?.string }
        let truthy = { (k: String) in !(b[k]?.string ?? "").isEmpty }
        switch s("type") {
        case "callout":
            let style = s("style") ?? "undefined"
            let head = truthy("title") ? "\(label(style)): \(s("title")!)" : label(style)
            return "> **\(head)**\n>\n" + (s("text") ?? "").components(separatedBy: "\n").map { "> \($0)" }.joined(separator: "\n")
        case "steps":
            var lines: [String?] = [truthy("title") ? "**\(s("title")!)**" : nil, truthy("problem") ? "Problem: \(s("problem")!)" : nil]
            let blankWhy = b["blankWhy"]?.bool == true
            for (i, step) in (b["steps"]?.array ?? []).enumerated() {
                let why = step["why"]?.string ?? ""
                let w = !why.isEmpty ? (blankWhy ? (answers ? " _(why, hidden from student: \(why))_" : " _(why: ____)_") : " _(\(why))_") : blankWhy ? " _(why: ____)_" : ""
                lines.append("\(i + 1). \(step["text"]?.string ?? "undefined")\(w)")
            }
            if truthy("result") { lines.append("Result: \(s("result")!)") }
            return lines.compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: "\n")
        case "glossary":
            let hide = b["hideDefinitions"]?.bool == true && !answers
            return ([truthy("title") ? "**\(s("title")!)**" : "**Glossary**"] + (b["terms"]?.array ?? []).map { t in
                let ex = (t["example"]?.string ?? "").isEmpty ? "" : " (e.g. \(t["example"]!.string!))"
                return "- **\(t["term"]?.string ?? "undefined")**: \(hide ? "____" : t["definition"]?.string ?? "undefined")\(ex)"
            }).joined(separator: "\n")
        case "conceptMap":
            let nodes = b["nodes"]?.array ?? []
            let name = Dictionary(nodes.map { ($0["id"]?.string ?? "", $0["label"]?.string ?? "undefined") }, uniquingKeysWith: { _, b in b })
            return ([truthy("title") ? "**\(s("title")!)** (concept map)" : "**Concept map**"]
                + nodes.map { n in "- \(n["label"]?.string ?? "undefined")\((n["note"]?.string ?? "").isEmpty ? "" : ": \(n["note"]!.string!)")" }
                + (b["links"]?.array ?? []).map { l in
                    let from = l["from"]?.string ?? "undefined", to = l["to"]?.string ?? "undefined"
                    let lab = (l["label"]?.string ?? "").isEmpty ? "" : "\(l["label"]!.string!) → "
                    return "- \(name[from] ?? from) → \(lab)\(name[to] ?? to)"
                }).joined(separator: "\n")
        case "cloze":
            return clozeParts(s("text") ?? "").map { $0.blank ? (answers ? "[blank, hidden from student: \($0.text)]" : "____") : $0.text }.joined()
                + (truthy("hint") ? "\n_Hint: \(s("hint")!)_" : "")
        case "recall":
            return ([truthy("title") ? "**\(s("title")!)**" : "**Recall**"] + (b["items"]?.array ?? []).enumerated().map { i, it in
                let a = it["a"]?.string ?? ""
                return "\(i + 1). \(it["q"]?.string ?? "undefined")\(answers && !a.isEmpty ? "\n   _Answer (hidden from student): \(a)_" : "")"
            }).joined(separator: "\n")
        case "rewrite":
            return "**\(s("prompt") ?? "Rewrite in your own words")**\n\n> " + (s("text") ?? "").components(separatedBy: "\n").joined(separator: "\n> ")
        case "prompt":
            return "**✎ \(s("text") ?? "undefined")**"
        case "checkpoint":
            return ([truthy("title") ? "**\(s("title")!)**" : "**Checkpoint**"] + (b["items"]?.array ?? []).map { "- [ ] \($0.string ?? JSJSON.stringify($0))" }).joined(separator: "\n")
        default:
            return nil
        }
    }

    static let mask = "…"

    /// `maskAnswers`.
    static func maskAnswers(_ b: JSONValue) -> JSONValue {
        guard case .object(var o) = b else { return b }
        switch o["type"]?.string {
        case "cloze":
            o["text"] = .string(JSRegex.replace(o["text"]?.string ?? "", clozePattern) { _ in "{{\(mask)}}" })
        case "recall":
            o["items"] = .array((o["items"]?.array ?? []).map { it in
                var x: [String: JSONValue] = ["q": it["q"] ?? .null]
                if let space = it["space"] { x["space"] = space }
                return .object(x)
            })
        case "steps":
            guard o["blankWhy"]?.bool == true else { return b }
            o["steps"] = .array((o["steps"]?.array ?? []).map { .object(["text": $0["text"] ?? .null]) })
        case "glossary":
            guard o["hideDefinitions"]?.bool == true else { return b }
            o["terms"] = .array((o["terms"]?.array ?? []).map { t in var t = t; t["definition"] = .string(mask); return t })
        default:
            return b
        }
        return .object(o)
    }

    // MARK: HTML pages (html-page.ts htmlText)

    /// The text of a padSync HTML page, as `htmlText` reads it from the sanitised DOM: forbidden
    /// elements' contents dropped, maths kept as `$…$`/`$$…$$`, line breaks at the ends of list
    /// items, rows and blocks, white space collapsed.
    public static func htmlText(_ body: String) -> String {
        let dropContent: Set<String> = ["script", "style", "iframe", "noscript", "template", "noembed", "noframes", "title", "xmp", "plaintext"]
        let void: Set<String> = ["br", "img", "hr", "input", "meta", "link", "wbr", "area", "col", "source", "track", "base", "embed", "param"]
        let line: Set<String> = ["br", "li", "tr"]
        let para: Set<String> = ["p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "figure", "blockquote", "section", "ul", "ol", "table"]
        // Opening one of these closes an open <p>, as an HTML parser does.
        let closesP: Set<String> = para.union(["li", "pre", "hr", "dl", "dd", "dt", "header", "footer", "nav", "aside", "article", "main", "details", "summary", "figcaption", "address", "menu"])
        struct Open { var name: String; var math: String?; var start: Int }
        var out = ""
        var stack: [Open] = []
        var skip = 0
        var skipName = ""
        func close(_ i: Int) {
            while stack.count > i {
                let e = stack.removeLast()
                if let math = e.math {
                    let inner = String(out.unicodeScalars.dropFirst(e.start))
                    out = String(out.unicodeScalars.prefix(e.start))
                    out += math == "display" ? "$$\(inner)$$" : "$\(inner)$"
                }
                if line.contains(e.name) { out += "\n" }
                if para.contains(e.name) { out += "\n\n" }
            }
        }
        for t in Epub.tokens(body) {
            switch t {
            case .open(let name, let attrs, let selfClosing, _, _):
                if skip > 0 { if name == skipName { skip += 1 }; continue }
                if dropContent.contains(name) { if !selfClosing { skip = 1; skipName = name }; continue }
                if closesP.contains(name), let i = stack.lastIndex(where: { $0.name == "p" }) { close(i) }
                if name == "li", let i = stack.lastIndex(where: { $0.name == "li" }), !stack[i...].contains(where: { $0.name == "ul" || $0.name == "ol" }) { close(i) }
                if name == "br" { out += "\n"; continue }
                if void.contains(name) || selfClosing {
                    if let math = Epub.attr(attrs, "data-math") { out += math == "display" ? "$$$$" : "$$" }
                    if para.contains(name) { out += "\n\n" } else if line.contains(name) { out += "\n" }
                    continue
                }
                let math = attrs.first { $0.0 == "data-math" }?.1
                stack.append(Open(name: name, math: stack.contains { $0.math != nil } ? nil : math, start: out.unicodeScalars.count))
            case .close(let name, _, _):
                if skip > 0 { if name == skipName { skip -= 1 }; continue }
                if let i = stack.lastIndex(where: { $0.name == name }) { close(i) } else if name == "br" { out += "\n" }
            case .text(let s):
                if skip == 0 { out += s }
            }
        }
        close(0)
        return JSRegex.replace(JSRegex.replace(out, "[ \\t]+") { _ in " " }, "\\n\\s*\\n\\s*") { _ in "\n\n" }.jsTrim
    }

    // MARK: The screen and the reading companion

    /// `readView`: a presence row's view, checked.
    public static func readView(_ v: JSONValue?) -> JSONValue? {
        guard let v, case .object = v, let slices = v["slices"]?.array, let x0 = num(v["x0"]), let x1 = num(v["x1"]), x0.isFinite, x1.isFinite else { return nil }
        let kept: [JSONValue] = slices.compactMap { s in
            guard let id = s["sectionId"]?.string, let y0 = num(s["y0"]), let y1 = num(s["y1"]), y1 > y0 else { return nil }
            var o: [String: JSONValue] = ["sectionId": .string(id), "y0": s["y0"]!, "y1": s["y1"]!]
            if let h = num(s["h"]), h > 0 { o["h"] = s["h"]! }
            return .object(o)
        }
        return kept.isEmpty ? nil : .object(["slices": .array(kept), "x0": .number(max(0, x0)), "x1": .number(min(pageWidth, x1))])
    }

    /// `viewNote`.
    static func viewNote(_ view: JSONValue, numberOf: (String) -> Int) -> String {
        func pct(_ n: Double) -> String { "\(round(max(0, min(100, n))))%" }
        let parts = (view["slices"]?.array ?? []).map { s -> String in
            let y0 = num(s["y0"]) ?? 0, y1 = num(s["y1"]) ?? 0
            let where_ = num(s["h"]).map { h in "\(pct(y0 / h * 100)) to \(pct(y1 / h * 100)) of the way down" } ?? "y \(JSJSON.number(y0))–\(JSJSON.number(y1))"
            return "section \(numberOf(s["sectionId"]?.string ?? "")) (\(where_))"
        }
        let x0 = num(view["x0"]) ?? 0, x1 = num(view["x1"]) ?? 0
        let width = x1 - x0 < pageWidth - 2 ? ", \(pct((x1 - x0) / pageWidth * 100)) of the page width (zoomed in)" : ""
        return "_On my screen right now: \(parts.joined(separator: ", "))\(width). The renders show only that part; the text below covers each whole section._"
    }

    /// `placeOf`.
    static func placeOf(_ d: JSONValue?, _ index: Int) -> String {
        guard let d else { return "section \(index + 1)" }
        if let ch = d["chapter"]?.string, !ch.isEmpty {
            let part = num(d["part"]) ?? 0
            return part != 0 ? "\(ch) (part \(Int(part) + 1))" : ch
        }
        if case .object = d["pdf"] ?? .null { return "PDF page \(interp(d["pdf"]?["page"]))" }
        let t = trim(d["title"]?.string)
        return t.isEmpty ? "section \(index + 1)" : t
    }

    /// `readingGuide`.
    static func readingGuide(_ r: JSONValue) -> String {
        let title = trim(r["title"]?.string)
        let author = r["author"]?.string ?? ""
        let book = "*\(title.isEmpty ? "this book" : title)*\(author.isEmpty ? "" : " by \(author)")"
        return [
            "# Reading companion",
            "",
            "I'm reading \(book) in padSync, a passage at a time, writing notes by hand in the margin beside the text. My handwriting is only in the section renders and the selection image.",
            "I read to think more sharply and to talk about what I read: precise, vivid, natural modern English. Help me notice how the writing works, and how to say things well myself.",
            "",
            "## Where I am",
            "",
            "Section \(Int(num(r["reached"]) ?? 0) + 1) of \(Int(num(r["total"]) ?? 0)): \(r["place"]?.string ?? ""). The text shared with you stops there.",
            "",
            "## Spoilers",
            "",
            "I have not read past this point. Do not reveal, hint at or foreshadow anything that happens later in the book (plot turns, deaths, twists, who someone turns out to be, how it ends), even though you may know the book well. If I ask about something that comes later, say it's coming and leave it there. Background on the author, the period and the language is fine.",
            "",
            "## How to help",
            "",
            "- Talk like a well-read friend, not a lecturer: direct, warm, concise. Short answers unless I ask for depth.",
            "- Quote the text exactly when you point to it.",
            "- When something is well written, say what makes it work (word choice, rhythm, contrast, setup and payoff), not just that it is good.",
            "- When I ask how to say something today, give natural spoken English a sharp, articulate person would use, not textbook paraphrase.",
            "- Read my margin notes and take them seriously: answer the question I wrote, push back where I've misread.",
            "- When it fits, end with one question that keeps the conversation going.",
            "",
        ].joined(separator: "\n")
    }

    // MARK: Options

    public struct Options {
        public var scope = "all"
        public var sectionIds: [String] = []
        public var recentOnly = false
        public var renders = true
        public var notes = true
        public var solutions = true
        public var images = true
        public var allowEdits = true
        public var allowCode = false
        public var view: JSONValue?
        public var reading: JSONValue?
        public init() {}
    }

    // MARK: buildBundle

    public struct File {
        public var path: String
        public var mime: String
        public var text: String?
        public var base64: String?
        public var bytes: Int { JSJSON.fileBytes(text: text, base64: base64) }
        public var json: JSONValue {
            var o: [String: JSONValue] = ["path": .string(path), "mime": .string(mime)]
            if let text { o["text"] = .string(text) }
            if let base64 { o["base64"] = .string(base64) }
            return .object(o)
        }
    }

    static func hasSelection(_ s: JSONValue?) -> Bool {
        guard let s, case .object = s else { return false }
        return !trim(s["text"]?.string).isEmpty || (s["crop"] != nil && s["crop"] != .null)
    }

    static func pickSections(_ sections: [JSONValue], _ o: Options, selection: JSONValue?, now: Int64) -> [JSONValue] {
        var picked: [JSONValue]
        switch o.scope {
        case "selection":
            let id = selection?["sectionId"]?.string
            picked = hasSelection(selection) ? sections.filter { $0["id"]?.string == id } : []
        case "sections":
            let ids = Set(o.sectionIds)
            picked = sections.filter { ids.contains($0["id"]?.string ?? "") }
        default:
            picked = sections
        }
        if o.recentOnly && o.scope != "selection" { picked = picked.filter { Double(now) - (num($0["lastActivity"]) ?? 0) <= 86_400_000 } }
        if let r = o.reading, let reached = num(r["reached"]) {
            let ahead = Set(sections.dropFirst(Int(reached) + 1).map { $0["id"]?.string ?? "" })
            picked = picked.filter { !ahead.contains($0["id"]?.string ?? "") }
        }
        return picked
    }

    static func wantsRender(_ s: JSONValue, _ o: Options) -> Bool { !(o.reading != nil && o.scope == "all" && s["inked"] == .bool(false)) }

    static func present(_ v: JSONValue?) -> Bool { v != nil && v != .null }

    public static func build(title: String, sections: [JSONValue], selection: JSONValue?, now: Int64 = 0, maxBytes: Int = AskBundles.maxBytes, _ o: Options) -> JSONValue {
        let indexOf = Dictionary(sections.enumerated().map { ($1["id"]?.string ?? "", $0) }, uniquingKeysWith: { a, _ in a })
        let picked = pickSections(sections, o, selection: selection, now: now)
        func empty(_ error: String) -> JSONValue {
            .object(["files": .array([]), "sectionIds": .array([]), "skipped": .array([]), "bytes": .int(0), "tokens": .int(0), "error": .string(error)])
        }
        if o.scope == "selection" && !hasSelection(selection) { return empty("Nothing is selected. Highlight text or lasso ink in a section first.") }
        if picked.isEmpty {
            return empty(o.reading != nil ? "Everything chosen is past where you've read to." : o.recentOnly ? "No chosen section changed in the last 24 hours." : "No sections are chosen.")
        }
        let sel = o.scope == "selection" ? selection : nil
        var binaries: [(file: File, tokens: Int, label: String)] = []
        if let crop = sel?["crop"], present(crop) {
            binaries.append((File(path: "selection.png", mime: "image/png", base64: crop["base64"]?.string ?? ""), imageTokens(crop), "the selection image"))
        }
        if sel == nil {
            if o.images {
                for s in picked {
                    let id = s["id"]?.string ?? ""
                    for b in s["data"]?["blocks"]?.array ?? [] where b["type"]?.string == "image" {
                        let src = b["src"]?.string ?? ""
                        guard let p = assetPath(id, src), !binaries.contains(where: { $0.file.path == p }) else { continue }
                        let ext = firstMatch(src, "^data:image\\/(\\w+)")?[1] ?? ""
                        let mime = ["png": "image/png", "jpeg": "image/jpeg", "gif": "image/gif", "webp": "image/webp"][ext] ?? ""
                        let comma = src.firstIndex(of: ",").map { src.index(after: $0) } ?? src.endIndex
                        binaries.append((File(path: p, mime: mime, base64: String(src[comma...])), 800, "image in section \(indexOf[id]! + 1)"))
                    }
                }
            }
            if o.renders {
                for s in picked {
                    let id = s["id"]?.string ?? "", i = indexOf[id]!
                    let render = renderPath(i, s["data"]?["title"]?.string)
                    if let parts = s["renderParts"]?.array, !parts.isEmpty, wantsRender(s, o) {
                        for (k, r) in parts.enumerated() {
                            binaries.append((File(path: partPath(render, k), mime: "image/png", base64: r["base64"]?.string ?? ""), imageTokens(r), "render of section \(i + 1), part \(k + 1)"))
                        }
                    } else if let r = s["render"], present(r), wantsRender(s, o) {
                        binaries.append((File(path: render, mime: "image/png", base64: r["base64"]?.string ?? ""), imageTokens(r), "render of section \(i + 1)"))
                    }
                }
            }
        }
        func textFiles(_ kept: Set<String>) -> [File] {
            sel != nil ? selectionText(title: title, sections: sections, sel: sel!, o, kept, indexOf) : notebookText(title: title, sections: sections, picked: picked, o, kept, indexOf)
        }
        let all = Set(binaries.map(\.file.path))
        let textCost = textFiles(all).reduce(0) { $0 + $1.bytes } + 4096
        if textCost > maxBytes { return empty("The text alone is \(kb(textCost)), over the \(kb(maxBytes)) limit. Choose fewer sections.") }
        var used = textCost
        var kept = Set<String>()
        var skipped: [String] = []
        for b in binaries {
            let cost = b.file.bytes
            if used + cost <= maxBytes && kept.count + 4 < maxFiles {
                used += cost
                kept.insert(b.file.path)
            } else {
                skipped.append("\(b.label) (size limit)")
            }
        }
        if let sel, trim(sel["text"]?.string).isEmpty, !kept.contains("selection.png") {
            return empty("The selected area is too large to send (over \(kb(maxBytes))). Lasso a smaller area.")
        }
        for s in picked where o.renders && sel == nil && !present(s["render"]) && (s["renderParts"]?.array ?? []).isEmpty && wantsRender(s, o) {
            skipped.append("render of section \(indexOf[s["id"]?.string ?? ""]! + 1) (\(s["renderNote"]?.string ?? "not on screen"))")
        }
        let files = textFiles(kept) + binaries.filter { kept.contains($0.file.path) }.map(\.file)
        let textChars = files.reduce(0) { $0 + utf16($1.text) }
        let tokens = Int((Double(textChars) / 4).rounded(.up)) + binaries.filter { kept.contains($0.file.path) }.reduce(0) { $0 + $1.tokens }
        return .object([
            "files": .array(files.map(\.json)), "sectionIds": .array(picked.map { $0["id"] ?? .null }), "skipped": .array(skipped.map { .string($0) }),
            "bytes": .int(Int64(files.reduce(0) { $0 + $1.bytes })), "tokens": .int(Int64(tokens)),
        ])
    }

    static func sectionHeading(_ index: Int, _ d: JSONValue) -> String {
        let marks = present(d["marks"]) ? " [\(interp(d["marks"])) marks]" : ""
        let name: String
        if let ch = d["chapter"]?.string, !ch.isEmpty {
            let part = num(d["part"]) ?? 0
            name = part != 0 ? "\(ch) (part \(Int(part) + 1))" : ch
        } else {
            let t = trim(d["title"]?.string)
            name = t.isEmpty ? "Untitled" : t
        }
        return "## \(index + 1). \(name)\(marks)"
    }

    static func blockMarkdown(_ b: JSONValue, assetRef: String?, images: Bool, answers: Bool) -> String? {
        switch b["type"]?.string {
        case "markdown": return b["text"]?.string ?? "undefined"
        case "code": return "```" + (b["language"]?.string ?? "") + "\n" + (b["code"]?.string ?? "undefined") + "\n```"
        case "divider": return "---"
        case "image":
            let caption = b["caption"]?.string ?? ""
            let cap = caption.isEmpty ? "" : "\n\n_\(caption)_"
            let alt = b["alt"]?.string ?? ""
            let src = b["src"]?.string ?? ""
            if !images { return "[image: \(alt.isEmpty ? "figure" : alt)]\(cap)" }
            if !src.hasPrefix("data:") { return "![\(alt)](\(src))\(cap)" }
            if let assetRef { return "![\(alt)](\(assetRef))\(cap)" }
            return "[image: \(alt.isEmpty ? "figure" : alt) (not included: size limit)]\(cap)"
        default:
            return studyBlockMarkdown(b, answers: answers)
        }
    }

    static func notebookText(title: String, sections: [JSONValue], picked: [JSONValue], _ o: Options, _ kept: Set<String>, _ indexOf: [String: Int]) -> [File] {
        var md = ["# \(trim(title).isEmpty ? "Untitled notebook" : trim(title))"]
        md.append("_Exported from padSync: \(picked.count) of \(sections.count) section\(sections.count == 1 ? "" : "s")._")
        if let view = o.view { md.append(viewNote(view) { (indexOf[$0] ?? 0) + 1 }) }
        var jsonSections: [JSONValue] = []
        for s in picked {
            let id = s["id"]?.string ?? ""
            let i = indexOf[id]!
            let d = s["data"] ?? .object([:])
            md.append(sectionHeading(i, d))
            if let pdf = d["pdf"], case .object = pdf {
                md.append("PDF: \(interp(pdf["name"])) · page \(interp(pdf["page"]))")
                md.append(interp(pdf["text"]))
            }
            if let html = d["html"], case .object = html {
                let concept = html["concept"]?.string ?? ""
                md.append("_The page on the left\(concept.isEmpty ? "" : " (concept \(concept))"); my writing is on the pad to its right._")
                // The pipeline's semantic tree's text when it made the page (plan 4.7; html-page.ts sideText).
                md.append(html["semantic"]?["text"]?.string ?? htmlText(html["body"]?.string ?? ""))
            }
            var meta = ["id: \(id)"]
            if let tags = d["tags"]?.array, !tags.isEmpty { meta.append("tags: \(tags.map { $0 == .null ? "" : interp($0) }.joined(separator: ", "))") }
            if let t = num(d["timeLimitMinutes"]), t != 0 { meta.append("time limit: \(JSJSON.number(t)) min") }
            md.append("<!-- \(meta.joined(separator: " · ")) -->")
            let render = renderPath(i, d["title"]?.string)
            if kept.contains(render) { md.append("![Render of section \(i + 1): the printed content plus my handwriting](\(render))") }
            let parts = s["renderParts"]?.array ?? []
            for k in parts.indices {
                let part = partPath(render, k)
                if kept.contains(part) { md.append("![Render of section \(i + 1), part \(k + 1) of \(parts.count) (top to bottom): the printed content plus my handwriting](\(part))") }
            }
            let blocks = d["blocks"]?.array ?? []
            for b in blocks {
                let p = b["type"]?.string == "image" ? assetPath(id, b["src"]?.string ?? "") : nil
                if let text = blockMarkdown(b, assetRef: p.flatMap { kept.contains($0) ? $0 : nil }, images: o.images, answers: o.solutions), !text.jsTrim.isEmpty { md.append(text) }
            }
            let notes = (s["notes"]?.array ?? []).compactMap(\.string)
            if o.notes && notes.contains(where: { !$0.jsTrim.isEmpty }) { md.append("### My typed notes"); md += notes.filter { !$0.jsTrim.isEmpty } }
            if o.solutions, let sol = d["solution"]?.string, !sol.isEmpty { md += ["### Reference solution (hidden from student)", sol] }

            let outBlocks: [JSONValue] = blocks.map { b in
                guard b["type"]?.string == "image" else { return o.solutions ? b : maskAnswers(b) }
                let src = b["src"]?.string ?? ""
                guard let ref = imageRef(id, src), src.hasPrefix("data:") || !o.images else { return b }
                var b = b
                b["src"] = .string(ref)
                return b
            }
            var sec: [String: JSONValue] = ["id": .string(id), "blocks": .array(outBlocks)]
            if present(d["title"]) { sec["title"] = d["title"] }
            if o.solutions, let sol = d["solution"]?.string, !sol.isEmpty { sec["solution"] = .string(sol) }
            if present(d["marks"]) { sec["marks"] = d["marks"] }
            if present(d["timeLimitMinutes"]) { sec["timeLimitMinutes"] = d["timeLimitMinutes"] }
            if let tags = d["tags"]?.array, !tags.isEmpty { sec["tags"] = .array(tags) }
            if let t = d["template"] { sec["template"] = t }
            if let k = d["kind"]?.string, !k.isEmpty { sec["kind"] = .string(k) }
            if let ob = d["objectives"]?.array, !ob.isEmpty { sec["objectives"] = .array(ob) }
            if present(d["margin"]), d["margin"] != .bool(false) { sec["margin"] = d["margin"] }
            jsonSections.append(.object(sec))
        }
        let json: JSONValue = .object(["schemaVersion": .int(2), "title": .string(title), "sections": .array(jsonSections)])
        let order: ([String: JSONValue]) -> [String] = { o in
            if o["schemaVersion"] != nil { return ["schemaVersion", "title", "sections"] }
            if o["blocks"] != nil, o["id"] != nil { return ["id", "title", "blocks", "solution", "marks", "timeLimitMinutes", "tags", "template", "kind", "objectives", "margin"] }
            return []
        }
        return [File(path: "README.md", mime: "text/markdown", text: readme(o, selection: false))] + readingFile(o) + [
            File(path: "notebook.md", mime: "text/markdown", text: md.joined(separator: "\n\n") + "\n"),
            File(path: "notebook.json", mime: "application/json", text: JSJSON.stringify(json, indent: 2, order: order) + "\n"),
        ]
    }

    static func selectionText(title: String, sections: [JSONValue], sel: JSONValue, _ o: Options, _ kept: Set<String>, _ indexOf: [String: Int]) -> [File] {
        let i = indexOf[sel["sectionId"]?.string ?? ""] ?? 0
        let sec = i < sections.count ? sections[i] : nil
        let t = trim(sec?["data"]?["title"]?.string)
        var md = ["# Selection from section \(i + 1): \(t.isEmpty ? "Untitled" : t)", "_Notebook: \(trim(title).isEmpty ? "Untitled notebook" : trim(title)). Only this selection was shared._"]
        if let pdf = sec?["data"]?["pdf"], case .object = pdf { md.append("PDF: \(interp(pdf["name"])) · page \(interp(pdf["page"]))") }
        if kept.contains("selection.png") { md.append("![The selected area, with my handwriting](selection.png)") }
        let text = trim(sel["text"]?.string)
        if !text.isEmpty { md += ["## Selected text", text] }
        return [File(path: "README.md", mime: "text/markdown", text: readme(o, selection: true))] + readingFile(o) + [
            File(path: "selection.md", mime: "text/markdown", text: md.joined(separator: "\n\n") + "\n"),
        ]
    }

    static func readingFile(_ o: Options) -> [File] {
        o.reading.map { [File(path: "reading.md", mime: "text/markdown", text: readingGuide($0))] } ?? []
    }

    static func readme(_ o: Options, selection: Bool) -> String {
        var lines = ["# padSync export", "", "Files in this folder:"]
        if o.reading != nil { lines.append("- `reading.md`: the book I'm reading, where I am in it, and how to help. Read it first.") }
        if selection {
            lines.append("- `selection.md`: only the part of the notebook I selected (and `selection.png`, the selected area, if present).")
        } else {
            lines.append([
                "- `notebook.md`: the chosen sections in order: printed content (Markdown + LaTeX), my typed notes" + (o.solutions ? ", and reference solutions I have NOT seen" : "") + ".",
                "- `notebook.json`: the same sections in padSync's import format. Each section keeps its `id`.",
                o.renders ? "- `renders/`: one image per section showing the printed content plus my handwriting. Handwriting exists only in these images." : nil,
                o.images ? "- `assets/`: images embedded in the sections." : nil,
            ].compactMap { $0 }.joined(separator: "\n"))
        }
        if o.allowEdits {
            lines += [
                "",
                "Returning changes:",
                "- Do not edit these files in place. Write changed copies into `out/` under the same relative path.",
                selection ? "- For a rewritten selection, write `out/selection.md`."
                    : "- To change notebook content, write `out/notebook.json` in the same format. Keep each section's `id`; leave `id` out for new sections; omit a field to leave it unchanged. Handwriting cannot be changed.",
                "- Anything else you produce (worked solutions, summaries, scripts) can also go in `out/`.",
            ]
        }
        return lines.joined(separator: "\n") + "\n"
    }

    // MARK: Hints (hints.ts)

    public static let hintInstructions = [
        "How to answer the student's request for a hint:",
        "- Read the WHOLE section first: its printed text, everything written near the top (assumptions, definitions, what was given) and the working further down. The render may come in parts (`-part1`, `-part2`, …), top to bottom.",
        "- `focus.png`, when present, is an area the student lassoed: start from it, but use the whole section.",
        "- Give 2–4 hints, gentlest first: a guiding question, then a structural nudge, then the specific next step. Never state the final answer or quote the reference solution, even in the last hint.",
        "- Reply with a fenced block ```\(ChatTurns.hintsFence) containing JSON: { \"groundedIn\": \"<what in the section the hints use, naming where it is>\", \"steps\": [ { \"level\": 1, \"kind\": \"question\" | \"nudge\" | \"next_step\", \"prompt\": \"…\" } ] }. Nothing else outside the block. Maths in LaTeX inside \\( … \\).",
    ].joined(separator: "\n")

    static func hintBundle(_ bundle: JSONValue, focus: JSONValue?) -> JSONValue {
        var extra = [File(path: "hint.md", mime: "text/markdown", text: "# A hint, not a solution\n\(hintInstructions)\n")]
        if let focus, present(focus) {
            extra.append(File(path: "focus.md", mime: "text/markdown", text: "The student lassoed the area in `focus.png` when asking for this hint. Consider the ENTIRE section above and below it too.\n"))
            extra.append(File(path: "focus.png", mime: "image/png", base64: focus["base64"]?.string ?? ""))
        }
        let bytes = extra.reduce(0) { $0 + ($1.text.map { utf16($0) } ?? Int((Double(($1.base64 ?? "").utf8.count) * 3 / 4).rounded(.up))) }
        var b = bundle
        b["files"] = .array((bundle["files"]?.array ?? []) + extra.map(\.json))
        b["bytes"] = .int(Int64(num(bundle["bytes"]) ?? 0) + Int64(bytes))
        return b
    }

    // MARK: The renderer's entry points

    /// `padsyncBundle(input, scope, sectionId, span)` in ios/renderer/main.tsx.
    public static func padsyncBundle(_ input: JSONValue, scope: String, sectionId: String, span: JSONValue?, now: Int64 = 0) -> JSONValue {
        let sections = input["sections"]?.array ?? []
        let title = input["title"]?.string ?? ""
        var o = Options()
        if let reading = input["reading"], reading["companion"]?.bool == true {
            let current = sections.firstIndex { $0["id"]?.string == sectionId } ?? -1
            let reached = min(sections.count - 1, max(Int(num(reading["reached"]) ?? 0), current, 0))
            var r: [String: JSONValue] = ["title": .string(title), "reached": .int(Int64(reached)), "total": .int(Int64(sections.count)),
                                          "place": .string(placeOf(reached >= 0 && reached < sections.count ? sections[reached]["data"] : nil, reached))]
            if let a = reading["author"]?.string, !a.isEmpty { r["author"] = .string(a) }
            o.reading = .object(r)
        }
        o.scope = scope == "selection" ? "selection" : scope == "notebook" ? "all" : "sections"
        let spanIds = (span?["sectionIds"]?.array ?? []).compactMap(\.string)
        o.sectionIds = scope == "section" ? (spanIds.isEmpty ? [sectionId] : spanIds) : []
        o.view = scope == "section" ? readView(span?["view"]) : nil
        let selection = input["selection"]
        if span?["hint"]?.bool == true {
            // hintContext: the one section, everything in it, uncropped.
            o.scope = "sections"
            o.sectionIds = [sectionId]
            o.recentOnly = false
            o.renders = true
            o.notes = true
            o.solutions = true
            o.view = nil
            let b = build(title: title, sections: sections, selection: selection, now: now, o)
            return b["error"] != nil ? b : hintBundle(b, focus: span?["focus"])
        }
        return build(title: title, sections: sections, selection: selection, now: now, o)
    }

    // MARK: study.md (study-file.ts)

    static let phases: [String: (name: String, guide: String)] = [
        "survey": ("Survey & Question", [
            "The student is surveying this week's Overview: figures, the gist and the questions they'll be asked.",
            "Be a guide. Ask what they think a figure shows, what they already know, and what they would want to know.",
            "Don't answer the material yet: when they ask a real question about it, say it's a good one and that the Reference will answer it. Their questions are recorded and shown on the section until answered.",
        ].joined(separator: " ")),
        "recite": ("Read & Recite", [
            "The student is reading the Reference for this concept and learning to explain it in their own words.",
            "Check the Concept Context first. If the concept is cold or low, a prerequisite is weak, or gaps are open, start with one or two quick spoken questions to find what they solidly know before asking for a full explanation.",
            "When a prerequisite is missing, or they ask you to walk them through it, explain one small step clearly in plain spoken words grounded in the Reference page, then ask a quick check question before going on.",
            "Once the foundations click (or if the concept is already solid), fade into Feynman recitation: ask them to explain it in their own words, press on the warrants (\"why does that step hold?\"), catch jargon they haven't unpacked, and point to the exact passage or lecture clip on the page for small recall slips.",
            "Listen to how they say it: if they land on a right answer while hedging or guessing vaguely, ask why it holds before moving on.",
            "Check off, out loud and briefly, what's still missing: the key ideas named, no open misconceptions, one problem attempted. When they say they're done, accept it; what's missing is recorded and they move on.",
        ].joined(separator: " ")),
        "problem": ("Problem Coaching", [
            "The student is working a problem on this concept (a problem set, a diagnostic exercise or a practice problem), writing on the iPad as they talk.",
            "Be a coach, not a solver: ask what they are trying to show and what their next move is, and check each step or two they write or say against the page.",
            "When a step is wrong, ask about it rather than correcting it; when they are stuck, give the smallest useful nudge (which idea or result applies), and walk through a step only if a prerequisite is missing or they ask.",
            "Never give away the rest of the solution unless they ask to see it. When they finish, ask them to say in one sentence why the key step works.",
        ].joined(separator: " ")),
        "review": ("Consolidation & Review", [
            "The student has finished the week's Reference and is consolidating.",
            "Be an examiner and a peer: what is the one idea of this week? How do the concepts connect to each other and to earlier weeks? Which of the Overview's preview questions can they now do, and how would they start it?",
            "Bring up their open gaps from the week, one at a time. Don't lecture; ask.",
        ].joined(separator: " ")),
    ]

    /// `padsyncStudy(input)`: `study.md` for a concept section, or null. `input.studies` (the course's
    /// study rows' data) and `input.recall` (card recall by concept) feed the Concept Context.
    public static func padsyncStudy(_ input: JSONValue, zone: TimeZone = .current) -> JSONValue {
        let section = input["section"]?["data"]
        guard let concept = ConceptContext.conceptOf(section) else { return .null }
        let generated = (section?["html"]?["concept"]?.string ?? "").isEmpty == false
        let phase = !generated ? "problem" : concept.hasPrefix("review-") ? "review" : (input["notebook"]?["data"]?["doc"]?.string ?? "").hasSuffix("/overview") ? "survey" : "recite"
        let concepts = input["course"]?["data"]?["course"]?["concepts"]?.array ?? []
        let label = concepts.first { $0["id"]?.string == concept }?["label"]?.string ?? section?["title"]?.string ?? concept
        let d = input["record"].flatMap { present($0) ? $0 : nil } ?? .object([:])
        var studies: [String: JSONValue] = [:]
        for r in input["studies"]?.array ?? [] { if let c = r["concept"]?.string, !c.isEmpty { studies[c] = r } }
        if let r = input["record"], present(r) { studies[concept] = r }
        let context = ConceptContext.block(ConceptContext.summary(concept, concepts: concepts, studies: studies,
                                                                  mastery: ConceptContext.masteryFrom(studies, input["recall"]?.object ?? [:])))
        func open(_ k: String) -> [JSONValue] { (d[k]?.array ?? []).filter { !present($0["closedAt"]) || $0["closedAt"] == .int(0) } }
        func list(_ title: String, _ items: [String]) -> String { items.isEmpty ? "" : "\n## \(title)\n" + items.map { "- \($0)" }.joined(separator: "\n") + "\n" }
        let summary = d["summary"]?.string ?? ""
        let interp = d["interpretation"]?.string ?? ""
        var satisfied = ""
        if let at = num(d["satisfied"]?["user"]), at != 0 {
            let f = DateFormatter()
            f.locale = Locale(identifier: "en_US_POSIX")
            f.timeZone = zone
            f.dateFormat = "EEE MMM dd yyyy"
            satisfied = "\nThey said they were satisfied with this concept on \(f.string(from: Date(timeIntervalSince1970: at / 1000))).\n"
        }
        let reopened = d["reopened"].flatMap { present($0) ? $0 : nil }
        let text = [
            "# Studying \(concept) \(label): \(phases[phase]!.name)",
            "",
            context,
            "",
            phases[phase]!.guide,
            "Speak about the student's own record below when it helps (\"last time you weren't sure why…\"), but don't read it out.",
            summary.isEmpty ? "" : "\n## What they understood last time\n\(summary)\n",
            list("Their open questions (from the Survey)", open("questions").map { $0["text"]?.string ?? "undefined" }),
            list("Open gaps", open("gaps").map { "\($0["misconception"]?.bool == true ? "Misconception: " : "")\($0["text"]?.string ?? "undefined")" }),
            list("Misconceptions they've corrected", (d["gaps"]?.array ?? []).filter { $0["misconception"]?.bool == true && present($0["closedAt"]) && $0["closedAt"] != .int(0) }.map { $0["text"]?.string ?? "undefined" }),
            interp.isEmpty ? "" : "\nThe explanation that clicked for them: \(interp).\n",
            satisfied,
            reopened.map { "\nNew material arrived for it since (\($0["what"]?.string ?? "undefined")): ask a short question about that rather than redoing everything.\n" } ?? "",
        ].joined(separator: "\n")
        return .object(["path": .string("study.md"), "mime": .string("text/markdown"), "text": .string(text)])
    }
}
