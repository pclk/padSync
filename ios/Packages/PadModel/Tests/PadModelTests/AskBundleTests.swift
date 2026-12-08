import Foundation
import Testing
@testable import PadModel

struct AskBundleTests {
    private let zone = TimeZone(identifier: "Asia/Singapore")!

    /// `{ "$repeat": c, "n": n }` back to the long string it stands for.
    private func expand(_ v: JSONValue) -> JSONValue {
        switch v {
        case .array(let a): return .array(a.map(expand))
        case .object(let o):
            if let c = o["$repeat"]?.string, let n = o["n"]?.int { return .string(String(repeating: c, count: Int(n))) }
            return .object(o.mapValues(expand))
        default: return v
        }
    }

    /// Long base64 strings as their length, as the golden keeps them.
    private func shrink(_ v: JSONValue) -> JSONValue {
        switch v {
        case .array(let a): return .array(a.map(shrink))
        case .object(let o):
            return .object(Dictionary(uniqueKeysWithValues: o.map { k, x in
                if k == "base64", let s = x.string, s.utf16.count > 200 { return (k, .string("$len:\(s.utf16.count)")) }
                return (k, shrink(x))
            }))
        default: return v
        }
    }

    @Test func matchesTheTypeScript() throws {
        let cases = try GoldenFamily.load("bundle").cases
        #expect(cases.count == 30)
        for c in cases {
            let input = c.input
            switch input["op"]?.string {
            case "html":
                #expect(AskBundles.htmlText(input["body"]!.string!) == c.output.string, "\(c.name)")
            case "bundle":
                let span = input["span"].flatMap { $0 == .null ? nil : expand($0) }
                let got = AskBundles.padsyncBundle(expand(input["input"]!), scope: input["scope"]!.string!, sectionId: input["sectionId"]!.string!, span: span)
                // notebook.json is compared as JSON (key order differs, length doesn't).
                func normal(_ b: JSONValue) -> JSONValue {
                    var b = shrink(b)
                    b["files"] = .array((b["files"]?.array ?? []).map { f in
                        guard f["path"]?.string == "notebook.json", let t = f["text"]?.string, let parsed = try? JSONValue.parse(Data(t.utf8)) else { return f }
                        var f = f
                        f["text"] = .object(["json": parsed, "length": .int(Int64(t.utf16.count))])
                        return f
                    })
                    return b
                }
                if let d = jsonDifference(normal(got), normal(c.output)) { Issue.record("\(c.name): \(d)") }
            case "study":
                if let d = jsonDifference(AskBundles.padsyncStudy(input["input"]!, zone: zone), c.output) { Issue.record("\(c.name): \(d)") }
            default: Issue.record("unknown \(c.name)")
            }
        }
    }

    @Test func numbersAndStringsAsJavaScriptWritesThem() {
        #expect(JSJSON.number(0.1) == "0.1" && JSJSON.number(1e21) == "1e+21" && JSJSON.number(1e-7) == "1e-7" && JSJSON.number(123456789012) == "123456789012")
        #expect(JSJSON.number(0.000001) == "0.000001" && JSJSON.number(-2.5) == "-2.5" && JSJSON.number(1.5e300) == "1.5e+300")
        #expect(JSJSON.quote("a\"b\\c\n\u{1}é/") == "\"a\\\"b\\\\c\\n\\u0001é/\"")
    }
}
