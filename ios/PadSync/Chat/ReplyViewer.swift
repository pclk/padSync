import SwiftUI

/// The reply to a prompt sent from this iPad (plan 8.2, D8): read here on request, never over the
/// Pencil unasked. Keyed to the submitted turn; streams by polling the thread with `sinceRev` and
/// the poll cursor, merged as the web merges (`ChatTurns.merge`), a full fetch when a delta can't
/// apply. Applying returned files and proposed changes stays on the Mac.
@MainActor @Observable
final class ReplyModel {
    let threadId: String
    let turnNumber: Int
    let label: String
    /// The chat it was sent to, in full (the note after sending shortens it).
    let chat: String?
    private(set) var turns: [JSONValue] = []
    private(set) var error = ""
    private(set) var bridgeSeenAt: String?
    @ObservationIgnored private var sinceRev: Int?
    @ObservationIgnored private var since: String?
    @ObservationIgnored private var poll: Task<Void, Never>?
    @ObservationIgnored private let client: ChatClient

    init(threadId: String, turn: Int, label: String, chat: String? = nil, client: ChatClient = ChatClient()) {
        self.client = client
        self.threadId = threadId
        turnNumber = turn
        self.label = label
        self.chat = chat
    }

    var turn: JSONValue? { turns.first { Int($0["turn"]?.jsNumber ?? -1) == turnNumber } }
    var status: String { turn?["status"]?.string ?? "queued" }
    var running: Bool { ["queued", "running", "uploading"].contains(status) }

    /// A short line for the pill: where the answer is.
    var summary: String {
        switch status {
        case "queued": bridgeAsleep ? "\(label): waiting for the Mac" : "\(label): queued"
        case "running", "uploading": "\(label): answering…"
        case "done": "\(label): answer ready"
        case "error": "\(label): failed"
        case "cancelled": "\(label): stopped"
        default: label
        }
    }

    /// The bridge hasn't been seen for over a minute: the Mac is asleep or offline.
    var bridgeAsleep: Bool {
        guard let s = bridgeSeenAt, let d = ISO8601DateFormatter.withFraction.date(from: s) ?? ISO8601DateFormatter().date(from: s) else { return true }
        return Date.now.timeIntervalSince(d) > 60
    }

    func start(fast: Bool) {
        poll?.cancel()
        poll = Task { [weak self] in
            while !Task.isCancelled {
                guard let self else { return }
                await self.fetch()
                let wait: Double = self.running ? (fast ? 0.8 : 4) : 30
                if !self.running && self.turn != nil && !fast { return }
                try? await Task.sleep(for: .seconds(wait))
            }
        }
    }

    func stop() { poll?.cancel(); poll = nil }

    func fetch(full: Bool = false) async {
        var query: [URLQueryItem] = []
        if !turns.isEmpty {
            if let sinceRev { query.append(.init(name: "sinceRev", value: String(sinceRev))) } else if let since { query.append(.init(name: "since", value: since)) }
            query.append(.init(name: "from", value: ChatTurns.pollCursor(turns)))
        }
        var c = URLComponents()
        c.queryItems = query.isEmpty ? nil : query
        do {
            let data = try await client.json("/api/chat/threads/\(threadId)\(c.url?.absoluteString ?? "")")
            let incoming = data["turns"]?.array ?? []
            let merged = ChatTurns.merge(turns, incoming)
            // A delta this device couldn't apply (cut from text it doesn't have): fetch the whole thread once.
            let rejected = incoming.contains { t in
                guard (t["outputOffset"]?.jsNumber ?? 0) > 0, let m = merged.first(where: { $0["turn"] == t["turn"] }) else { return false }
                // Still older than the delta it was sent: the delta was refused, not stale.
                if let a = m["rev"]?.jsNumber, let b = t["rev"]?.jsNumber { return a < b }
                return (m["updatedAt"]?.string ?? "") < (t["updatedAt"]?.string ?? "")
            }
            if rejected && !full {
                turns = []
                sinceRev = nil
                since = nil
                return await fetch(full: true)
            }
            turns = merged
            sinceRev = data["rev"]?.jsNumber.map { Int($0) }
            since = data["now"]?.string
            bridgeSeenAt = data["bridgeSeenAt"]?.string
            error = ""
        } catch {
            self.error = error.localizedDescription
        }
    }
}

extension ISO8601DateFormatter {
    nonisolated(unsafe) static let withFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
}

struct ReplyViewer: View {
    let reply: ReplyModel
    var database: AppDatabase?
    /// Turns on spoken dialogue to follow up on this answer (M-167); nil hides the button.
    var followUpByVoice: (() -> Void)? = nil
    @State private var copied = false
    @Environment(\.dismiss) private var dismiss
    @State private var rungs = 1
    @State private var citation: CitationItem?

    struct CitationItem: Identifiable { let id: String; let anchor: JSONValue }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if let t = reply.turn {
                        content(t)
                    } else if !reply.error.isEmpty {
                        ContentUnavailableView("Couldn’t load the answer", systemImage: "wifi.exclamationmark", description: Text(reply.error))
                    } else {
                        ProgressView("Loading…").frame(maxWidth: .infinity).padding(.top, 40)
                    }
                }
                .padding(20)
                .frame(maxWidth: 760, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle(reply.label)
            .navigationSubtitle(reply.chat.map { "In \($0)" } ?? "")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                // Read-only: select a passage, or copy the whole answer, or ask about it out loud (M-167).
                ToolbarItemGroup(placement: .bottomBar) {
                    if let output = reply.turn?["output"]?.string, !output.isEmpty {
                        Button { UIPasteboard.general.string = Citations.split(output).text; copied = true } label: {
                            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        }
                    }
                    Spacer()
                    if let followUpByVoice {
                        Button { dismiss(); followUpByVoice() } label: { Label("Follow up by voice", systemImage: "waveform") }
                    }
                }
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            guard url.scheme == "padsync-cite" else { return .systemAction }
            let id = url.absoluteString.replacingOccurrences(of: "padsync-cite:", with: "")
            if let output = reply.turn?["output"]?.string, let a = Citations.split(output).anchors[id] { citation = CitationItem(id: id, anchor: a) }
            return .handled
        })
        .sheet(item: $citation) { c in
            if let database { CitationViewer(anchor: c.anchor, database: database) }
        }
        .onAppear { reply.start(fast: true) }
        .onDisappear { reply.start(fast: false) }
    }

    @ViewBuilder private func content(_ t: JSONValue) -> some View {
        let question = t["question"]?.string ?? ""
        let raw = t["output"]?.string ?? ""
        let cited = Citations.split(raw)
        let output = CitationViewer.linked(cited.text, anchors: cited.anchors)
        let hint = (t["context"]?["label"]?.string ?? "").hasPrefix("Hint ·") || raw.contains("```" + ChatTurns.hintsFence)
        HStack(spacing: 8) {
            StatusChip(status: reply.status, asleep: reply.bridgeAsleep)
            if let model = t["options"]?["model"]?.string ?? t["agent"]?.string { Text(model).font(.caption).foregroundStyle(.secondary) }
            Spacer()
        }
        if !question.isEmpty {
            Text(question).font(.callout).foregroundStyle(.secondary)
                .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 12))
        }
        if let thinking = t["thinking"]?.string, !thinking.isEmpty {
            Disclosure(title: reply.running && output.isEmpty ? "Thinking…" : "Thinking") {
                Text(thinking).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled)
            }
        }
        ForEach(Array((t["subtasks"]?.array ?? []).enumerated()), id: \.offset) { _, s in
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Image(systemName: "person.2")
                    Text(s["title"]?.string ?? "Sub-agent").font(.subheadline.weight(.medium))
                    Spacer()
                    Text(s["status"]?.string ?? "").font(.caption).foregroundStyle(.secondary)
                }
                if let p = s["output"]?.string ?? s["progress"]?.string, !p.isEmpty { Text(p).font(.caption).foregroundStyle(.secondary).lineLimit(4) }
            }
            .padding(10)
            .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 10))
        }
        if hint {
            let split = ChatTurns.splitHintLadder(output, streaming: reply.running)
            if !split.text.isEmpty { ChatAnswer(markdown: split.text, streaming: reply.running) }
            if let ladder = split.ladder {
                if !ladder.groundedIn.isEmpty { Text("About \(ladder.groundedIn)").font(.subheadline).foregroundStyle(.secondary) }
                ForEach(ladder.steps.prefix(rungs), id: \.level) { step in
                    HStack(alignment: .top, spacing: 10) {
                        Text("\(step.level)").font(.caption.bold()).foregroundStyle(.white).frame(width: 22, height: 22).background(Color.brand, in: .circle)
                        ChatAnswer(markdown: step.prompt)
                    }
                }
                if rungs < ladder.steps.count {
                    Button("Next hint") { withAnimation { rungs += 1 } }.buttonStyle(.bordered)
                }
            } else if reply.running {
                ProgressView()
            }
        } else if !output.isEmpty {
            ChatAnswer(markdown: output, streaming: reply.running)
        } else if reply.running {
            Text(reply.bridgeAsleep ? "Waiting for your Mac. It answers when it's awake." : "Answering…")
                .foregroundStyle(.secondary)
        }
        if let e = t["error"]?.string, !e.isEmpty { Text(e).font(.callout).foregroundStyle(.red) }
        let files = t["resultFiles"]?.array ?? []
        if !files.isEmpty {
            VStack(alignment: .leading, spacing: 6) {
                Text("Files returned").font(.subheadline.weight(.medium))
                ForEach(Array(files.enumerated()), id: \.offset) { _, f in
                    Label(f["path"]?.string ?? "file", systemImage: "doc").font(.callout)
                }
                Text("Apply or review them on your Mac.").font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}

private struct StatusChip: View {
    let status: String
    let asleep: Bool
    var body: some View {
        let (text, tone): (String, Color) = switch status {
        case "queued": (asleep ? "Waiting for the Mac" : "Queued", .secondary)
        case "running", "uploading": ("Answering", Color.brand)
        case "done": ("Done", .green)
        case "error": ("Failed", .red)
        case "cancelled": ("Stopped", .secondary)
        default: (status, .secondary)
        }
        Text(text).font(.caption.weight(.semibold)).foregroundStyle(tone)
            .padding(.horizontal, 8).padding(.vertical, 3).background(tone.opacity(0.12), in: .capsule)
    }
}
