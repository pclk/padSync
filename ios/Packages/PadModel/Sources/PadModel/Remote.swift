import Foundation

// The phone-as-remote protocol (port of src/components/cards/remote.ts): what a display offers the
// phone and how the phone reads it. Frames travel through the sync room as {t: "cards", kind}:
//   phone → probe (every 3 s while reviewing alone)   display → here {displayId}
//   phone → find (every 1 s while the remote is open) display → offer {displayId, token, focused, ...Offer}
//   phone → act {token, action}                        display → end {token} once that step is gone
// Each token acts once. Goldens: tests/golden/remote.golden.ts.

public enum RemoteAction: String, Sendable, CaseIterable, Codable { case tap, left, right, again, easy, undo }
public enum RemoteTone: String, Sendable, CaseIterable, Codable { case good, hard, bad, info }

public struct RemoteOffer: Sendable, Equatable {
    public static let stages = ["question", "answer", "proposal", "approve", "finish", "done"]
    public var token: String
    public var stage: String
    public var title: String
    public var snippet: String?
    public var badge: (text: String, tone: RemoteTone)?
    public var labels: [RemoteAction: String]
    public var hints: [RemoteAction: String]?
    public var tones: [RemoteAction: RemoteTone]

    public init(token: String, stage: String, title: String, snippet: String? = nil, labels: [RemoteAction: String], hints: [RemoteAction: String]? = nil, tones: [RemoteAction: RemoteTone] = [:]) {
        (self.token, self.stage, self.title, self.snippet, self.labels, self.hints, self.tones) = (token, stage, title, snippet, labels, hints, tones)
    }

    public static func == (a: RemoteOffer, b: RemoteOffer) -> Bool {
        a.token == b.token && a.stage == b.stage && a.title == b.title && a.snippet == b.snippet && a.badge?.text == b.badge?.text && a.badge?.tone == b.badge?.tone
            && a.labels == b.labels && a.hints == b.hints && a.tones == b.tones
    }

    /// The frame a display sends (`{t: "cards", kind: "offer", displayId, token, focused, ...Offer}`).
    public func frame(displayId: String, focused: Bool) -> [String: Any] {
        var f: [String: Any] = ["t": "cards", "kind": "offer", "displayId": displayId, "token": token, "focused": focused, "stage": stage, "title": title,
                                "labels": Dictionary(uniqueKeysWithValues: labels.map { ($0.key.rawValue, $0.value) })]
        if let snippet { f["snippet"] = snippet }
        if let hints { f["hints"] = Dictionary(uniqueKeysWithValues: hints.map { ($0.key.rawValue, $0.value) }) }
        if !tones.isEmpty { f["tones"] = Dictionary(uniqueKeysWithValues: tones.map { ($0.key.rawValue, $0.value.rawValue) }) }
        if let badge { f["badge"] = ["text": badge.text, "tone": badge.tone.rawValue] }
        return f
    }
}

public enum Remote {
    /// A phone looked within this long: a display keeps offering (`PRESENT_MS`).
    public static let presentMs: Int64 = 3500
    /// A display answered a probe within this long: the phone offers to be the remote.
    public static let nearbyMs: Int64 = 7000
    public static let probeEvery: TimeInterval = 3
    public static let findEvery: TimeInterval = 1

    /// `toneOf`: the colour of an action, the offer's own when it says.
    public static func tone(_ o: RemoteOffer, _ action: RemoteAction) -> RemoteTone {
        if let t = o.tones[action] { return t }
        switch action {
        case .right, .easy: return .good
        case .again, .left: return .bad
        default: return .info
        }
    }

    /// `dirOf`: which way a card leaves for an action.
    public static func direction(_ action: RemoteAction) -> Int {
        switch action {
        case .right, .easy: 1
        case .left, .again: -1
        default: 0
        }
    }

    /// `promptSnippet`: a card's question for the phone; a cloze with number `n` blanked (its hint
    /// shown), or every deletion shown (`n` nil). At most 600 UTF-16 units.
    public static func promptSnippet(type: String, front: String, n: Int?) -> String {
        let text: String
        if type != "cloze" { text = front }
        else if let n {
            let c = Cards.clozeText(front, n: n)
            text = JSRegex.replace(c.src, "\u{E000}(\\d+)\u{E001}") { g in
                let i = Int(g[1] ?? "") ?? -1
                let hint = c.blanks.indices.contains(i) ? c.blanks[i].hint : ""
                return "[\(hint.isEmpty ? "…" : hint)]"
            }
        } else { text = Cards.clozeText(front, n: -1).src }
        return text.jsLength > 600 ? text.jsPrefix(599) + "…" : text
    }

    /// `readOffer`: an offer frame from the room, checked field by field; nil if it isn't one.
    public static func readOffer(_ f: [String: Any]) -> RemoteOffer? {
        func strings(_ v: Any?) -> [RemoteAction: String]? {
            guard let o = v as? [String: Any] else { return nil }
            var out: [RemoteAction: String] = [:]
            for a in RemoteAction.allCases { if let s = o[a.rawValue] as? String { out[a] = s.jsPrefix(40) } }
            return out
        }
        guard let token = f["token"] as? String, let stage = f["stage"] as? String, RemoteOffer.stages.contains(stage), let title = f["title"] as? String else { return nil }
        var tones: [RemoteAction: RemoteTone] = [:]
        for (a, t) in strings(f["tones"]) ?? [:] { if let tone = RemoteTone(rawValue: t) { tones[a] = tone } }
        var o = RemoteOffer(token: token, stage: stage, title: title.jsPrefix(120), snippet: (f["snippet"] as? String).map { $0.jsPrefix(2000) },
                            labels: strings(f["labels"]) ?? [:], hints: strings(f["hints"]), tones: tones)
        if let b = f["badge"] as? [String: Any], let text = b["text"] as? String, let tone = (b["tone"] as? String).flatMap(RemoteTone.init(rawValue:)) {
            o.badge = (text.jsPrefix(40), tone)
        }
        return o
    }
}
