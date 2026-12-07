import Foundation
import Testing
@testable import PadModel

/// A family of golden cases written by tests/golden/*.golden.ts.
struct GoldenFamily {
    let family: String
    let cases: [(name: String, input: JSONValue, output: JSONValue)]

    static func load(_ name: String) throws -> GoldenFamily {
        let url = try #require(Bundle.module.url(forResource: name, withExtension: "json", subdirectory: "Golden"),
                               "Golden/\(name).json missing: run npm run golden:update")
        let root = try JSONValue.parse(Data(contentsOf: url))
        let cases = try #require(root["cases"]?.array).map { c in
            (name: c["name"]?.string ?? "?", input: c["input"] ?? .null, output: c["output"] ?? .null)
        }
        #expect(!cases.isEmpty, "Golden/\(name).json has no cases")
        return GoldenFamily(family: name, cases: cases)
    }
}

/// Compares JSON as JavaScript produced it: numbers by value (integers exactly; fractions to a
/// relative 1e-12, since V8's and Apple's libm can differ in the last bit), everything else exactly.
/// Returns the first difference's path, or nil when equal.
func jsonDifference(_ a: JSONValue, _ b: JSONValue, path: String = "$") -> String? {
    if let x = a.jsNumber, let y = b.jsNumber {
        if x == y { return nil }
        let scale = Swift.max(abs(x), abs(y))
        return abs(x - y) <= scale * 1e-12 ? nil : "\(path): \(x) ≠ \(y)"
    }
    switch (a, b) {
    case (.object(let x), .object(let y)):
        for key in Set(x.keys).union(y.keys).sorted() {
            guard let l = x[key], let r = y[key] else { return "\(path).\(key): present on one side only" }
            if let d = jsonDifference(l, r, path: "\(path).\(key)") { return d }
        }
        return nil
    case (.array(let x), .array(let y)):
        guard x.count == y.count else { return "\(path): \(x.count) items ≠ \(y.count)" }
        for (i, (l, r)) in zip(x, y).enumerated() {
            if let d = jsonDifference(l, r, path: "\(path)[\(i)]") { return d }
        }
        return nil
    default:
        return a == b ? nil : "\(path): \(a) ≠ \(b)"
    }
}
