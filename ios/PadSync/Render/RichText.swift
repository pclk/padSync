import SwiftMath
import SwiftUI
import UIKit

// The flow renderer (plan §6.1): Markdown with maths for surfaces nobody writes on (card faces, the
// reply viewer, Today, Material text). It needs the web's meaning, not its geometry: the same
// dialect as src/lib/markdown.ts (GFM basics, $…$ and \(…\) inline maths, $$…$$ and \[…\] display
// maths, colour spans [text]{.red}, callouts :::tip Title … :::, the nine colour macros \red{…}),
// drawn with native text and SwiftMath. Parsed blocks and maths images are cached, so a card that
// comes back, or a reply that grows, doesn't parse or typeset again.

/// The answer palette (`--md-*` in globals.css), light and dark.
enum MarkdownColor: String, CaseIterable {
    case red, orange, yellow, green, teal, blue, purple, pink, gray

    var hex: (light: String, dark: String) {
        switch self {
        case .red: ("#d92d20", "#ff6b6b")
        case .orange: ("#e8590c", "#ff922b")
        case .yellow: ("#b08800", "#fcc419")
        case .green: ("#2f9e44", "#51cf66")
        case .teal: ("#0c8599", "#22b8cf")
        case .blue: ("#1c7ed6", "#4dabf7")
        case .purple: ("#7048e8", "#9775fa")
        case .pink: ("#d6336c", "#f06595")
        case .gray: ("#6b7280", "#adb5bd")
        }
    }

    var uiColor: UIColor { UIColor { $0.userInterfaceStyle == .dark ? UIColor(hex: self.hex.dark)! : UIColor(hex: self.hex.light)! } }
}

/// A Markdown block, as the flow renderer draws it.
indirect enum MarkdownBlock: Hashable {
    case paragraph(String)
    case heading(Int, String)
    case list(ordered: Bool, items: [String])
    case quote(String)
    case code(String)
    case math(String)
    case callout(kind: String, title: String, body: [MarkdownBlock])
    case table([[String]])
    case rule
}

enum MarkdownParser {
    nonisolated(unsafe) private static let cache = NSCache<NSString, Box>()
    private final class Box { let blocks: [MarkdownBlock]; init(_ b: [MarkdownBlock]) { blocks = b } }

    static let calloutTitles = ["note": "Note", "key": "Key idea", "definition": "Definition", "tip": "Tip", "example": "Example",
                                "warn": "Watch out", "mistake": "Common mistake"]

    static func blocks(_ src: String) -> [MarkdownBlock] {
        if let hit = cache.object(forKey: src as NSString) { return hit.blocks }
        let parsed = parse(src.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n"))
        cache.setObject(Box(parsed), forKey: src as NSString)
        return parsed
    }

    private static func parse(_ lines: [String]) -> [MarkdownBlock] {
        var out: [MarkdownBlock] = []
        var para: [String] = []
        func flush() {
            let text = para.joined(separator: "\n").trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty { out.append(.paragraph(text)) }
            para = []
        }
        var i = 0
        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix("```") {
                flush()
                var code: [String] = []
                i += 1
                while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("```") { code.append(lines[i]); i += 1 }
                out.append(.code(code.joined(separator: "\n")))
            } else if trimmed.hasPrefix("$$") || trimmed.hasPrefix("\\[") {
                flush()
                let close = trimmed.hasPrefix("$$") ? "$$" : "\\]"
                var body = String(trimmed.dropFirst(2))
                if body.hasSuffix(close), body.count >= 2 {
                    body.removeLast(2)
                } else {
                    i += 1
                    while i < lines.count {
                        let l = lines[i]
                        if let r = l.range(of: close) { body += "\n" + l[..<r.lowerBound]; break }
                        body += "\n" + l
                        i += 1
                    }
                }
                out.append(.math(body.trimmingCharacters(in: .whitespacesAndNewlines)))
            } else if trimmed.hasPrefix(":::"), trimmed.count > 3 {
                flush()
                let head = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
                let kind = String(head.prefix { !$0.isWhitespace })
                let title = head.dropFirst(kind.count).trimmingCharacters(in: .whitespaces)
                var body: [String] = []
                i += 1
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces) != ":::" { body.append(lines[i]); i += 1 }
                out.append(.callout(kind: kind, title: title.isEmpty ? calloutTitles[kind] ?? kind.capitalized : title, body: parse(body)))
            } else if let level = heading(trimmed) {
                flush()
                out.append(.heading(level, String(trimmed.dropFirst(level + 1))))
            } else if trimmed == "---" || trimmed == "***" {
                flush()
                out.append(.rule)
            } else if trimmed.hasPrefix(">") {
                flush()
                var q: [String] = []
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    q.append(String(lines[i].trimmingCharacters(in: .whitespaces).dropFirst()).trimmingCharacters(in: .whitespaces)); i += 1
                }
                i -= 1
                out.append(.quote(q.joined(separator: "\n")))
            } else if let item = listItem(trimmed) {
                flush()
                var items: [String] = [item.text]
                let ordered = item.ordered
                i += 1
                while i < lines.count {
                    let t = lines[i].trimmingCharacters(in: .whitespaces)
                    if let next = listItem(t), next.ordered == ordered { items.append(next.text) } else if !t.isEmpty, lines[i].hasPrefix("  ") {
                        items[items.count - 1] += " " + t
                    } else { break }
                    i += 1
                }
                i -= 1
                out.append(.list(ordered: ordered, items: items))
            } else if trimmed.hasPrefix("|"), i + 1 < lines.count, lines[i + 1].contains("---") {
                flush()
                var rows: [[String]] = []
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("|") {
                    let cells = lines[i].trimmingCharacters(in: .whitespaces).dropFirst().split(separator: "|", omittingEmptySubsequences: false)
                        .map { $0.trimmingCharacters(in: .whitespaces) }.dropLast()
                    if !cells.allSatisfy({ $0.allSatisfy { "-: ".contains($0) } }) { rows.append(Array(cells)) }
                    i += 1
                }
                i -= 1
                out.append(.table(rows))
            } else if trimmed.isEmpty {
                flush()
            } else {
                para.append(line)
            }
            i += 1
        }
        flush()
        return out
    }

    private static func heading(_ s: String) -> Int? {
        let hashes = s.prefix { $0 == "#" }.count
        return (1...6).contains(hashes) && s.dropFirst(hashes).first == " " ? hashes : nil
    }

    private static func listItem(_ s: String) -> (ordered: Bool, text: String)? {
        if s.hasPrefix("- ") || s.hasPrefix("* ") || s.hasPrefix("+ ") { return (false, String(s.dropFirst(2))) }
        let digits = s.prefix { $0.isNumber }
        if !digits.isEmpty, digits.count <= 3 {
            let rest = s.dropFirst(digits.count)
            if rest.hasPrefix(". ") || rest.hasPrefix(") ") { return (true, String(rest.dropFirst(2))) }
        }
        return nil
    }
}

/// Typeset maths, cached: an image and how far its baseline sits above its bottom.
@MainActor
enum MathTypesetter {
    /// A typeset formula as an image VoiceOver reads in words (MathSpeech).
    static func labelled(_ image: UIImage, _ latex: String) -> Image {
        guard let cg = image.cgImage else { return Image(uiImage: image) }
        return Image(cg, scale: image.scale, label: Text(MathSpeech.words(latex).trimmingCharacters(in: .whitespaces)))
    }

    struct Rendered { let image: UIImage; let descent: CGFloat }
    private static let cache = NSCache<NSString, RenderedBox>()
    private final class RenderedBox { let value: Rendered?; init(_ v: Rendered?) { value = v } }

    /// padSync's colour macros (`\red{x}`, markdown.ts COLOR_MACROS) as SwiftMath colour commands.
    static func translate(_ latex: String, dark: Bool) -> String {
        var s = latex
        for c in MarkdownColor.allCases {
            s = s.replacingOccurrences(of: "\\\(c.rawValue){", with: "\\color{\(dark ? c.hex.dark : c.hex.light)}{")
        }
        return s
    }

    private nonisolated static let reFracShort = try! NSRegularExpression(pattern: #"\\frac\s*([0-9a-zA-Z])\s*([0-9a-zA-Z])"#)
    private nonisolated static let rePmod = try! NSRegularExpression(pattern: #"\\pmod\{([^{}]*)\}"#)
    private nonisolated static let reOverset = try! NSRegularExpression(pattern: #"\\(?:overset|stackrel)\{((?:[^{}]|\{[^{}]*\})*)\}\{((?:[^{}]|\{[^{}]*\})*)\}"#)
    private nonisolated static let reStackrel = try! NSRegularExpression(pattern: #"\\stackrel\{([^{}]*)\}"#)
    private nonisolated static let reBrace = try! NSRegularExpression(pattern: #"\\(?:underbrace|overbrace)\{((?:[^{}]|\{[^{}]*\})*)\}"#)
    private nonisolated static let reBoxCancel = try! NSRegularExpression(pattern: #"\\(?:boxed|cancel|bcancel|xcancel)\{((?:[^{}]|\{[^{}]*\})*)\}"#)
    private nonisolated static let rePhantom = try! NSRegularExpression(pattern: #"\\phantom\{[^{}]*\}"#)
    private nonisolated static let simpleReplacements: [(String, String)] = [
        ("\\dfrac", "\\frac"), ("\\tfrac", "\\frac"), ("\\cfrac", "\\frac"),
        ("\\boldsymbol", "\\mathbf"), ("\\bm{", "\\mathbf{"),
        ("\\operatorname*", "\\mathrm"), ("\\operatorname", "\\mathrm"),
        ("\\iiint", "\\int\\!\\!\\!\\int\\!\\!\\!\\int"), ("\\iint", "\\int\\!\\!\\int"),
        ("\\dotsc", "\\ldots"), ("\\dotsb", "\\cdots"), ("\\dots", "\\ldots"),
        ("\\xrightarrow", "\\stackrel"), ("\\xleftarrow", "\\stackrel"),
    ]

    private nonisolated(unsafe) static let normalizeCache: NSCache<NSString, NSString> = {
        let c = NSCache<NSString, NSString>()
        c.countLimit = 1024
        return c
    }()

    /// Rewrites what the pinned SwiftMath doesn't know into what it does (plan D3; KaTeX on the web
    /// draws the originals): the result means the same, at close to the same size. Anything still
    /// unknown shows as its source (the page itself is drawn from its artifact, not from this).
    nonisolated static func normalize(_ latex: String) -> String {
        guard latex.utf8.contains(0x5c) else { return latex }
        let key = latex as NSString
        if let hit = normalizeCache.object(forKey: key) { return hit as String }
        // Fast single-pass scan of backslash commands to see which rewrites are actually needed.
        var hasSimple = false
        var hasFrac = false
        var hasPmod = false
        var hasOverset = false
        var hasBrace = false
        var hasBox = false
        var hasPhantom = false
        let bytes = Array(latex.utf8)
        var i = 0
        while i < bytes.count {
            if bytes[i] == 0x5c {
                i += 1
                let start = i
                while i < bytes.count && ((bytes[i] >= 0x41 && bytes[i] <= 0x5a) || (bytes[i] >= 0x61 && bytes[i] <= 0x7a)) { i += 1 }
                if i > start {
                    switch String(decoding: bytes[start..<i], as: UTF8.self) {
                    case "dfrac", "tfrac", "cfrac": hasSimple = true; hasFrac = true
                    case "frac": hasFrac = true
                    case "boldsymbol", "bm", "operatorname", "iiint", "iint", "dotsc", "dotsb", "dots": hasSimple = true
                    case "xrightarrow", "xleftarrow": hasSimple = true; hasOverset = true
                    case "pmod": hasPmod = true
                    case "overset", "stackrel": hasOverset = true
                    case "underbrace", "overbrace": hasBrace = true
                    case "boxed", "cancel", "bcancel", "xcancel": hasBox = true
                    case "phantom": hasPhantom = true
                    default: break
                    }
                }
                continue
            }
            i += 1
        }
        guard hasSimple || hasFrac || hasPmod || hasOverset || hasBrace || hasBox || hasPhantom else {
            normalizeCache.setObject(key, forKey: key)
            return latex
        }
        var s = latex
        if hasSimple {
            for (a, b) in simpleReplacements where s.contains(a) {
                s = s.replacingOccurrences(of: a, with: b)
            }
        }
        @inline(__always)
        func sub(_ re: NSRegularExpression, _ template: String) {
            let range = NSRange(s.startIndex..., in: s)
            s = re.stringByReplacingMatches(in: s, range: range, withTemplate: template)
        }
        if hasFrac { sub(reFracShort, "\\\\frac{$1}{$2}") }
        if hasPmod { sub(rePmod, "\\\\ (\\\\mathrm{mod}\\\\ $1)") }
        if hasOverset {
            sub(reOverset, "{$2}^{$1}")
            if s.contains("\\stackrel") { sub(reStackrel, "\\\\rightarrow^{$1}") }
        }
        if hasBrace { sub(reBrace, "{$1}") }
        if hasBox { sub(reBoxCancel, "{$1}") }
        if hasPhantom { sub(rePhantom, "\\\\;") }
        normalizeCache.setObject(s as NSString, forKey: key)
        return s
    }

    static func render(_ latex: String, fontSize: CGFloat, color: UIColor, display: Bool, dark: Bool) -> Rendered? {
        let key = "\(display ? "D" : "T")|\(fontSize)|\(dark)|\(latex)" as NSString
        if let hit = cache.object(forKey: key) { return hit.value }
        var math = MathImage(latex: normalize(translate(latex, dark: dark)), fontSize: fontSize, textColor: color,
                             labelMode: display ? .display : .text, textAlignment: .left)
        let (error, image, info) = math.asImage()
        guard error == nil, let image, let info else {
            cache.setObject(RenderedBox(nil), forKey: key)
            return nil
        }
        // MathImage centres the line vertically: where its baseline sits above the image's bottom.
        let height = max(info.ascent + info.descent, fontSize / 2)
        let baseline = max(0, (image.size.height - height) / 2 + info.descent)
        let rendered = Rendered(image: image, descent: baseline)
        cache.setObject(RenderedBox(rendered), forKey: key)
        return rendered
    }
}

/// Inline Markdown as one `Text`: emphasis, code and links through Apple's parser, maths as typeset
/// images on the baseline, colour spans, cloze blanks (`Cards.blank(i)`) shown by `blank`.
struct InlineText {
    var fontSize: CGFloat = 17
    var dark = false
    var blank: ((Int) -> Text)?

    enum Piece { case text(String), math(String), color(String, MarkdownColor), blank(Int) }

    static func pieces(_ s: String) -> [Piece] {
        var out: [Piece] = []
        var buf = ""
        var i = s.startIndex
        func flush() { if !buf.isEmpty { out.append(.text(buf)); buf = "" } }
        while i < s.endIndex {
            let c = s[i]
            if c == "\\", let next = s.index(i, offsetBy: 1, limitedBy: s.endIndex), next < s.endIndex {
                if s[next] == "(", let close = s.range(of: "\\)", range: s.index(after: next)..<s.endIndex) {
                    flush(); out.append(.math(String(s[s.index(after: next)..<close.lowerBound]))); i = close.upperBound; continue
                }
                if s[next] == "$" { buf.append("$"); i = s.index(after: next); continue }
            }
            if c == "$", let close = s[s.index(after: i)...].firstIndex(of: "$"), close > s.index(after: i) {
                flush(); out.append(.math(String(s[s.index(after: i)..<close]))); i = s.index(after: close); continue
            }
            if c == "\u{E000}", let close = s[i...].firstIndex(of: "\u{E001}"), let n = Int(s[s.index(after: i)..<close]) {
                flush(); out.append(.blank(n)); i = s.index(after: close); continue
            }
            if c == "[", let mid = s[i...].range(of: "]{."), let end = s[mid.upperBound...].firstIndex(of: "}"),
               let color = MarkdownColor(rawValue: String(s[mid.upperBound..<end]).replacingOccurrences(of: "hl-", with: "")) {
                flush(); out.append(.color(String(s[s.index(after: i)..<mid.lowerBound]), color)); i = s.index(after: end); continue
            }
            buf.append(c)
            i = s.index(after: i)
        }
        flush()
        return out
    }

    private final class AttributedBox: NSObject {
        let value: AttributedString
        init(_ value: AttributedString) { self.value = value }
    }

    @MainActor private static let markdownCache: NSCache<NSString, AttributedBox> = {
        let c = NSCache<NSString, AttributedBox>()
        c.countLimit = 1000
        return c
    }()

    @MainActor
    private static func parseInline(_ t: String) -> AttributedString {
        let key = t as NSString
        if let hit = markdownCache.object(forKey: key) { return hit.value }
        let parsed = (try? AttributedString(markdown: t, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(t)
        markdownCache.setObject(AttributedBox(parsed), forKey: key)
        return parsed
    }

    @MainActor
    func text(_ s: String, color: UIColor = .label) -> Text {
        var result = Text("")
        for piece in Self.pieces(s) {
            switch piece {
            case .text(let t):
                result = result + Text(Self.parseInline(t))
            case .color(let t, let c):
                result = result + Text(Self.parseInline(t)).foregroundStyle(Color(uiColor: c.uiColor))
            case .math(let latex):
                if let r = MathTypesetter.render(latex, fontSize: fontSize, color: color, display: false, dark: dark) {
                    // Read by VoiceOver as its LaTeX, not skipped as a picture (plan 13.1).
                    result = result + Text(MathTypesetter.labelled(r.image, latex)).baselineOffset(-r.descent)
                } else {
                    result = result + Text(latex).font(.system(size: fontSize * 0.9, design: .monospaced))
                }
            case .blank(let n):
                result = result + (blank?(n) ?? Text(" [ … ] ").bold())
            }
        }
        return result
    }

    /// The run as VoiceOver should read it: text as written, maths in words.
    static func spoken(_ s: String) -> String {
        Self.pieces(s).map { piece -> String in
            switch piece {
            case .text(let t), .color(let t, _):
                let a = (try? AttributedString(markdown: t, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))) ?? AttributedString(t)
                return String(a.characters)
            case .math(let latex): return MathSpeech.words(latex)
            case .blank: return " blank "
            }
        }.joined()
    }
}

/// Markdown with maths, as blocks: card faces and replies. `fontSize` is the size at the default
/// text size; it follows the reader's Dynamic Type setting (plan 13.1). A printed page's layout
/// (NativePageLayout) pins the environment to the default size, so ink never moves with it.
struct RichText: View {
    let markdown: String
    var fontSize: CGFloat = 17
    var blank: ((Int) -> Text)?
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dynamicTypeSize) private var typeSize

    /// `size` scaled as body text is at this Dynamic Type size (1× at the default, `.large`).
    static func scaled(_ size: CGFloat, _ typeSize: DynamicTypeSize) -> CGFloat {
        guard typeSize != .large else { return size }
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(typeSize))
        return UIFontMetrics(forTextStyle: .body).scaledValue(for: size, compatibleWith: traits).rounded()
    }

    var body: some View {
        let fontSize = Self.scaled(self.fontSize, typeSize)
        VStack(alignment: .leading, spacing: fontSize * 0.7) {
            ForEach(Array(MarkdownParser.blocks(markdown).enumerated()), id: \.offset) { _, block in
                BlockView(block: block, inline: InlineText(fontSize: fontSize, dark: scheme == .dark, blank: blank), fontSize: fontSize)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }
}

/// A run with maths isn't selectable: selectable text reads its characters to VoiceOver, which
/// skip the formulas; otherwise each formula reads its words (MathTypesetter.labelled, plan 13.1).
/// Marked `maths`, so the accessibility audit can tell typeset images from text.
private struct SpokenMaths: ViewModifier {
    let text: String
    func body(content: Content) -> some View {
        if InlineText.pieces(text).contains(where: { if case .math = $0 { true } else { false } }) {
            content.textSelection(.disabled).accessibilityIdentifier("maths")
        } else {
            content
        }
    }
}

private struct BlockView: View {
    let block: MarkdownBlock
    let inline: InlineText
    let fontSize: CGFloat
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        switch block {
        case .paragraph(let t):
            inline.text(t).font(.system(size: fontSize)).modifier(SpokenMaths(text: t))
        case .heading(let level, let t):
            inline.text(t).font(.system(size: fontSize * (level == 1 ? 1.5 : level == 2 ? 1.3 : 1.12), weight: .semibold)).modifier(SpokenMaths(text: t))
        case .list(let ordered, let items):
            VStack(alignment: .leading, spacing: 4) {
                ForEach(Array(items.enumerated()), id: \.offset) { i, item in
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(ordered ? "\(i + 1)." : "•").foregroundStyle(.secondary).font(.system(size: fontSize))
                        inline.text(item).font(.system(size: fontSize)).modifier(SpokenMaths(text: item))
                    }
                }
            }
        case .quote(let t):
            inline.text(t).font(.system(size: fontSize)).foregroundStyle(.secondary)
                .padding(.leading, 12).overlay(alignment: .leading) { Rectangle().fill(Color.brand.opacity(0.5)).frame(width: 3) }
        case .code(let t):
            ScrollView(.horizontal, showsIndicators: false) {
                Text(t).font(.system(size: fontSize * 0.85, design: .monospaced)).padding(10)
            }
            .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 8))
        case .math(let latex):
            if let r = MathTypesetter.render(latex, fontSize: fontSize * 1.1, color: .label, display: true, dark: scheme == .dark) {
                // Centred when it fits; a long equation scrolls sideways instead of shrinking.
                ViewThatFits(in: .horizontal) {
                    MathTypesetter.labelled(r.image, latex).frame(maxWidth: .infinity)
                    ScrollView(.horizontal, showsIndicators: false) { MathTypesetter.labelled(r.image, latex) }
                }
            } else {
                Text(latex).font(.system(size: fontSize * 0.9, design: .monospaced))
            }
        case .callout(let kind, let title, let body):
            let tone = Self.tone(kind)
            VStack(alignment: .leading, spacing: 6) {
                Text(title).font(.system(size: fontSize * 0.9, weight: .semibold)).foregroundStyle(tone)
                ForEach(Array(body.enumerated()), id: \.offset) { _, b in BlockView(block: b, inline: inline, fontSize: fontSize) }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tone.opacity(0.08), in: .rect(cornerRadius: 10))
            .overlay(alignment: .leading) { RoundedRectangle(cornerRadius: 2).fill(tone).frame(width: 3) }
        case .table(let rows):
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .leading, horizontalSpacing: 14, verticalSpacing: 6) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { r, row in
                        GridRow { ForEach(Array(row.enumerated()), id: \.offset) { _, cell in inline.text(cell).font(.system(size: fontSize * 0.92, weight: r == 0 ? .semibold : .regular)) } }
                    }
                }
            }
        case .rule:
            Divider()
        }
    }

    static func tone(_ kind: String) -> Color {
        let c: MarkdownColor = switch kind {
        case "note": .blue
        case "key": .purple
        case "definition": .pink
        case "tip": .green
        case "example": .teal
        case "warn": .orange
        case "mistake": .red
        default: .gray
        }
        return Color(uiColor: c.uiColor)
    }
}

/// LaTeX in words, for VoiceOver: the common relations, operators and Greek letters; anything else
/// is read as its source without backslashes and braces.
enum MathSpeech {
    private static let commandWords: [String: String] = [
        "Rightarrow": "implies", "Leftrightarrow": "if and only if", "iff": "if and only if",
        "implies": "implies", "to": "to", "rightarrow": "to", "mapsto": "maps to",
        "sim": "is related to", "equiv": "is equivalent to", "approx": "is approximately",
        "neq": "is not equal to", "ne": "is not equal to", "leq": "is at most", "le": "is at most",
        "geq": "is at least", "ge": "is at least", "in": "in", "notin": "not in",
        "subseteq": "is a subset of", "subset": "is a proper subset of", "cup": "union",
        "cap": "intersect", "times": "times", "cdot": "times", "div": "divided by",
        "pm": "plus or minus", "infty": "infinity", "sum": "the sum of", "int": "the integral of",
        "forall": "for all", "exists": "there exists", "neg": "not", "land": "and",
        "lor": "or", "emptyset": "the empty set", "sqrt": "the square root of",
        "frac": "fraction", "ldots": "dot dot dot", "dots": "dot dot dot",
        "alpha": "alpha", "beta": "beta", "gamma": "gamma", "delta": "delta",
        "epsilon": "epsilon", "theta": "theta", "lambda": "lambda", "mu": "mu",
        "pi": "pi", "sigma": "sigma", "phi": "phi", "omega": "omega",
    ]

    /// Single-pass scanner over LaTeX commands and symbols (replaces 50+ per-call regexes).
    static func words(_ latex: String) -> String {
        var tokens: [String] = []
        tokens.reserveCapacity(16)
        var current = ""
        @inline(__always)
        func flush() {
            if !current.isEmpty { tokens.append(current); current.removeAll(keepingCapacity: true) }
        }
        let chars = Array(latex)
        var i = 0
        while i < chars.count {
            let ch = chars[i]
            if ch == "\\" {
                flush()
                i += 1
                let start = i
                while i < chars.count && chars[i].isASCII && chars[i].isLetter { i += 1 }
                if i > start {
                    let cmd = String(chars[start..<i])
                    if let spoken = commandWords[cmd] { tokens.append(spoken) }
                }
                continue
            }
            switch ch {
            case "=": flush(); tokens.append("equals")
            case "<": flush(); tokens.append("is less than")
            case ">": flush(); tokens.append("is greater than")
            case "^": flush(); tokens.append("to the power")
            case "{", "}", "$", "_": flush()
            default:
                if ch.isWhitespace { flush() }
                else { current.append(ch) }
            }
            i += 1
        }
        flush()
        return " " + tokens.joined(separator: " ") + " "
    }
}
