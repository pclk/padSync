import AppKit
import SwiftMath
import SwiftUI
import WebKit

/// Native macOS Markdown + LaTeX + callouts + color-span renderer (ported from `ios/PadSync/Render/RichText.swift`).
/// Used by native Flashcards (`MacCardsView`), AI Chat (`MacChatView`), and notebook blocks.
/// Parses blocks and typesets math via `SwiftMath` into cached `NSImage`s so streaming replies and card flips stay <1 ms.
enum MacMarkdownColor: String, CaseIterable, Sendable {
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

    func nsColor(dark: Bool) -> NSColor {
        let cg = QuartzRenderer.cgColor(from: dark ? hex.dark : hex.light)
        return NSColor(cgColor: cg) ?? .labelColor
    }

    func swiftUIColor(dark: Bool) -> Color {
        Color(nsColor: nsColor(dark: dark))
    }
}

indirect enum MacMarkdownBlock: Hashable, Sendable {
    case paragraph(String)
    case heading(Int, String)
    case list(ordered: Bool, items: [String])
    case quote(String)
    case code(lang: String, body: String)
    case interactiveWidget(html: String)
    case math(String)
    case callout(kind: String, title: String, body: [MacMarkdownBlock])
    case table([[String]])
    case rule
}

enum MacMarkdownParser {
    nonisolated(unsafe) private static let cache: NSCache<NSString, Box> = {
        let c = NSCache<NSString, Box>()
        c.countLimit = 512
        return c
    }()
    private final class Box: @unchecked Sendable {
        let blocks: [MacMarkdownBlock]
        init(_ b: [MacMarkdownBlock]) { blocks = b }
    }

    static let calloutTitles = [
        "note": "Note",
        "key": "Key idea",
        "definition": "Definition",
        "tip": "Tip",
        "example": "Example",
        "warn": "Watch out",
        "mistake": "Common mistake",
    ]

    nonisolated static func blocks(_ src: String) -> [MacMarkdownBlock] {
        let key = src as NSString
        if let hit = cache.object(forKey: key) { return hit.blocks }
        let parsed = parse(src.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n"))
        cache.setObject(Box(parsed), forKey: key)
        return parsed
    }

    private nonisolated static func parse(_ lines: [String]) -> [MacMarkdownBlock] {
        var out: [MacMarkdownBlock] = []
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
                let lang = String(trimmed.dropFirst(3)).trimmingCharacters(in: .whitespaces).lowercased()
                var code: [String] = []
                i += 1
                while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                    code.append(lines[i])
                    i += 1
                }
                let body = code.joined(separator: "\n")
                if lang == "interactive" {
                    out.append(.interactiveWidget(html: body))
                } else {
                    out.append(.code(lang: lang, body: body))
                }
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
                        if let r = l.range(of: close) {
                            body += "\n" + l[..<r.lowerBound]
                            break
                        }
                        body += "\n" + l
                        i += 1
                    }
                }
                out.append(.math(body.trimmingCharacters(in: .whitespacesAndNewlines)))
            } else if trimmed.hasPrefix(":::"), trimmed.count > 3 {
                flush()
                let head = trimmed.dropFirst(3).trimmingCharacters(in: .whitespaces)
                let kind = String(head.prefix { !$0.isWhitespace }).lowercased()
                let title = head.dropFirst(kind.count).trimmingCharacters(in: .whitespaces)
                var body: [String] = []
                i += 1
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces) != ":::" {
                    body.append(lines[i])
                    i += 1
                }
                out.append(.callout(kind: kind, title: title.isEmpty ? (calloutTitles[kind] ?? kind.capitalized) : title, body: parse(body)))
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
                    q.append(String(lines[i].trimmingCharacters(in: .whitespaces).dropFirst()).trimmingCharacters(in: .whitespaces))
                    i += 1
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
                    if let next = listItem(t), next.ordered == ordered {
                        items.append(next.text)
                    } else if !t.isEmpty, lines[i].hasPrefix("  ") {
                        items[items.count - 1] += " " + t
                    } else {
                        break
                    }
                    i += 1
                }
                i -= 1
                out.append(.list(ordered: ordered, items: items))
            } else if trimmed.hasPrefix("|"), i + 1 < lines.count, lines[i + 1].contains("---") {
                flush()
                var rows: [[String]] = []
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("|") {
                    let cells = lines[i].trimmingCharacters(in: .whitespaces)
                        .dropFirst()
                        .split(separator: "|", omittingEmptySubsequences: false)
                        .map { $0.trimmingCharacters(in: .whitespaces) }
                        .dropLast()
                    if !cells.allSatisfy({ $0.allSatisfy { "-: ".contains($0) } }) {
                        rows.append(Array(cells))
                    }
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

    private nonisolated static func heading(_ s: String) -> Int? {
        let hashes = s.prefix { $0 == "#" }.count
        return (1...6).contains(hashes) && s.dropFirst(hashes).first == " " ? hashes : nil
    }

    private nonisolated static func listItem(_ s: String) -> (ordered: Bool, text: String)? {
        if s.hasPrefix("- ") || s.hasPrefix("* ") || s.hasPrefix("+ ") {
            return (false, String(s.dropFirst(2)))
        }
        let digits = s.prefix { $0.isNumber }
        if !digits.isEmpty, digits.count <= 3 {
            let rest = s.dropFirst(digits.count)
            if rest.hasPrefix(". ") || rest.hasPrefix(") ") {
                return (true, String(rest.dropFirst(2)))
            }
        }
        return nil
    }
}

/// Cached `SwiftMath` LaTeX typesetter for macOS (`NSImage` + baseline descent).
@MainActor
enum MacMathTypesetter {
    struct Rendered {
        let image: NSImage
        let descent: CGFloat
    }

    private static let cache: NSCache<NSString, RenderedBox> = {
        let c = NSCache<NSString, RenderedBox>()
        c.countLimit = 1024
        return c
    }()
    private final class RenderedBox {
        let value: Rendered?
        init(_ v: Rendered?) { value = v }
    }

    static func translate(_ latex: String, dark: Bool) -> String {
        var s = latex
        for c in MacMarkdownColor.allCases {
            s = s.replacingOccurrences(of: "\\\(c.rawValue){", with: "\\color{\(dark ? c.hex.dark : c.hex.light)}{")
        }
        return s
    }

    private nonisolated static let reFracShort = try! NSRegularExpression(pattern: #"\\frac\s*([0-9a-zA-Z])\s*([0-9a-zA-Z])"#)
    private nonisolated static let rePmod = try! NSRegularExpression(pattern: #"\\pmod\{([^{}]*)\}"#)
    private nonisolated static let reOverset = try! NSRegularExpression(pattern: #"\\(?:overset|stackrel)\{((?:[^{}]|\{[^{}]*\})*)\}\{((?:[^{}]|\{[^{}]*\})*)\}"#)
    private nonisolated static let reBrace = try! NSRegularExpression(pattern: #"\\(?:underbrace|overbrace)\{((?:[^{}]|\{[^{}]*\})*)\}"#)
    private nonisolated static let reBoxCancel = try! NSRegularExpression(pattern: #"\\(?:boxed|cancel|bcancel|xcancel)\{((?:[^{}]|\{[^{}]*\})*)\}"#)
    private nonisolated static let rePhantom = try! NSRegularExpression(pattern: #"\\phantom\{[^{}]*\}"#)
    private nonisolated static let simpleReplacements: [(String, String)] = [
        ("\\dfrac", "\\frac"), ("\\tfrac", "\\frac"), ("\\cfrac", "\\frac"),
        ("\\boldsymbol", "\\mathbf"), ("\\bm{", "\\mathbf{"),
        ("\\operatorname*", "\\mathrm"), ("\\operatorname", "\\mathrm"),
        ("\\iiint", "\\int\\!\\!\\!\\int\\!\\!\\!\\int"), ("\\iint", "\\int\\!\\!\\int"),
        ("\\dotsc", "\\ldots"), ("\\dotsb", "\\cdots"), ("\\dots", "\\ldots"),
    ]

    nonisolated static func normalize(_ latex: String) -> String {
        guard latex.utf8.contains(0x5c) else { return latex }
        var s = latex
        for (a, b) in simpleReplacements where s.contains(a) {
            s = s.replacingOccurrences(of: a, with: b)
        }
        @inline(__always)
        func sub(_ re: NSRegularExpression, _ template: String) {
            let range = NSRange(s.startIndex..., in: s)
            s = re.stringByReplacingMatches(in: s, range: range, withTemplate: template)
        }
        if s.contains("\\frac") { sub(reFracShort, "\\\\frac{$1}{$2}") }
        if s.contains("\\pmod") { sub(rePmod, "\\\\ (\\\\mathrm{mod}\\\\ $1)") }
        if s.contains("\\overset") || s.contains("\\stackrel") { sub(reOverset, "{$2}^{$1}") }
        if s.contains("\\underbrace") || s.contains("\\overbrace") { sub(reBrace, "{$1}") }
        if s.contains("\\boxed") || s.contains("\\cancel") || s.contains("\\bcancel") || s.contains("\\xcancel") {
            sub(reBoxCancel, "{$1}")
        }
        if s.contains("\\phantom") { sub(rePhantom, "\\\\;") }
        return s
    }

    static func render(_ latex: String, fontSize: CGFloat, color: NSColor, display: Bool, dark: Bool) -> Rendered? {
        let key = "\(display ? "D" : "T")|\(fontSize)|\(dark)|\(latex)" as NSString
        if let hit = cache.object(forKey: key) { return hit.value }
        var math = MathImage(
            latex: normalize(translate(latex, dark: dark)),
            fontSize: fontSize,
            textColor: color,
            labelMode: display ? .display : .text,
            textAlignment: .left
        )
        let (error, image, info) = math.asImage()
        guard error == nil, let image, let info else {
            cache.setObject(RenderedBox(nil), forKey: key)
            return nil
        }
        let height = max(info.ascent + info.descent, fontSize / 2)
        let baseline = max(0, (image.size.height - height) / 2 + info.descent)
        let rendered = Rendered(image: image, descent: baseline)
        cache.setObject(RenderedBox(rendered), forKey: key)
        return rendered
    }
}

/// Inline Markdown + LaTeX + color spans + cloze blanks rendered as a single SwiftUI `Text`.
struct MacInlineText {
    var fontSize: CGFloat = 14
    var dark = false
    var blank: ((Int) -> Text)?

    enum Piece: Equatable {
        case text(String)
        case math(String)
        case color(String, MacMarkdownColor)
        case blank(Int)
    }

    static func pieces(_ s: String) -> [Piece] {
        var out: [Piece] = []
        var buf = ""
        var i = s.startIndex
        func flush() { if !buf.isEmpty { out.append(.text(buf)); buf = "" } }
        while i < s.endIndex {
            let c = s[i]
            if c == "\\", let next = s.index(i, offsetBy: 1, limitedBy: s.endIndex), next < s.endIndex {
                if s[next] == "(", let close = s.range(of: "\\)", range: s.index(after: next)..<s.endIndex) {
                    flush()
                    out.append(.math(String(s[s.index(after: next)..<close.lowerBound])))
                    i = close.upperBound
                    continue
                }
                if s[next] == "$" {
                    buf.append("$")
                    i = s.index(after: next)
                    continue
                }
            }
            if c == "$", let close = s[s.index(after: i)...].firstIndex(of: "$"), close > s.index(after: i) {
                flush()
                out.append(.math(String(s[s.index(after: i)..<close])))
                i = s.index(after: close)
                continue
            }
            if c == "\u{E000}", let close = s[i...].firstIndex(of: "\u{E001}"), let n = Int(s[s.index(after: i)..<close]) {
                flush()
                out.append(.blank(n))
                i = s.index(after: close)
                continue
            }
            if c == "[", let mid = s[i...].range(of: "]{."), let end = s[mid.upperBound...].firstIndex(of: "}"),
               let color = MacMarkdownColor(rawValue: String(s[mid.upperBound..<end]).replacingOccurrences(of: "hl-", with: "")) {
                flush()
                out.append(.color(String(s[s.index(after: i)..<mid.lowerBound]), color))
                i = s.index(after: end)
                continue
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
    func text(_ s: String, color: NSColor = .labelColor) -> Text {
        var result = Text("")
        for piece in Self.pieces(s) {
            switch piece {
            case .text(let t):
                result = result + Text(Self.parseInline(t))
            case .color(let t, let c):
                result = result + Text(Self.parseInline(t)).foregroundStyle(c.swiftUIColor(dark: dark))
            case .math(let latex):
                if let r = MacMathTypesetter.render(latex, fontSize: fontSize, color: color, display: false, dark: dark) {
                    result = result + Text(Image(nsImage: r.image)).baselineOffset(-r.descent)
                } else {
                    result = result + Text(latex).font(.system(size: fontSize * 0.9, design: .monospaced))
                }
            case .blank(let n):
                result = result + (blank?(n) ?? Text(" [ … ] ").bold())
            }
        }
        return result
    }
}

/// Full block-level native Markdown + LaTeX + Callout + Code + Table + lazy Interactive Widget view.
struct MacRichTextView: View {
    let markdown: String
    var fontSize: CGFloat = 14
    var blank: ((Int) -> Text)? = nil

    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let dark = colorScheme == .dark
        let blocks = MacMarkdownParser.blocks(markdown)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                blockView(block, dark: dark)
            }
        }
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func blockView(_ block: MacMarkdownBlock, dark: Bool) -> some View {
        let inline = MacInlineText(fontSize: fontSize, dark: dark, blank: blank)
        let textColor: NSColor = dark ? .white : .labelColor

        switch block {
        case .paragraph(let s):
            inline.text(s, color: textColor)
                .font(.system(size: fontSize))
                .fixedSize(horizontal: false, vertical: true)

        case .heading(let level, let s):
            let size: CGFloat = switch level {
            case 1: fontSize + 7
            case 2: fontSize + 4
            case 3: fontSize + 2
            default: fontSize + 1
            }
            MacInlineText(fontSize: size, dark: dark, blank: blank).text(s, color: textColor)
                .font(.system(size: size, weight: .semibold))
                .padding(.top, level <= 2 ? 4 : 2)

        case .list(let ordered, let items):
            VStack(alignment: .leading, spacing: 5) {
                ForEach(Array(items.enumerated()), id: \.offset) { idx, item in
                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                        Text(ordered ? "\(idx + 1)." : "•")
                            .font(.system(size: fontSize, weight: .medium))
                            .foregroundStyle(.secondary)
                        inline.text(item, color: textColor)
                            .font(.system(size: fontSize))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .padding(.leading, 6)

        case .quote(let s):
            inline.text(s, color: .secondaryLabelColor)
                .font(.system(size: fontSize))
                .foregroundStyle(.secondary)
                .padding(.leading, 10)
                .overlay(alignment: .leading) {
                    Rectangle().fill(Color.secondary.opacity(0.35)).frame(width: 2.5)
                }

        case .code(let lang, let body):
            VStack(alignment: .leading, spacing: 0) {
                if !lang.isEmpty {
                    HStack {
                        Text(lang)
                            .font(.caption2.monospaced())
                            .foregroundStyle(.secondary)
                        Spacer()
                        Button {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(body, forType: .string)
                        } label: {
                            Image(systemName: "doc.on.doc").font(.caption2)
                        }
                        .buttonStyle(.plain)
                        .help("Copy code")
                    }
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Color.secondary.opacity(0.08))
                }
                ScrollView(.horizontal, showsIndicators: true) {
                    Text(body)
                        .font(.system(size: max(11.5, fontSize - 1.5), design: .monospaced))
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))

        case .interactiveWidget(let html):
            // Sandboxed, lazy mini WKWebView mounted ONLY when an AI reply includes ```interactive HTML.
            InteractiveWidgetWebView(html: html, dark: dark)
                .frame(height: 280)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))

        case .math(let latex):
            if let r = MacMathTypesetter.render(latex, fontSize: fontSize + 3, color: textColor, display: true, dark: dark) {
                ScrollView(.horizontal, showsIndicators: false) {
                    Image(nsImage: r.image)
                        .padding(.vertical, 4)
                }
                .frame(maxWidth: .infinity, alignment: .center)
            } else {
                Text(latex)
                    .font(.system(size: fontSize, design: .monospaced))
                    .padding(8)
                    .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 6))
            }

        case .callout(let kind, let title, let body):
            let tint = calloutTint(kind)
            VStack(alignment: .leading, spacing: 6) {
                Text(title)
                    .font(.system(size: fontSize - 0.5, weight: .semibold))
                    .foregroundStyle(tint)
                ForEach(Array(body.enumerated()), id: \.offset) { _, sub in
                    AnyView(blockView(sub, dark: dark))
                }
            }
            .padding(10)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(tint.opacity(0.08), in: RoundedRectangle(cornerRadius: 8))
            .overlay(alignment: .leading) {
                RoundedRectangle(cornerRadius: 2).fill(tint).frame(width: 3)
            }

        case .table(let rows):
            if !rows.isEmpty {
                ScrollView(.horizontal, showsIndicators: true) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(rows.enumerated()), id: \.offset) { rIdx, row in
                            HStack(spacing: 0) {
                                ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                    inline.text(cell, color: textColor)
                                        .font(.system(size: fontSize - 1, weight: rIdx == 0 ? .semibold : .regular))
                                        .padding(.horizontal, 10)
                                        .padding(.vertical, 6)
                                        .frame(minWidth: 90, alignment: .leading)
                                }
                            }
                            .background(rIdx == 0 ? Color.secondary.opacity(0.1) : .clear)
                            if rIdx < rows.count - 1 { Divider() }
                        }
                    }
                }
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color(nsColor: .separatorColor)))
            }

        case .rule:
            Divider().padding(.vertical, 4)
        }
    }

    private func calloutTint(_ kind: String) -> Color {
        switch kind {
        case "tip", "example": .green
        case "warn", "mistake": .orange
        case "key", "definition": .purple
        default: .blue
        }
    }
}

/// Ephemeral sandboxed `WKWebView` used strictly for ```interactive HTML/SVG/Canvas widgets inside native Chat.
private struct InteractiveWidgetWebView: NSViewRepresentable {
    let html: String
    let dark: Bool

    func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let web = WKWebView(frame: .zero, configuration: config)
        web.setValue(false, forKey: "drawsBackground")
        load(web)
        return web
    }

    func updateNSView(_ web: WKWebView, context: Context) {
        if context.coordinator.lastHTML != html || context.coordinator.lastDark != dark {
            context.coordinator.lastHTML = html
            context.coordinator.lastDark = dark
            load(web)
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    private func load(_ web: WKWebView) {
        let bg = dark ? "#1c1c1e" : "#ffffff"
        let fg = dark ? "#f5f5f7" : "#111827"
        let doc = """
        <!doctype html><html><head><meta charset="utf-8"><style>
        html,body{margin:0;padding:10px;background:\(bg);color:\(fg);font-family:-apple-system,BlinkMacSystemFont,sans-serif;font-size:13px;}
        </style></head><body>\(html)</body></html>
        """
        web.loadHTMLString(doc, baseURL: nil)
    }

    final class Coordinator {
        var lastHTML: String = ""
        var lastDark: Bool = false
    }
}
