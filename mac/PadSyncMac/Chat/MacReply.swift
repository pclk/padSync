import Foundation
import PadModel

/// Keep the machine-readable suffix out of Markdown, speech, copy and transcript exports.
/// An incomplete fence during streaming has no closing line yet.
struct MacReply {
    struct Reference: Identifiable {
        let id: String
        let label: String
        let anchor: JSONValue?
    }
    private(set) var text = ""
    private(set) var sources: [Reference] = []
    private(set) var evidence: [String] = []

    private static let fence = try! NSRegularExpression(pattern: #"\n?```padsync-(citations|differences|evidence-check|source-comparison)[^\n]*\n([\s\S]*?)(?:\n```[ \t]*(?=\n|$)|$)"#)
    private static let token = try! NSRegularExpression(pattern: #"\[cite:([a-zA-Z0-9_-]{1,32})\]"#)

    init(_ output: String) {
        guard output.contains("padsync-") || output.contains("[cite:") else { text = output; return }
        var body = output
        var anchors: [String: JSONValue] = [:]
        for match in Self.fence.matches(in: output, range: NSRange(output.startIndex..., in: output)).reversed() {
            let kind = (output as NSString).substring(with: match.range(at: 1))
            let raw = (output as NSString).substring(with: match.range(at: 2))
            body = (body as NSString).replacingCharacters(in: match.range, with: "")
            guard let block = try? JSONValue.parse(Data(raw.utf8)) else { continue }
            if kind == "citations" {
                anchors = block.object ?? [:]
                for (i, item) in (block.array ?? []).prefix(50).enumerated() {
                    anchors[item["id"]?.string ?? "c\(i + 1)"] = item
                }
            } else {
                let rows = block.array ?? block["points"]?.array ?? block["findings"]?.array ?? [block]
                for row in rows.prefix(30) {
                    var lines = ["claim", "step", "topic", "status"].compactMap { row[$0]?.string }
                    for side in (row["positions"]?.array ?? [row["default"], row["alternative"]].compactMap { $0 }).prefix(6) {
                        if let says = side["says"]?.string {
                            lines.append([side["who"]?.string ?? side["authority"]?.string, says].compactMap { $0 }.joined(separator: " · "))
                        }
                    }
                    lines += ["decided", "support", "reason", "explanation", "difference"].compactMap { row[$0]?.string }
                    if !lines.isEmpty { evidence.append(lines.joined(separator: "\n")) }
                }
            }
        }
        let marks = Self.token.matches(in: body, range: NSRange(body.startIndex..., in: body))
        var labels: [String: String] = [:]
        for mark in marks {
            let id = (body as NSString).substring(with: mark.range(at: 1))
            guard labels[id] == nil else { continue }
            let value = anchors[id]
            let label = value?["label"]?.string.map { String($0.prefix(200)) } ?? "Source unavailable"
            labels[id] = label
            sources.append(Reference(id: id, label: label, anchor: value))
        }
        for mark in marks.reversed() {
            let id = (body as NSString).substring(with: mark.range(at: 1))
            let label = labels[id] ?? "Source unavailable"
            body = (body as NSString).replacingCharacters(in: mark.range, with: "(\(label))")
        }
        text = body.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

extension MacChatModel {
    /// The same history and file estimates as chat-cost.ts, using the server's current price list.
    func estimate(_ turn: JSONValue) -> String? {
        var id = (turn["options"]?["model"]?.string ?? "").lowercased().components(separatedBy: "[").first ?? ""
        if turn["agent"]?.string == "claude" {
            let aliases = ["": "claude-opus-5-5", "default": "claude-opus-5-5", "opus": "claude-opus-5-5",
                           "sonnet": "claude-sonnet-5-5", "haiku": "claude-haiku-5-5", "fable": "claude-fable-5-1"]
            id = aliases[id] ?? id
        }
        while prices[id] == nil, let i = id.lastIndex(of: "-") { id = String(id[..<i]) }
        guard let input = prices[id]?["input"]?.double, let output = prices[id]?["output"]?.double else { return nil }
        func tokens(_ value: JSONValue?) -> Double { ceil(Double(value?.string?.utf16.count ?? 0) / 4) }
        var count = 0.0
        for row in turns {
            count += tokens(row["question"]) + (row["context"]?["tokens"]?.double ?? 0)
            if row["turn"] == turn["turn"] { break }
            count += tokens(row["output"])
        }
        for file in turn["attachments"]?.array ?? [] {
            let mime = file["mime"]?.string ?? ""
            let size = file["size"]?.double ?? 0
            if mime.hasPrefix("audio/") { continue }
            count += mime.hasPrefix("image/") ? 1600 : mime == "application/pdf" ? ceil(size / 50000) * 800 : ceil(size / 4)
        }
        return String(format: "Estimated API cost $%.4f", input * count + output * tokens(turn["output"]))
    }
}
