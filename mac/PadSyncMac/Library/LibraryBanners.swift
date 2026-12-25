import PadModel
import SwiftUI

/// Today's study session in the Library sidebar (DailySession.tsx): what to do, in order, each
/// with why and roughly how long; Start opens it, Done and Skip are kept for the day.
struct DailySessionCard: View {
    let today: MacTodayModel
    let onOpen: (DailyActivity) -> Void
    @AppStorage("padsync.today.open") private var open = true

    var body: some View {
        let activities = today.activities
        if today.loaded, !activities.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                Button { open.toggle() } label: {
                    HStack {
                        Text("Today's study session").font(Pad.baseMedium).foregroundStyle(Pad.text)
                        Spacer()
                        Text(today.left.isEmpty ? "All done for today" : "\(today.left.count) to do · about \(today.minutesLeft) min")
                            .font(Pad.xs).foregroundStyle(Pad.slate500)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if open {
                    VStack(spacing: 6) {
                        ForEach(activities) { a in row(a) }
                    }
                }
            }
            .padding(14)
            .padCard()
        }
    }

    private func row(_ a: DailyActivity) -> some View {
        let finished = a.status == "done" || a.status == "skipped"
        return HStack(spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                Text(a.title)
                    .font(Pad.sm)
                    .foregroundStyle(finished ? Pad.textFaint : Pad.slate800)
                    .strikethrough(finished, color: Pad.textFaint)
                Text("\(a.reason) · ~\(a.estimatedMinutes) min").font(Pad.xs).foregroundStyle(Pad.slate500)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if a.status == "pending" {
                Button("Start") {
                    if a.kind != "onboarding" || a.route != "/" { today.mark(a, "active") }
                    onOpen(a)
                }.buttonStyle(.pad(.primary, small: true))
            }
            if a.status == "active" {
                Button("Done") { today.mark(a, "done") }.buttonStyle(.pad(.secondary, small: true))
            }
            if a.status == "pending" || a.status == "active" {
                Button("Skip") { today.mark(a, "skipped") }.buttonStyle(.pad(.ghost, small: true))
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .background(a.status == "active" ? Pad.brand50 : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}

/// "Continue where you were on your iPad: …" (ResumeBanner.tsx), with Resume and Not now.
struct ResumeBanner: View {
    let today: MacTodayModel
    let title: (String) -> String?
    let onResume: () -> Void
    @State private var page: Int?
    @AppStorage("padsync.resume.dismissed") private var dismissed = ""

    var body: some View {
        if let remote = today.remote, let key = today.remoteKey, key != dismissed {
            let nb = remote["notebookId"]?.string ?? ""
            HStack(spacing: 12) {
                (Text("Continue where you were on your \(today.remoteDeviceName): ")
                    + Text(title(nb) ?? "a deleted notebook").fontWeight(.medium)
                    + Text(page.map { ", page \($0)" } ?? "")
                    + Text(today.remoteExtras.isEmpty ? "" : " with its \(today.remoteExtras.joined(separator: ", "))"))
                    .font(Pad.sm)
                    .foregroundStyle(Pad.slate800)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button("Resume", action: onResume).buttonStyle(.pad(.primary, small: true))
                Button("Not now") { dismissed = key }.buttonStyle(.pad(.ghost, small: true))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(Pad.brand50, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Pad.brand200))
            .task(id: key) { page = await today.remotePage() }
        }
    }
}
