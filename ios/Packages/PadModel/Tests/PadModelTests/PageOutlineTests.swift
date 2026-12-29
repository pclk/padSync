import Foundation
import Testing
@testable import PadModel

/// The skeleton of a page of HTML: in its column, as tall as the page about, drop-downs closed.
@Suite struct PageOutlineTests {
    let css = "body { color: #111; font: 15px/1.55 ui-serif, Georgia, serif; }\nsection { padding: 20px 24px 28px; }"
    let long = String(repeating: "Some words of a lesson. ", count: 30)

    private func outline(_ body: String) -> PageOutline { PageOutline(body: "<section>\(body)</section>", css: css, column: 688) }

    @Test func staysInTheColumn() {
        let o = outline("<h2>Title</h2><p>\(long)</p><div class=\"problem\"><p>\(long)</p></div><ul><li>\(long)<li>Two</ul>")
        #expect(o.pieces.allSatisfy { $0.x >= 64 && $0.x + $0.w <= 688 - 64 + 0.01 && $0.y + $0.h <= o.height })
        #expect(o.pieces.first?.kind == .heading)
        // A box holds its words.
        let box = o.pieces.first { $0.kind == .panel }!
        #expect(o.pieces.contains { $0.kind == .text && $0.y > box.y && $0.y + $0.h < box.y + box.h && $0.x > box.x })
    }

    @Test func moreWordsMakeItTaller() {
        let one = outline("<p>\(long)</p>"), two = outline("<p>\(long)</p><p>\(long)</p>")
        #expect(one.pieces.count > 5 && two.pieces.count == 2 * one.pieces.count)
        #expect(two.height > one.height)
        // The last line of a paragraph is the short one.
        #expect(one.pieces.last!.w < one.pieces[0].w)
    }

    @Test func aClosedDropDownIsItsLine() {
        let shut = outline("<details class=\"src\"><summary>Slide 3</summary><p>\(long)</p><details><summary>More</summary>\(long)</details><img src=\"x\"></details><p>After</p>")
        #expect(shut.pieces.map(\.kind) == [.panel, .text, .text])
        #expect(abs(shut.pieces[0].h - 44) < 0.1)
        // A page from before rows keeps its small lines.
        #expect(PageOutline(body: "<details><summary>Slide 3</summary></details>", css: css, column: 688, rows: false).pieces.map(\.kind) == [.text])
        #expect(shut == outline("<details class=\"src\"><summary>Slide 3</summary></details><p>After</p>"))
    }

    /// Its drop-downs in the page's order, and the shape of what one holds: what shows while that's on its way.
    @Test func aDropDownHoldsAShape() {
        let body = "<section><details class=\"src\"><summary>Slide 3</summary><p>\(long)</p><details><summary>More</summary><p>\(long)</p></details><p>Last</p></details><!-- <details><summary>no</summary> --><details open><summary>Out</summary><details><summary>In</summary>x</details></details><details class=\"src book-pages\"><summary>Pages</summary><figure><img width=\"300\" height=\"400\" src=\"a\"><figcaption>Page 1</figcaption></figure><figure><img width=\"300\" height=\"400\" src=\"b\"></figure><figure><img width=\"300\" height=\"400\" src=\"c\"></figure></details></section>"
        let folds = PageOutline.folds(in: body)
        #expect(folds.map(\.up) == [nil, 0, nil, nil, nil])
        #expect(folds.map(\.open) == [false, false, true, false, false])
        #expect(folds.map(\.wide) == [false, false, false, false, true])
        // From the start of its line and no wider, with the one inside it closed.
        let held = PageOutline(folds[0], of: body, css: css, width: 600)
        #expect(held.pieces.allSatisfy { $0.x >= 0 && $0.x + $0.w <= 600.01 && $0.y >= 0 && $0.y + $0.h <= held.height })
        #expect(held.pieces.filter { $0.kind == .panel }.count == 1 && held.pieces.last?.kind == .text)
        #expect(held.pieces.count > PageOutline(folds[1], of: body, css: css, width: 600).pieces.count)
        // A book's pages: two across the whole page, then the third.
        let wide = PageOutline(folds[4], of: body, css: css, width: 600)
        #expect(wide.pieces.map(\.kind) == [.picture, .picture, .picture])
        #expect(wide.pieces.map(\.x) == [38, 698, 38] && wide.pieces[2].y > wide.pieces[0].y + wide.pieces[0].h)
        for body in ["", "<details>", "<details><summary>", "</details></summary>", "<summary>a</summary>", "<details><summary>a</summary>"] {
            for fold in PageOutline.folds(in: body) { #expect(PageOutline(fold, of: body, width: 600).height > 0) }
        }
    }

    @Test func aPictureHasItsOwnSize() {
        var png: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0, 0, 0, 13] + Array("IHDR".utf8)
        png += [0, 0, 4, 0, 0, 0, 2, 0] + [UInt8](repeating: 0, count: 40)
        let o = outline("<figure><img alt=\"a > b\" src=\"data:image/png;base64,\(Data(png).base64EncodedString())\"></figure>")
        #expect(o.pieces.map(\.kind) == [.picture])
        #expect(o.pieces[0].w == 560 && o.pieces[0].h == 280)
        #expect(outline("<img width=\"100\" height=\"50\" src=\"https://a.b/c.png\">").pieces[0].h == 50)
        #expect(PictureHeader.size([0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xC0, 0, 17, 8, 0, 90, 0, 120, 3])! == (120, 90))
        #expect(PictureHeader.size(Array("RIFF....WEBPVP8X".utf8) + [10, 0, 0, 0, 0, 0, 0, 0, 0x1F, 3, 0, 0x57, 2, 0])! == (800, 600))
    }

    @Test func aFormulaTakesWhatItShows() {
        let plain = outline("<p>xx</p>"), tex = outline(#"<p>\(\mathbf{x}_{x}\)</p>"#)
        #expect(tex.pieces[0].w < plain.pieces[0].w * 2)
        #expect(outline(#"<p>\[\begin{bmatrix}1\\2\\3\end{bmatrix}\]</p>"#).height > outline(#"<p>\[1\]</p>"#).height)
    }

    /// What isn't a page still ends.
    @Test func takesAnything() {
        for body in ["", "<", "</", "<p", "<!-- never closed", "a < b & c", "<img src=\"data:image/png;base64,", "</section></section>", "<script>if (a < b) {}", "\\(x", "<svg viewBox=\"0 0 10 5\">", "<p =\"x\"", "é&nbsp;&#8203;"] {
            #expect(PageOutline(body: body, column: 757).height >= 56)
        }
        #expect(PageOutline(body: "<p>a</p>", column: 757).pieces.first?.x == 40)
    }
}
