import Foundation

/// JavaScript-style regular expressions over UTF-16 (as JS strings are), for ports that must match
/// the TypeScript character for character. Patterns are compiled once and cached.
public enum JSRegex {
    nonisolated(unsafe) private static var cache: [String: NSRegularExpression] = [:]
    private static let lock = NSLock()

    public static func re(_ pattern: String, _ options: NSRegularExpression.Options = []) -> NSRegularExpression {
        let key = "\(options.rawValue)|\(pattern)"
        lock.lock(); defer { lock.unlock() }
        if let r = cache[key] { return r }
        let r = try! NSRegularExpression(pattern: pattern, options: options)
        cache[key] = r
        return r
    }

    /// `s.replace(/pattern/g, (m, ...groups) => …)`: groups are nil when they didn't take part.
    public static func replace(_ s: String, _ pattern: String, _ options: NSRegularExpression.Options = [], global: Bool = true,
                               _ transform: ([String?]) -> String) -> String {
        let ns = s as NSString
        let regex = re(pattern, options)
        var out = ""
        var last = 0
        let matches = global ? regex.matches(in: s, range: NSRange(location: 0, length: ns.length))
            : regex.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)).map { [$0] } ?? []
        for m in matches {
            out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
            var groups: [String?] = []
            for i in 0..<m.numberOfRanges {
                let r = m.range(at: i)
                groups.append(r.location == NSNotFound ? nil : ns.substring(with: r))
            }
            out += transform(groups)
            last = m.range.location + m.range.length
        }
        out += ns.substring(from: last)
        return out
    }

    /// `s.replace(/pattern/g, template)` with `$&`/`$1` as NSRegularExpression's `$0`/`$1`.
    public static func replace(_ s: String, _ pattern: String, _ options: NSRegularExpression.Options = [], global: Bool = true, with template: String) -> String {
        let ns = s as NSString
        let regex = re(pattern, options)
        if global { return regex.stringByReplacingMatches(in: s, range: NSRange(location: 0, length: ns.length), withTemplate: template) }
        guard let m = regex.firstMatch(in: s, range: NSRange(location: 0, length: ns.length)) else { return s }
        return ns.replacingCharacters(in: m.range, with: regex.replacementString(for: m, in: s, offset: 0, template: template))
    }

    public static func test(_ s: String, _ pattern: String, _ options: NSRegularExpression.Options = []) -> Bool {
        re(pattern, options).firstMatch(in: s, range: NSRange(location: 0, length: (s as NSString).length)) != nil
    }

    /// All matches' groups (`matchAll`).
    public static func matches(_ s: String, _ pattern: String, _ options: NSRegularExpression.Options = []) -> [[String?]] {
        let ns = s as NSString
        return re(pattern, options).matches(in: s, range: NSRange(location: 0, length: ns.length)).map { m in
            (0..<m.numberOfRanges).map { i in let r = m.range(at: i); return r.location == NSNotFound ? nil : ns.substring(with: r) }
        }
    }

    /// `s.split(/pattern/)` for a pattern without capture groups (or empty matches).
    public static func split(_ s: String, _ pattern: String, _ options: NSRegularExpression.Options = []) -> [String] {
        let ns = s as NSString
        var out: [String] = []
        var last = 0
        for m in re(pattern, options).matches(in: s, range: NSRange(location: 0, length: ns.length)) where m.range.length > 0 {
            out.append(ns.substring(with: NSRange(location: last, length: m.range.location - last)))
            last = m.range.location + m.range.length
        }
        out.append(ns.substring(from: last))
        return out
    }

    /// JavaScript's `trim`/`trimStart`/`trimEnd` set: white space and line terminators, BOM included.
    static let jsSpace: CharacterSet = {
        var s = CharacterSet.whitespacesAndNewlines
        s.insert(charactersIn: "\u{FEFF}\u{2028}\u{2029}")
        return s
    }()
}

extension String {
    var jsTrim: String { trimmingCharacters(in: JSRegex.jsSpace) }
    var jsTrimStart: String {
        guard let i = unicodeScalars.firstIndex(where: { !JSRegex.jsSpace.contains($0) }) else { return "" }
        return String(unicodeScalars[i...])
    }
    var jsTrimEnd: String {
        guard let i = unicodeScalars.lastIndex(where: { !JSRegex.jsSpace.contains($0) }) else { return "" }
        return String(unicodeScalars[...i])
    }
    /// `s.slice(0, n)` in UTF-16 units.
    func jsPrefix(_ n: Int) -> String {
        let ns = self as NSString
        return ns.length <= n ? self : ns.substring(to: n)
    }
    var jsLength: Int { (self as NSString).length }
}
