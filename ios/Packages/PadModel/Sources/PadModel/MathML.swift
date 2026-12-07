import Foundation

// MathML (from EPUB 3 books) to LaTeX: port of src/lib/mathml.ts. A TeX annotation wins;
// otherwise Presentation MathML is converted; anything else is unsupported and the caller falls
// back to readable text. Goldens: tests/golden/epub.golden.ts.

public indirect enum MathNode: Sendable {
    case element(name: String, attrs: [(String, String)], children: [MathNode])
    case text(String)

    var name: String { if case .element(let n, _, _) = self { n } else { "" } }
    func attr(_ key: String) -> String? {
        guard case .element(_, let attrs, _) = self else { return nil }
        return attrs.first { $0.0 == key }?.1
    }
    var children: [MathNode] { if case .element(_, _, let c) = self { c } else { [] } }
    var elements: [MathNode] { children.filter { if case .element = $0 { true } else { false } } }
    var textOf: String {
        switch self {
        case .text(let s): s
        case .element(_, _, let c): c.map(\.textOf).joined()
        }
    }
}

public enum MathML {
    struct Unsupported: Error {}

    static let greek: [String: String] = [
        "α": "\\alpha", "β": "\\beta", "γ": "\\gamma", "δ": "\\delta", "ε": "\\epsilon", "ϵ": "\\epsilon", "ζ": "\\zeta", "η": "\\eta", "θ": "\\theta", "ϑ": "\\vartheta", "ι": "\\iota",
        "κ": "\\kappa", "λ": "\\lambda", "μ": "\\mu", "ν": "\\nu", "ξ": "\\xi", "π": "\\pi", "ϖ": "\\varpi", "ρ": "\\rho", "ϱ": "\\varrho", "σ": "\\sigma", "ς": "\\varsigma",
        "τ": "\\tau", "υ": "\\upsilon", "φ": "\\phi", "ϕ": "\\phi", "χ": "\\chi", "ψ": "\\psi", "ω": "\\omega", "Γ": "\\Gamma", "Δ": "\\Delta", "Θ": "\\Theta", "Λ": "\\Lambda",
        "Ξ": "\\Xi", "Π": "\\Pi", "Σ": "\\Sigma", "Υ": "\\Upsilon", "Φ": "\\Phi", "Ψ": "\\Psi", "Ω": "\\Omega",
    ]
    static let symbolTable: [String: String] = greek.merging([
        "∑": "\\sum", "∏": "\\prod", "∐": "\\coprod", "∫": "\\int", "∬": "\\iint", "∭": "\\iiint", "∮": "\\oint", "⋃": "\\bigcup", "⋂": "\\bigcap",
        "≤": "\\le", "≥": "\\ge", "≠": "\\ne", "≈": "\\approx", "≡": "\\equiv", "∼": "\\sim", "≃": "\\simeq", "≅": "\\cong", "∝": "\\propto", "≪": "\\ll", "≫": "\\gg",
        "×": "\\times", "÷": "\\div", "·": "\\cdot", "⋅": "\\cdot", "∘": "\\circ", "±": "\\pm", "∓": "\\mp", "−": "-", "∗": "*", "⊕": "\\oplus", "⊗": "\\otimes",
        "→": "\\to", "←": "\\leftarrow", "↔": "\\leftrightarrow", "⇒": "\\Rightarrow", "⇐": "\\Leftarrow", "⇔": "\\Leftrightarrow", "↦": "\\mapsto", "⟶": "\\longrightarrow",
        "∞": "\\infty", "∂": "\\partial", "∇": "\\nabla", "∀": "\\forall", "∃": "\\exists", "∄": "\\nexists", "¬": "\\neg", "∧": "\\wedge", "∨": "\\vee",
        "∈": "\\in", "∉": "\\notin", "∋": "\\ni", "⊂": "\\subset", "⊃": "\\supset", "⊆": "\\subseteq", "⊇": "\\supseteq", "∪": "\\cup", "∩": "\\cap", "∅": "\\emptyset", "∖": "\\setminus",
        "…": "\\ldots", "⋯": "\\cdots", "⋮": "\\vdots", "⋱": "\\ddots", "′": "'", "″": "''", "‴": "'''", "°": "^\\circ", "ℏ": "\\hbar", "ℓ": "\\ell", "ℜ": "\\Re", "ℑ": "\\Im",
        "ℝ": "\\mathbb{R}", "ℕ": "\\mathbb{N}", "ℤ": "\\mathbb{Z}", "ℚ": "\\mathbb{Q}", "ℂ": "\\mathbb{C}", "⟨": "\\langle", "⟩": "\\rangle", "〈": "\\langle", "〉": "\\rangle",
        "⌊": "\\lfloor", "⌋": "\\rfloor", "⌈": "\\lceil", "⌉": "\\rceil", "∣": "\\mid", "‖": "\\|", "⊥": "\\perp", "∥": "\\parallel", "∠": "\\angle", "△": "\\triangle",
        "{": "\\{", "}": "\\}", "#": "\\#", "%": "\\%", "&": "\\&", "$": "\\$", "_": "\\_", "~": "\\sim", "\\": "\\backslash",
        "\u{2061}": "", "\u{2062}": "", "\u{2063}": "", "\u{2064}": "",
    ]) { a, _ in a }

    static let functions: Set<String> = ["sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan", "sinh", "cosh", "tanh", "coth", "log", "ln", "lg", "exp", "lim", "liminf", "limsup", "max", "min", "sup", "inf", "det", "dim", "ker", "deg", "gcd", "arg", "hom", "Pr"]
    static let big: Set<String> = ["\\sum", "\\prod", "\\coprod", "\\int", "\\iint", "\\iiint", "\\oint", "\\bigcup", "\\bigcap", "\\lim", "\\max", "\\min", "\\sup", "\\inf", "\\liminf", "\\limsup"]
    static let accents: [String: String] = ["^": "\\hat", "ˆ": "\\hat", "\u{0302}": "\\hat", "¯": "\\overline", "‾": "\\overline", "_": "\\overline", "\u{0305}": "\\overline", "→": "\\vec", "\u{20D7}": "\\vec", "~": "\\tilde", "˜": "\\tilde", "\u{0303}": "\\tilde", "˙": "\\dot", "\u{0307}": "\\dot", "¨": "\\ddot", "\u{0308}": "\\ddot", "⏞": "\\overbrace", "︷": "\\overbrace"]
    static let underAccents: [String: String] = ["_": "\\underline", "¯": "\\underline", "‾": "\\underline", "\u{0332}": "\\underline", "⏟": "\\underbrace", "︸": "\\underbrace"]

    static func stripDelimiters(_ s: String) -> String {
        JSRegex.replace(s, #"^\$\$([\s\S]*)\$\$$|^\$([\s\S]*)\$$|^\\\(([\s\S]*)\\\)$|^\\\[([\s\S]*)\\\]$"#, global: false) { g in
            (g[1] ?? g[2] ?? g[3] ?? g[4] ?? "").jsTrim
        }
    }

    static func texText(_ s: String) -> String {
        JSRegex.replace(s, #"[\\{}$&#^_%~]"#) { g in
            switch g[0]! { case "\\": "\\textbackslash{}"; case "~": "\\textasciitilde{}"; case "^": "\\textasciicircum{}"; default: "\\" + g[0]! }
        }
    }

    /// Per UTF-16-safe code point, as `[...s]` iterates.
    static func symbols(_ s: String) -> String { s.unicodeScalars.map { symbolTable[String($0)] ?? String($0) }.joined() }

    static func identifier(_ raw: String) -> String {
        let s = raw.jsTrim
        if s.isEmpty { return "" }
        if functions.contains(s) { return "\\\(s)" }
        if s.unicodeScalars.count == 1 { return symbols(s) }
        return JSRegex.test(s, "^[A-Za-z]+$") ? "\\mathrm{\(s)}" : symbols(s)
    }

    static func op(_ raw: String) -> String {
        let s = raw.jsTrim
        return functions.contains(s) ? "\\\(s)" : symbols(s)
    }

    static func group(_ s: String) -> String { "{\(s)}" }

    static func row(_ children: [MathNode]) throws -> String {
        var out = ""
        for c in children {
            let piece = try convert(c)
            if piece.isEmpty { continue }
            out += JSRegex.test(out, #"\\[A-Za-z]+$"#) && JSRegex.test(piece, "^[A-Za-z]") ? " \(piece)" : piece
        }
        return out
    }

    static func arity(_ n: MathNode, _ count: Int) throws -> [MathNode] {
        let kids = n.elements
        guard kids.count == count else { throw Unsupported() }
        return kids
    }

    static func convert(_ n: MathNode) throws -> String {
        switch n.name {
        case "math", "mrow", "mstyle", "mpadded", "merror":
            return try row(n.elements)
        case "maction":
            return try convert(n.elements.first ?? .element(name: "mrow", attrs: [], children: []))
        case "semantics":
            if let tex = n.elements.first(where: { $0.name == "annotation" && JSRegex.test($0.attr("encoding") ?? "", "^(application/x-tex|application/x-latex|text/x-tex|tex|latex)$", .caseInsensitive) }) {
                return stripDelimiters(tex.textOf.jsTrim)
            }
            if let first = n.elements.first(where: { $0.name != "annotation" && $0.name != "annotation-xml" }) { return try convert(first) }
            return ""
        case "annotation", "annotation-xml", "none", "mprescripts":
            return ""
        case "mi": return identifier(n.textOf)
        case "mn": return n.textOf.jsTrim
        case "mo": return op(n.textOf)
        case "mtext":
            let t = n.textOf
            return !t.jsTrim.isEmpty ? "\\text{\(texText(t))}" : t.isEmpty ? "" : "\\ "
        case "ms": return "\\text{\"\(texText(n.textOf))\"}"
        case "mspace": return "\\,"
        case "mphantom": return "\\phantom{\(try row(n.elements))}"
        case "msup":
            let k = try arity(n, 2)
            return "\(group(try convert(k[0])))^\(group(try convert(k[1])))"
        case "msub":
            let k = try arity(n, 2)
            return "\(group(try convert(k[0])))_\(group(try convert(k[1])))"
        case "msubsup":
            let k = try arity(n, 3)
            return "\(group(try convert(k[0])))_\(group(try convert(k[1])))^\(group(try convert(k[2])))"
        case "mfrac":
            let k = try arity(n, 2)
            let a = try convert(k[0]), b = try convert(k[1])
            return JSRegex.test(n.attr("linethickness") ?? "", #"^0(\D|$)"#) ? "\\genfrac{}{}{0pt}{}{\(a)}{\(b)}" : "\\frac{\(a)}{\(b)}"
        case "msqrt": return "\\sqrt{\(try row(n.elements))}"
        case "mroot":
            let k = try arity(n, 2)
            return "\\sqrt[\(try convert(k[1]))]{\(try convert(k[0]))}"
        case "mover", "munder", "munderover":
            let kids = try arity(n, n.name == "munderover" ? 3 : 2)
            let base = try convert(kids[0])
            if n.name == "mover" {
                let mark = kids[1].textOf.jsTrim
                if kids[1].name == "mo", let a = accents[mark] { return "\(a){\(base)}" }
                return big.contains(base) ? "\(base)^\(group(try convert(kids[1])))" : "\\overset{\(try convert(kids[1]))}{\(base)}"
            }
            if n.name == "munder" {
                let mark = kids[1].textOf.jsTrim
                if kids[1].name == "mo", let a = underAccents[mark] { return "\(a){\(base)}" }
                return big.contains(base) ? "\(base)_\(group(try convert(kids[1])))" : "\\underset{\(try convert(kids[1]))}{\(base)}"
            }
            return big.contains(base) ? "\(base)_\(group(try convert(kids[1])))^\(group(try convert(kids[2])))"
                : "\\overset{\(try convert(kids[2]))}{\\underset{\(try convert(kids[1]))}{\(base)}}"
        case "mmultiscripts":
            let kids = n.elements
            guard !kids.isEmpty else { throw Unsupported() }
            let pre = kids.firstIndex { $0.name == "mprescripts" }
            let post = Array(kids[1..<(pre ?? kids.count)])
            let before = pre.map { Array(kids[($0 + 1)...]) } ?? []
            func scripts(_ list: [MathNode]) throws -> String {
                var s = ""
                var i = 0
                while i + 1 < list.count { s += "_\(group(try convert(list[i])))^\(group(try convert(list[i + 1])))"; i += 2 }
                return s
            }
            return "\(before.isEmpty ? "" : "{}\(try scripts(before))")\(group(try convert(kids[0])))\(try scripts(post))"
        case "mfenced":
            let open = n.attr("open") ?? "(", close = n.attr("close") ?? ")"
            let seps = Array(JSRegex.replace(n.attr("separators") ?? ",", #"\s"#, with: "").utf16)
            let kids = try n.elements.map(convert)
            let body = kids.enumerated().map { i, k -> String in
                guard i > 0, !seps.isEmpty else { return k }
                return String(utf16CodeUnits: [seps[min(i - 1, seps.count - 1)]], count: 1) + k
            }.joined()
            return "\(symbols(open))\(body)\(symbols(close))"
        case "menclose":
            let body = try row(n.elements)
            let notation = n.attr("notation") ?? "longdiv"
            if JSRegex.test(notation, "box|roundedbox") { return "\\boxed{\(body)}" }
            if JSRegex.test(notation, "updiagonalstrike|downdiagonalstrike|horizontalstrike") { return "\\cancel{\(body)}" }
            if JSRegex.test(notation, "top") { return "\\overline{\(body)}" }
            if JSRegex.test(notation, "bottom") { return "\\underline{\(body)}" }
            return body
        case "mtable":
            let rows = try n.elements.map { r -> String in
                guard r.name == "mtr" || r.name == "mlabeledtr" else { throw Unsupported() }
                let cells = Array(r.elements.dropFirst(r.name == "mlabeledtr" ? 1 : 0))
                return try cells.map { $0.name == "mtd" ? try row($0.elements) : try convert($0) }.joined(separator: " & ")
            }
            return "\\begin{matrix}\(rows.joined(separator: " \\\\ "))\\end{matrix}"
        default:
            throw Unsupported()
        }
    }

    /// `mathmlToLatex`: a `<math>` element as LaTeX on one line, or nil when it can't be converted.
    public static func toLatex(_ math: MathNode) -> String? {
        guard let latex = try? convert(math) else { return nil }
        let s = JSRegex.replace(latex, #"\s+"#, with: " ").jsTrim
        return s.isEmpty ? nil : s
    }

    /// `mathFallback`: readable text for an equation that couldn't be converted.
    public static func fallback(_ math: MathNode) -> String {
        if let alt = math.attr("alttext")?.jsTrim, !alt.isEmpty { return alt }
        func strip(_ n: MathNode) -> String {
            switch n {
            case .text(let s): return s
            case .element(let name, _, let children):
                if name == "annotation" || name == "annotation-xml" { return "" }
                return children.map(strip).joined(separator: name == "mrow" || name == "math" ? "" : " ")
            }
        }
        return JSRegex.replace(strip(math), #"\s+"#, with: " ").jsTrim
    }
}
