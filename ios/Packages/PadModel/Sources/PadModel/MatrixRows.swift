import Foundation

/// Matrices with stacked fractions in them, whose rows are set further apart than plain numbers' (src/lib/tex.ts),
/// so their pages' layout has a revision of its own. Port of src/lib/matrix-rows.ts, held to it by Golden/layout.json.
public enum MatrixRows {
    /// Whether any of a page's words have a matrix or array with a fraction in it.
    public static func hasFraction(_ value: JSONValue?) -> Bool {
        switch value {
        case .string(let s)?: return hasFraction(s)
        case .array(let a)?: return a.contains { hasFraction($0) }
        case .object(let o)?: return o.values.contains { hasFraction($0) }
        default: return false
        }
    }

    public static func hasFraction(_ text: String) -> Bool {
        var text = text
        // Bytes: a lesson's pictures are in its text, megabytes of them.
        return text.withUTF8 { scan($0) }
    }

    private static func scan(_ t: UnsafeBufferPointer<UInt8>) -> Bool {
        func find(_ what: StaticString, from: Int, to: Int? = nil) -> Int? {
            let end = to ?? t.count
            guard from < end, let base = t.baseAddress,
                  let hit = memmem(base + from, end - from, what.utf8Start, what.utf8CodeUnitCount) else { return nil }
            return UnsafePointer(hit.assumingMemoryBound(to: UInt8.self)) - base
        }
        var from = 0
        while let at = find("\\begin{", from: from) {
            from = at + 1
            let name = at + 7
            guard let close = find("}", from: name) else { return false }
            guard isMatrix(t[name..<min(close, name + 24)]) else { continue }
            let end = find("\\end{", from: close) ?? t.count
            for frac: StaticString in ["\\frac", "\\dfrac", "\\tfrac"] where find(frac, from: close, to: end) != nil { return true }
        }
        return false
    }

    /// `[a-zA-Z]*matrix\*?` or `array`.
    private static func isMatrix(_ name: Slice<UnsafeBufferPointer<UInt8>>) -> Bool {
        var s = String(decoding: name, as: UTF8.self)
        if s == "array" { return true }
        if s.hasSuffix("*") { s.removeLast() }
        return s.hasSuffix("matrix") && s.utf8.allSatisfy { (65...90).contains($0) || (97...122).contains($0) }
    }
}
