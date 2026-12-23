import Foundation
import Testing
@testable import PadModel

/// What the iPad's card over a page's drop-down shows, read from the page's own HTML.
struct PageFoldTests {
    private let page = #"""
    <section data-concept="C1.1"><h2>Vectors</h2>
    <details class="src"><summary>Slide · Week 1, p. 5</summary><figure class="fig"><img src="data:image/webp;base64,AAAA" alt="Slide 5"><figcaption>Week 1, p. 5</figcaption></figure></details>
    <aside class="book"><p class="label">Practice</p><p class="qtitle">Adding vectors</p><img src="data:image/jpeg;base64,QQ==" alt="Exercise 3">
    <details class="solution"><summary>Answers</summary><img src="data:image/jpeg;base64,Qg==" alt="Answers to 3"><p class="cite">Book, p. 700</p></details></aside>
    <details class="more"><summary>More from your sources (2)</summary>
      <p>A <b>unit vector</b> has \(\|\mathbf v\| = 1\), so 2 * 3 &lt; 7 &amp; it costs $5.</p>
      <p>Then \[\mathbf u\cdot\mathbf v = 0\] holds. <span class="refs">Week 1, p. 9</span></p>
      <ol><li>First, <i>draw</i> it</li><li>Then \[x = 1\]</li></ol>
      <table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>
      <details class="solution"><summary>Solution</summary><p>Use \(\cos\theta\).</p></details>
      <p>After it.</p>
    </details></section>
    """#

    @Test func aSlideBehindItsSentenceIsAPicture() {
        let fold = PageFold.read(body: page, at: 0)
        #expect(fold?.title == "Slide · Week 1, p. 5")
        #expect(fold?.pieces == [.picture(src: "data:image/webp;base64,AAAA", alt: "Slide 5"), .text("*Week 1, p. 5*")])
        #expect((fold?.pictures ?? 0) > 0)
    }

    @Test func theBooksAnswersAreItsOwn() {
        #expect(PageFold.read(body: page, at: 1) == PageFold(title: "Answers", pieces: [.picture(src: "data:image/jpeg;base64,Qg==", alt: "Answers to 3"), .text("*Book, p. 700*")]))
    }

    @Test func wordsKeepTheirMathsListsAndInnerDropDowns() throws {
        let fold = try #require(PageFold.read(body: page, at: 2))
        #expect(fold.title == "More from your sources (2)")
        guard case .text(let words)? = fold.pieces.first else { Issue.record("no text first"); return }
        #expect(words == #"""
        A **unit vector** has \(\|\mathbf v\| = 1\), so 2 \* 3 \< 7 & it costs \$5.

        Then

        \[\mathbf u\cdot\mathbf v = 0\]

        holds. — *Week 1, p. 9*

        1. First, *draw* it
        2. Then \(x = 1\)

        | a | b |
        |---|---|
        | 1 | 2 |
        """#)
        #expect(fold.pieces.dropFirst().first == .fold(PageFold(title: "Solution", pieces: [.text(#"Use \(\cos\theta\)."#)])))
        #expect(fold.pieces.last == .text("After it."))
        // The nested one is a drop-down of the page too, counted after the one it's in.
        #expect(PageFold.read(body: page, at: 3)?.title == "Solution")
        #expect(PageFold.read(body: page, at: 4) == nil)
        #expect(PageFold.read(body: page, at: -1) == nil)
    }

    @Test func mathsMarkedByThePageReadsAsMaths() {
        let html = #"<details><summary>Rule <span data-math="inline">x^2</span></summary><p>So <span data-math="inline">a_1*b</span> and <span data-math="display">y = 1</span></p><pre><code>a * b</code></pre></details>"#
        #expect(PageFold.read(body: html, at: 0) == PageFold(title: #"Rule \(x^2\)"#, pieces: [.text("So \\(a_1*b\\) and\n\n\\[y = 1\\]\n\n```\na * b\n```")]))
    }
}
