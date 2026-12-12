import XCTest
@testable import padSync

/// The D3 audit (plan 0.9): every LaTeX expression of the corpus (Fixtures/latex-corpus.json, the
/// repo's fixtures plus typical course maths) through the pinned SwiftMath, as the flow renderer and
/// the native page layout use it. Writes what fails, and the sizes, to the test's temporary folder
/// (the path is printed) for docs/native-app-plan-baselines.md.
final class MathAuditTests: XCTestCase {
    private func corpus() throws -> [String] {
        let url = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "latex-corpus", withExtension: "json"))
        let json = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
        return try XCTUnwrap(json?["expressions"] as? [String])
    }

    @MainActor
    func testEveryExpressionTypesets() throws {
        let all = try corpus()
        var failed: [String] = []
        var widest: CGFloat = 0
        for latex in all {
            guard let r = MathTypesetter.render(latex, fontSize: 18, color: .black, display: true, dark: false) else { failed.append(latex); continue }
            XCTAssertGreaterThanOrEqual(r.image.size.width, 0, latex)
            widest = max(widest, r.image.size.width)
        }
        let report: [String: Any] = ["total": all.count, "failed": failed.count, "failures": failed, "widestPt": widest]
        let out = FileManager.default.temporaryDirectory.appendingPathComponent("math-audit-\(UUID().uuidString).json")
        try JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]).write(to: out)
        print("MathAudit: \(all.count - failed.count)/\(all.count) typeset; failed: \(failed) — \(out.path)")
        // Unsupported maths falls back to an artifact made where it renders (the Mac); the audit
        // fails only if SwiftMath stops covering the bulk of course maths.
        XCTAssertLessThanOrEqual(Double(failed.count) / Double(all.count), 0.05, "failed: \(failed)")
    }

    /// SwiftMath's global font state races when typeset from several threads at once (seen under
    /// Thread Sanitizer, 2026-12-08: a data race in SwiftMath's isIos6Supported and font setup), so
    /// all typesetting goes through MathTypesetter, which is main-actor isolated: one thread, ever.
    /// This only checks that rule holds at compile time (calling it off the main actor won't build).
    @MainActor
    func testTypesettingStaysOnOneActor() {
        XCTAssertNotNil(MathTypesetter.render("x^2", fontSize: 17, color: .black, display: false, dark: false))
    }
}
