import SwiftUI
import UIKit

/// A printed page laid out natively (plan D1, the fallback): for a page that has no canonical
/// artifact yet (made on this iPad, or not yet seen by the Mac app). It draws the section's header
/// and blocks with the flow renderer at the page's width, as a vector PDF with its geometry, the same
/// shape as any other artifact, so the editor draws it with the same tiles. If someone writes on the
/// page before an artifact exists, this layout becomes it (PrintedContent.adopt).
///
/// The web's look, not its exact lines: an artifact from the Mac replaces this the moment one exists
/// and the page has no ink, so a difference here never moves ink. An HTML page is laid out by
/// PageMaker, with its skeleton (PageSkeleton) shown meanwhile; only when that fails or takes too long
/// do its words show here, plainly, in the column they'll have.
@MainActor
enum NativePageLayout {
    static let producer = "native-ios:1"
    /// Which layout of a page this is. An HTML page's words once ran the whole page's width (1).
    static func producer(of section: Entity) -> String { PrintedContent.makesHere(section) ? "native-ios:2" : producer }
    private static let width: CGFloat = 1376
    private static let padX: CGFloat = 56, padTop: CGFloat = 32, padBottom: CGFloat = 24
    private static let prose: CGFloat = 20

    struct Made {
        let pdf: Data
        let geometry: ArtifactGeometry
    }

    /// One block's view and the reveal chip it carries, if any.
    private struct Piece {
        let view: AnyView
        let chip: String?
        let index: Int
    }

    static func make(_ section: Entity, index: Int) -> Made? {
        let d = section.data
        let margin = d["margin"]
        let marginW = margin.map { (width * CGFloat($0["width"]?.double ?? 0.3)).rounded() } ?? 0
        let left = margin?["side"]?.string == "left" ? marginW : 0
        let html = PrintedContent.makesHere(section)
        let columnW = (html ? CGFloat(FoldSheet.column(of: d)) : width - marginW) - padX * 2
        var pieces: [Piece] = []
        if let header = header(d, index: index) { pieces.append(Piece(view: header, chip: nil, index: -1)) }
        if let html = d["html"]?["body"]?.string {
            pieces.append(Piece(view: AnyView(htmlText(html)), chip: nil, index: 0))
        } else {
            for (i, b) in (d["blocks"]?.array ?? []).enumerated() {
                let (view, chip) = block(b)
                pieces.append(Piece(view: view, chip: chip, index: i))
            }
        }
        // Measure, then draw each piece into one PDF page.
        var placed: [(piece: Piece, y: CGFloat, size: CGSize)] = []
        var y = padTop
        for p in pieces {
            let r = ImageRenderer(content: p.view.frame(width: columnW, alignment: .leading).environment(\.colorScheme, .light).environment(\.dynamicTypeSize, .large))
            var size = CGSize.zero
            r.render { s, _ in size = s }
            placed.append((p, y, size))
            y += size.height
        }
        let contentHeight = y + padBottom
        var prompts: CGFloat = 0
        var marginView: AnyView?
        if let margin {
            let list = (margin["prompts"]?.array ?? []).compactMap(\.string)
            let v = AnyView(VStack(alignment: .leading, spacing: 96) {
                Text("YOUR NOTES").font(.system(size: 12, weight: .semibold)).foregroundStyle(Color(white: 0.6))
                ForEach(Array(list.enumerated()), id: \.offset) { _, p in RichText(markdown: "✎ " + p, fontSize: 15).italic().foregroundStyle(Color(white: 0.45)) }
            }.padding(.horizontal, 16).padding(.top, 32).frame(width: marginW, alignment: .leading))
            let r = ImageRenderer(content: v.environment(\.dynamicTypeSize, .large))
            r.render { s, _ in prompts = s.height }
            marginView = v
        }
        let height = ceil(max(contentHeight, prompts, 1))
        var box = CGRect(x: 0, y: 0, width: width, height: height)
        let data = NSMutableData()
        guard let consumer = CGDataConsumer(data: data as CFMutableData), let pdf = CGContext(consumer: consumer, mediaBox: &box, nil) else { return nil }
        pdf.beginPDFPage(nil)
        func draw(_ view: AnyView, x: CGFloat, top: CGFloat, w: CGFloat) {
            // The default text size, whatever this device's Dynamic Type: a page's layout is the same
            // everywhere, or ink would move (plan §6).
            let r = ImageRenderer(content: view.frame(width: w, alignment: .leading).environment(\.colorScheme, .light).environment(\.dynamicTypeSize, .large))
            r.render { s, render in
                pdf.saveGState()
                // CoreGraphics is y-up from the bottom; the page is laid out from the top.
                pdf.translateBy(x: x, y: height - top - s.height)
                render(pdf)
                pdf.restoreGState()
            }
        }
        for p in placed { draw(p.piece.view, x: left + padX, top: p.y, w: columnW) }
        if let marginView {
            let x = margin?["side"]?.string == "left" ? 0 : width - marginW
            draw(marginView, x: x, top: 0, w: marginW)
            // The ruled column's edge, dashed, as on the web.
            pdf.setStrokeColor(UIColor(white: 0.8, alpha: 1).cgColor)
            pdf.setLineDash(phase: 0, lengths: [4, 4])
            let edge = margin?["side"]?.string == "left" ? marginW : width - marginW
            pdf.move(to: CGPoint(x: edge, y: 0)); pdf.addLine(to: CGPoint(x: edge, y: height)); pdf.strokePath()
        }
        pdf.endPDFPage()
        pdf.closePDF()

        var actions: [ArtifactGeometry.Action] = []
        var blocks: [ArtifactGeometry.Block] = []
        for (p, top, size) in placed where p.index >= 0 {
            blocks.append(.init(i: p.index, y: top, h: size.height))
            if let chip = p.chip {
                // The chip leads its block's first line (chipView below).
                let w = (chip as NSString).size(withAttributes: [.font: UIFont.systemFont(ofSize: 13, weight: .medium)]).width + 22
                actions.append(.init(kind: "reveal", x: left + padX, y: top, w: w, h: 24,
                                     data: .object(["block": .int(Int64(p.index)), "n": .int(0), "label": .string(chip.replacingOccurrences(of: "Show ", with: ""))])))
            }
        }
        // Text for search and the AI: each block's words over its box (lines aren't known natively).
        let source = d["blocks"]?.array ?? []
        var text: [ArtifactGeometry.TextRun] = []
        for (p, top, size) in placed {
            let words: String
            if p.index < 0 { words = d["title"]?.string ?? "" }
            else if let html = d["html"]?["body"]?.string { words = html.replacingOccurrences(of: "<[^>]+>", with: " ", options: .regularExpression) }
            else if source.indices.contains(p.index) { words = AskBundles.studyBlockMarkdown(source[p.index], answers: false) ?? source[p.index]["text"]?.string ?? "" }
            else { words = "" }
            let t = words.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
            if !t.isEmpty { text.append(.init(x: left + padX, y: top, w: size.width, h: size.height, t: String(t.prefix(4000)))) }
        }
        let geometry = ArtifactGeometry(producer: producer(of: section), width: width, contentHeight: contentHeight, snapshotHeight: height, blocks: blocks, actions: actions, text: text)
        return Made(pdf: data as Data, geometry: geometry)
    }

    // MARK: Pieces

    private static func header(_ d: JSONValue, index: Int) -> AnyView? {
        guard d["pdf"] == nil || d["pdf"] == .null else { return nil }
        let title = d["title"]?.string
        let kind = d["kind"]?.string
        let marks = d["marks"]?.double, minutes = d["timeLimitMinutes"]?.double
        let objectives = (d["objectives"]?.array ?? []).compactMap(\.string)
        let sources = d["sources"]?.array ?? []
        guard title != nil || kind != nil || marks != nil || minutes != nil || !objectives.isEmpty || !sources.isEmpty else { return nil }
        return AnyView(VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                Text(title ?? "Section \(index + 1)").font(.system(size: 15, weight: .semibold)).foregroundStyle(Color(red: 0.12, green: 0.16, blue: 0.23))
                if let kind { Text(kind.replacingOccurrences(of: "-", with: " ").capitalized).font(.system(size: 12, weight: .medium)).padding(.horizontal, 6).padding(.vertical, 2).background(Color(white: 0.94), in: .rect(cornerRadius: 4)) }
                if let marks { Text("[\(Int(marks)) marks]").font(.system(size: 14)) }
                if let minutes { Text("\(Int(minutes)) min").font(.system(size: 14)) }
            }
            ForEach(Array(sources.enumerated()), id: \.offset) { _, s in
                Text("Source: \(s["name"]?.string ?? "Lecture PDF")").font(.system(size: 12)).foregroundStyle(.secondary)
            }
            ForEach(Array(objectives.enumerated()), id: \.offset) { _, o in RichText(markdown: "◎ " + o, fontSize: 14) }
            Divider().padding(.top, 6)
        }.foregroundStyle(Color(white: 0.45)).padding(.bottom, 12))
    }

    private static func chipView(_ label: String) -> some View {
        Text(label).font(.system(size: 13, weight: .medium)).foregroundStyle(Color(white: 0.45))
            .padding(.horizontal, 10).padding(.vertical, 3)
            .overlay(Capsule().stroke(Color(white: 0.8)))
    }

    private static func lines(_ height: CGFloat) -> some View {
        Canvas { ctx, size in
            var y: CGFloat = 40
            while y < size.height {
                ctx.stroke(Path { $0.move(to: CGPoint(x: 0, y: y)); $0.addLine(to: CGPoint(x: size.width, y: y)) }, with: .color(Color(white: 0.85)), lineWidth: 1)
                y += 40
            }
        }.frame(height: height)
    }

    private static func space(_ v: JSONValue?, _ fallback: CGFloat) -> CGFloat {
        if let n = v?.double { return n }
        switch v?.string { case "xs": return 120; case "s": return 240; case "m", "md": return 420; case "l": return 640; case "xl": return 900; default: return fallback }
    }

    private static func md(_ text: String, size: CGFloat = prose) -> AnyView { AnyView(RichText(markdown: text, fontSize: size).foregroundStyle(Color(red: 0.12, green: 0.16, blue: 0.23))) }

    /// A block's view and its reveal chip's label (the chip leads the block).
    private static func block(_ b: JSONValue) -> (AnyView, String?) {
        let s = { (k: String) in b[k]?.string }
        switch s("type") {
        case "markdown": return (AnyView(md(s("text") ?? "").padding(.vertical, 6)), nil)
        case "code":
            return (AnyView(Text(s("code") ?? "").font(.system(size: 15, design: .monospaced)).padding(14).frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(white: 0.96), in: .rect(cornerRadius: 8)).padding(.vertical, 12)), nil)
        case "image":
            let w = CGFloat(b["width"]?.double ?? 0.6)
            if let src = s("src"), let comma = src.firstIndex(of: ","), src.hasPrefix("data:"), let data = Data(base64Encoded: String(src[src.index(after: comma)...])), let image = UIImage(data: data) {
                return (AnyView(VStack(alignment: .leading) {
                    Image(uiImage: image).resizable().scaledToFit().containerRelativeFrame(.horizontal) { l, _ in l * w }
                    if let c = s("caption") { Text(c).font(.system(size: 14)).foregroundStyle(.secondary) }
                }.padding(.vertical, 12)), nil)
            }
            return (AnyView(Text(s("alt") ?? "Picture").font(.system(size: 14)).foregroundStyle(.secondary).padding(.vertical, 12)), nil)
        case "space": return (AnyView(Color.clear.frame(height: space(b["size"], 240))), nil)
        case "divider": return (AnyView(Divider().padding(.vertical, 16)), nil)
        case "callout":
            return (AnyView(VStack(alignment: .leading, spacing: 4) {
                if let t = s("title") { Text(t).font(.system(size: 17, weight: .semibold)) }
                md(s("text") ?? "", size: 18)
            }.padding(.horizontal, 16).padding(.vertical, 8).frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(red: 0.94, green: 0.97, blue: 1), in: .rect(cornerRadius: 8)).padding(.vertical, 12)), nil)
        case "steps":
            let steps = b["steps"]?.array ?? []
            let blank = b["blankWhy"]?.bool == true
            let chip = blank && steps.contains { $0["why"]?.string != nil } ? "Show reasons" : nil
            return (AnyView(VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    if let chip { chipView(chip) }
                    if let t = s("title") { Text(t.uppercased()).font(.system(size: 15, weight: .semibold)).foregroundStyle(Color(white: 0.45)) }
                }
                if let p = s("problem") { md(p) }
                ForEach(Array(steps.enumerated()), id: \.offset) { i, st in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 10) { Text("\(i + 1)").font(.system(size: 14, weight: .bold)); md(st["text"]?.string ?? "") }
                        if blank { HStack { Text("why?").italic().foregroundStyle(.secondary); lines(44) } }
                        else if let why = st["why"]?.string { md(why, size: 17).foregroundStyle(.blue) }
                    }
                }
                if let r = s("result") { md("**Result:** " + r) }
            }.padding(.vertical, 12)), chip)
        case "glossary":
            let hide = b["hideDefinitions"]?.bool == true
            return (AnyView(VStack(alignment: .leading, spacing: 6) {
                HStack(spacing: 8) {
                    if hide { chipView("Show definitions") }
                    Text((s("title") ?? "Glossary").uppercased()).font(.system(size: 15, weight: .semibold)).foregroundStyle(Color(white: 0.45))
                }
                ForEach(Array((b["terms"]?.array ?? []).enumerated()), id: \.offset) { _, t in
                    HStack(alignment: .top, spacing: 16) {
                        md("**\(t["term"]?.string ?? "")**").frame(width: 260, alignment: .leading)
                        if hide { lines(44) } else { md(t["definition"]?.string ?? "") }
                    }
                }
            }.padding(.vertical, 12)), hide ? "Show definitions" : nil)
        case "cloze":
            let parts = AskBundles.clozeParts(s("text") ?? "")
            let text = parts.map { $0.blank ? String(repeating: "\u{2007}", count: max(5, $0.text.count)) : $0.text }.joined()
            let answers = parts.filter { $0.blank }.count
            let chip = answers == 1 ? "Show answer" : "Show answers"
            return (AnyView(VStack(alignment: .leading, spacing: 4) {
                chipView(chip)
                md(text)
                if let hint = s("hint") { Text("Hint: \(hint)").italic().font(.system(size: 15)).foregroundStyle(.secondary) }
            }.padding(.vertical, 12)), chip)
        case "recall":
            let items = b["items"]?.array ?? []
            let chip = items.contains { $0["a"]?.string != nil } ? "Show answer" : nil
            return (AnyView(VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    if let chip { chipView(chip) }
                    if let t = s("title") { Text(t.uppercased()).font(.system(size: 15, weight: .semibold)).foregroundStyle(Color(white: 0.45)) }
                }
                ForEach(Array(items.enumerated()), id: \.offset) { i, it in
                    VStack(alignment: .leading) {
                        HStack(alignment: .firstTextBaseline) { Text("\(i + 1).").bold().foregroundStyle(.secondary); md(it["q"]?.string ?? "") }
                        Color.clear.frame(height: space(it["space"], 240))
                    }
                }
            }.padding(.vertical, 12)), chip)
        case "rewrite":
            return (AnyView(VStack(alignment: .leading, spacing: 6) {
                if let p = s("prompt") { Text(p).font(.system(size: 15, weight: .semibold)).foregroundStyle(.secondary) }
                md(s("text") ?? "")
                lines(space(b["space"], 240))
            }.padding(.vertical, 12)), nil)
        case "prompt":
            return (AnyView(VStack(alignment: .leading) { md("✎ " + (s("text") ?? "")); lines(space(b["space"], 240)) }.padding(.vertical, 12)), nil)
        case "checkpoint":
            return (AnyView(VStack(alignment: .leading, spacing: 6) {
                if let t = s("title") { Text(t.uppercased()).font(.system(size: 15, weight: .semibold)).foregroundStyle(Color(white: 0.45)) }
                ForEach(Array((b["items"]?.array ?? []).compactMap(\.string).enumerated()), id: \.offset) { _, it in md("☐ " + it) }
                Color.clear.frame(height: space(b["space"], 120))
            }.padding(.vertical, 12)), nil)
        case "conceptMap":
            let nodes = (b["nodes"]?.array ?? [])
            let label = Dictionary(nodes.compactMap { n in n["id"]?.string.map { ($0, n["label"]?.string ?? $0) } }, uniquingKeysWith: { a, _ in a })
            let links = (b["links"]?.array ?? []).map { "\(label[$0["from"]?.string ?? ""] ?? "?") → \(label[$0["to"]?.string ?? ""] ?? "?")" + ($0["label"]?.string.map { " (\($0))" } ?? "") }
            return (AnyView(VStack(alignment: .leading, spacing: 4) {
                Text((s("title") ?? "Concept map").uppercased()).font(.system(size: 15, weight: .semibold)).foregroundStyle(Color(white: 0.45))
                ForEach(Array(nodes.enumerated()), id: \.offset) { _, n in md("**\(n["label"]?.string ?? "")**" + (n["note"]?.string.map { ": \($0)" } ?? ""), size: 17) }
                ForEach(Array(links.enumerated()), id: \.offset) { _, l in md(l, size: 16) }
            }.padding(12).overlay(RoundedRectangle(cornerRadius: 8).stroke(Color(white: 0.85))).padding(.vertical, 12)), nil)
        default:
            return (AnyView(EmptyView()), nil)
        }
    }

    /// An HTML page's text, plainly, when its layout is long in coming.
    private static func htmlText(_ html: String) -> some View {
        var text = html.replacingOccurrences(of: "<(script|style)[^>]*>[\\s\\S]*?</\\1>", with: "", options: .regularExpression)
        text = text.replacingOccurrences(of: "</(p|div|h[1-6]|li|section|blockquote)>|<br\\s*/?>", with: "\n\n", options: .regularExpression)
        text = text.replacingOccurrences(of: "<[^>]+>", with: "", options: .regularExpression)
        for (e, c) in [("&amp;", "&"), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&nbsp;", " ")] { text = text.replacingOccurrences(of: e, with: c) }
        text = text.replacingOccurrences(of: "\n{3,}", with: "\n\n", options: .regularExpression).trimmingCharacters(in: .whitespacesAndNewlines)
        return VStack(alignment: .leading, spacing: 12) {
            Text("This page is still being laid out. Its words meanwhile:")
                .font(.system(size: 14)).foregroundStyle(.secondary)
            RichText(markdown: text, fontSize: 18)
        }
    }
}
