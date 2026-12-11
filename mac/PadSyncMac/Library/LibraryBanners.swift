import PadModel
import SwiftUI

/// Today's study session at the top of the library (DailySession.tsx): what to do, in order, each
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
                Button("Start") { today.mark(a, "active"); onOpen(a) }.buttonStyle(.pad(.primary, small: true))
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

/// The course the open folder belongs to (CourseBanner): its sources on the Mac, what's new
/// there, and what's running.
struct CourseBanner: View {
    let course: LibraryFolder
    let inside: Bool
    let sources: [MacSourcesModel.SourceItem]?
    let job: MacSourcesModel.ActiveJob?
    let onOpen: () -> Void
    @State private var hovering = false

    var body: some View {
        let code = course.courseCode ?? ""
        let live = sources?.filter { $0.state != "deleted" }
        let count = { (state: String) in live?.filter { $0.state == state }.count ?? 0 }
        let pending = [count("new") > 0 ? "\(count("new")) new" : nil, count("changed") > 0 ? "\(count("changed")) changed" : nil, count("failed") > 0 ? "\(count("failed")) failed" : nil].compactMap { $0 }
        let status: String = if let job {
            job.runningLabel + (job.status == "away" ? " · waiting for the Mac" : "…")
        } else if let live {
            live.isEmpty ? "No files yet. Put them in ~/padSync/Courses/\(code)/ on the Mac, then update sources."
                : ([live.count == 1 ? "1 file" : "\(live.count) files"] + (pending.isEmpty ? ["all processed"] : pending)).joined(separator: " · ")
        } else { "…" }
        Button(action: onOpen) {
            HStack(spacing: 16) {
                PadIconTile(icon: "graduationcap", tint: Pad.emerald700, fill: Pad.emerald50)
                VStack(alignment: .leading, spacing: 2) {
                    Text(inside ? "\(code) sources and study pages" : "Sources and study pages").font(Pad.baseMedium).foregroundStyle(Pad.text)
                    if job != nil {
                        ActivityLabel(text: status, font: Pad.sm)
                    } else {
                        Text(status).font(Pad.sm).foregroundStyle(pending.isEmpty ? Pad.slate500 : Pad.amber700).lineLimit(2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: 4) {
                    Text("Open sources")
                    Image(systemName: "chevron.right").font(Pad.font(11, .semibold))
                }
                .font(Pad.smMedium)
                .foregroundStyle(Pad.textBody)
                .padding(.horizontal, 13.5)
                .frame(height: 36)
                .background(hovering ? Pad.slate50 : Pad.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(hovering ? Pad.slate400 : Pad.borderStrong))
            }
            .padding(16)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .padCard(hover: true)
        .onHover { hovering = $0 }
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
