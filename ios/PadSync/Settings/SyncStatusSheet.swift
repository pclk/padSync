import SwiftUI
import UIKit

/// Sync status (plan 1.5, §5's sync row, 11.4): what sync is doing, held or quarantined edits and
/// what to do about them, the retry countdown, Sync now, Re-download everything, this device's id,
/// the server and the Mac bridge, recent runs, and a debug report to copy. The full overlay stays
/// on the Mac.
struct SyncStatusSheet: View {
    @Environment(AppModel.self) private var model
    @State private var quarantined = 0
    @State private var unsent = 0
    @State private var server: String = "Checking…"
    @State private var bridge: String = "…"
    @State private var confirmRedownload = false
    @State private var copied = false

    var body: some View {
        let sync = model.sync
        Form {
            Section {
                SyncStatusLabel(sync: sync)
                if sync.nextRetryAt > .now {
                    TimelineView(.periodic(from: .now, by: 1)) { ctx in
                        Text("Trying again in \(max(0, Int(sync.nextRetryAt.timeIntervalSince(ctx.date).rounded(.up)))) s").monospacedDigit()
                    }
                }
                LabeledContent("Changes waiting to send", value: "\(unsent)")
                Button("Sync now", systemImage: "arrow.triangle.2.circlepath") { sync.wake(reason: "manual") }
            }
            if quarantined > 0 {
                Section {
                    Text("\(quarantined) change\(quarantined == 1 ? " is" : "s are") held: the server refused \(quarantined == 1 ? "it" : "them") (too large, or not valid). They stay on this device and aren't lost.")
                    Text("Usually a very large page or picture. Split it, or remove the picture, and it syncs. Copy the report below if it persists.").font(.footnote).foregroundStyle(.secondary)
                } header: { Text("Held changes") }
            }
            Section {
                LabeledContent("Server", value: server)
                LabeledContent("Mac bridge", value: bridge)
                LabeledContent("This device", value: "\(model.isPhone ? "phone" : "ipad") · \(model.database.device)").textSelection(.enabled)
                if let avg = sync.log.averageMs { LabeledContent("Average sync", value: "\(Int(avg.rounded())) ms") }
            } header: { Text("Connection") }
            Section {
                ForEach(sync.log.runs.suffix(12).reversed()) { r in
                    HStack {
                        Image(systemName: r.ok ? "checkmark.circle" : "exclamationmark.triangle").foregroundStyle(r.ok ? .green : .orange)
                        Text(r.reason).lineLimit(1)
                        Spacer()
                        Text("\(Int(r.ms.rounded())) ms · \(r.at.formatted(date: .omitted, time: .standard))").monospacedDigit().foregroundStyle(.secondary)
                    }
                    .font(.footnote)
                }
            } header: { Text("Recent") }
            Section {
                Button("Re-download everything", systemImage: "arrow.down.circle") { confirmRedownload = true }
                Button(copied ? "Copied" : "Copy debug report", systemImage: "doc.on.doc") {
                    UIPasteboard.general.string = report()
                    copied = true
                }
            } footer: {
                Text("Re-download fetches every notebook from the server again; changes not sent yet stay and go first.")
            }
        }
        .navigationTitle("Sync")
        .confirmationDialog("Fetch every notebook from the server again?", isPresented: $confirmRedownload, titleVisibility: .visible) {
            Button("Re-download everything") { model.sync.redownload() }
        }
        .task(id: sync.lastSyncedAt) { await load() }
    }

    private func load() async {
        let db = model.database
        quarantined = (try? db.quarantinedCount()) ?? 0
        unsent = (try? await db.writer.read { try Int.fetchOne($0, sql: "SELECT count(*) FROM entity WHERE dirty = 1") ?? 0 }) ?? 0
        let req = await Server.request("/api/status")
        guard let (data, res) = try? await URLSession.shared.data(for: req), (res as? HTTPURLResponse)?.statusCode == 200,
              let json = try? JSONValue.parse(data) else {
            server = "Unreachable"
            bridge = "Unknown"
            return
        }
        server = json["authed"]?.bool == true ? "Connected as @\(json["login"]?.string ?? "")" : "Connected, signed out"
        if let seen = json["bridgeSeenAt"]?.string, let at = ISO8601DateFormatter.flexible(seen) {
            bridge = Date.now.timeIntervalSince(at) < 120 ? "Awake" : "Asleep since \(at.formatted(.relative(presentation: .named)))"
        } else {
            bridge = "Not seen"
        }
    }

    private func report() -> String {
        let sync = model.sync
        var lines = ["padSync sync report \(Date.now.ISO8601Format())", "device \(model.database.device) (\(model.isPhone ? "phone" : "ipad"))",
                     "status \(sync.status.rawValue), last synced \(sync.lastSyncedAt?.ISO8601Format() ?? "never")",
                     "unsent \(unsent), held \(quarantined), server \(server), bridge \(bridge)"]
        lines += sync.log.runs.map { "\($0.at.ISO8601Format()) \($0.reason) \(Int($0.ms)) ms \($0.outcome)" }
        return lines.joined(separator: "\n")
    }
}

extension ISO8601DateFormatter {
    /// With or without fractional seconds.
    static func flexible(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }
}
