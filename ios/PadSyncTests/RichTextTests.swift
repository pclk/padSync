import Foundation
import Testing
import UIKit
@testable import padSync

/// The flow renderer (Render/RichText.swift): the Markdown dialect's blocks, inline maths and
/// colour spans, and maths typeset by SwiftMath, colour macros included.
@MainActor
struct RichTextTests {
    @Test func parsesTheBlocks() {
        let blocks = MarkdownParser.blocks("# Title\n\nSome *text* with $x^2$.\n\n$$\\int_0^1 x\\,dx$$\n\n- one\n- two\n\n:::tip Remember\nIt **links** five.\n:::\n\n```\ncode\n```\n\n> quoted")
        #expect(blocks == [
            .heading(1, "Title"), .paragraph("Some *text* with $x^2$."), .math("\\int_0^1 x\\,dx"),
            .list(ordered: false, items: ["one", "two"]),
            .callout(kind: "tip", title: "Remember", body: [.paragraph("It **links** five.")]),
            .code("code"), .quote("quoted"),
        ])
        #expect(MarkdownParser.blocks(":::warn\nCareful\n:::") == [.callout(kind: "warn", title: "Watch out", body: [.paragraph("Careful")])])
    }

    @Test func splitsInlineMathsColourAndBlanks() {
        let pieces = InlineText.pieces("a $x$ b \\(y\\) [red words]{.red} \\$5 \(Cards.blank(0))")
        let shape = pieces.map { p -> String in
            switch p {
            case .text(let t): "t:\(t)"
            case .math(let m): "m:\(m)"
            case .color(let t, let c): "c:\(t)/\(c.rawValue)"
            case .blank(let n): "b:\(n)"
            }
        }
        #expect(shape == ["t:a ", "m:x", "t: b ", "m:y", "t: ", "c:red words/red", "t: $5 ", "b:0"])
    }

    @Test func typesetsMathsWithColourMacros() throws {
        #expect(MathTypesetter.translate("\\red{x} + \\blue{y}", dark: false) == "\\color{#d92d20}{x} + \\color{#1c7ed6}{y}")
        let r = try #require(MathTypesetter.render("\\frac{a}{b} + \\red{e^{i\\pi}}", fontSize: 18, color: .label, display: true, dark: false))
        #expect(r.image.size.width > 20 && r.image.size.height > 18 && r.descent > 0)
        let inline = try #require(MathTypesetter.render("a \\sim a", fontSize: 17, color: .label, display: false, dark: false))
        #expect(inline.descent >= 0 && inline.descent < inline.image.size.height, "\(inline.descent) \(inline.image.size)")
    }
}
