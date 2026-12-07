import Foundation

// JavaScript's JSON.stringify and Number#toString, for files whose bytes count (a bundle's size is
// its files' JSON-escaped length, src/lib/bundle.ts fileBytes) and whose text the AI reads.

public enum JSJSON {
    /// `String(n)` for a finite double (ECMAScript Number::toString).
    public static func number(_ d: Double) -> String {
        if d.isNaN || d.isInfinite { return "null" }
        if d == 0 { return "0" }
        if d < 0 { return "-" + number(-d) }
        // Shortest round-trip digits and exponent from Swift's own formatting.
        let s = "\(d)"
        var mantissa = s
        var exp = 0
        if let e = s.firstIndex(where: { $0 == "e" || $0 == "E" }) {
            mantissa = String(s[..<e])
            exp = Int(s[s.index(after: e)...]) ?? 0
        }
        let parts = mantissa.split(separator: ".", omittingEmptySubsequences: false)
        var intPart = String(parts[0])
        var frac = parts.count > 1 ? String(parts[1]) : ""
        if frac == "0" { frac = "" }
        var digits = intPart + frac
        // n: the position of the decimal point relative to the digits' start.
        var n = intPart.count + exp
        let lead = digits.prefix { $0 == "0" }.count
        digits.removeFirst(lead)
        n -= lead
        while digits.hasSuffix("0") { digits.removeLast() }
        if digits.isEmpty { return "0" }
        let k = digits.count
        if k <= n && n <= 21 { return digits + String(repeating: "0", count: n - k) }
        if 0 < n && n <= 21 { let i = digits.index(digits.startIndex, offsetBy: n); return digits[..<i] + "." + digits[i...] }
        if -6 < n && n <= 0 { return "0." + String(repeating: "0", count: -n) + digits }
        let e = n - 1
        let sign = e < 0 ? "-" : "+"
        intPart = String(digits.prefix(1))
        let rest = digits.dropFirst()
        return intPart + (rest.isEmpty ? "" : "." + rest) + "e" + sign + String(abs(e))
    }

    /// `JSON.stringify(s)`: quotes, backslash and control characters escaped; nothing else.
    public static func quote(_ s: String) -> String {
        var out = "\""
        out.reserveCapacity(s.utf8.count + 2)
        for u in s.unicodeScalars {
            switch u {
            case "\"": out += "\\\""
            case "\\": out += "\\\\"
            case "\n": out += "\\n"
            case "\r": out += "\\r"
            case "\t": out += "\\t"
            case "\u{08}": out += "\\b"
            case "\u{0C}": out += "\\f"
            default:
                if u.value < 0x20 { out += String(format: "\\u%04x", u.value) } else { out.unicodeScalars.append(u) }
            }
        }
        return out + "\""
    }

    /// `JSON.stringify(v, null, indent)`. Objects list `order`'s keys first in that order (as the
    /// TypeScript literal built them), then the rest sorted; the bytes count is the same whatever
    /// the order.
    public static func stringify(_ v: JSONValue, indent: Int = 0, order: (([String: JSONValue]) -> [String])? = nil, level: Int = 0) -> String {
        let pad = indent > 0 ? "\n" + String(repeating: " ", count: indent * (level + 1)) : ""
        let close = indent > 0 ? "\n" + String(repeating: " ", count: indent * level) : ""
        switch v {
        case .null: return "null"
        case .bool(let b): return b ? "true" : "false"
        case .int(let i): return String(i)
        case .double(let d): return number(d)
        case .string(let s): return quote(s)
        case .array(let a):
            if a.isEmpty { return "[]" }
            return "[" + a.map { pad + stringify($0, indent: indent, order: order, level: level + 1) }.joined(separator: ",") + close + "]"
        case .object(let o):
            if o.isEmpty { return "{}" }
            let first = order?(o) ?? []
            let keys = first.filter { o[$0] != nil } + o.keys.filter { !first.contains($0) }.sorted()
            let sep = indent > 0 ? ": " : ":"
            return "{" + keys.map { pad + quote($0) + sep + stringify(o[$0]!, indent: indent, order: order, level: level + 1) }.joined(separator: ",") + close + "}"
        }
    }

    /// `fileBytes`: base64 length, or the UTF-8 length of the text as a JSON string.
    public static func fileBytes(text: String?, base64: String?) -> Int {
        if let base64 { return base64.utf8.count }
        return quote(text ?? "").utf8.count
    }
}
