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
        // One slim line, not a card (P-15, P-03): where the course's files stand, and one way in.
        Button(action: onOpen) {
            HStack(spacing: 8) {
                Image(systemName: "graduationcap").font(Pad.font(12)).foregroundStyle(Pad.textMuted)
                Text(inside ? "\(code) sources" : "Sources").font(Pad.smMedium).foregroundStyle(Pad.text)
                if job != nil {
                    ActivityLabel(text: status, font: Pad.sm)
                } else {
                    Text(status).font(Pad.sm).foregroundStyle(pending.isEmpty ? Pad.textMuted : Pad.amber700).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                HStack(spacing: 3) {
                    Text("Open")
                    Image(systemName: "chevron.right").font(Pad.font(10, .semibold))
                }
                .font(Pad.smMedium)
                .foregroundStyle(hovering ? Pad.text : Pad.textMuted)
            }
            .padding(.horizontal, 12)
            .frame(height: 36)
            .background(hovering ? Pad.slate50 : .clear, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help("Open this course's files, study pages and setup")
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

/// The library home's one slim strip (owner's answer P-15): today's next step with Start, then up to
/// three notebooks to continue, the iPad's first when you can resume there. The collection stays
/// above the fold.
struct HomeStrip: View {
    let today: MacTodayModel
    let continueItems: [LibraryNotebook]
    let resumeTitle: String?
    let resumeDevice: String
    let onOpenActivity: (DailyActivity) -> Void
    let onOpenNotebook: (String) -> Void
    let onResume: () -> Void
    @State private var showToday = false

    var body: some View {
        let next = today.left.first
        if (today.loaded && !today.activities.isEmpty) || !continueItems.isEmpty || resumeTitle != nil {
            HStack(spacing: 10) {
                if today.loaded, !today.activities.isEmpty {
                    Button { showToday.toggle() } label: {
                        HStack(spacing: 6) {
                            Text("Today").font(Pad.smMedium).foregroundStyle(Pad.text)
                            Text(next.map { "\($0.title) · ~\(today.minutesLeft) min" } ?? "All done").font(Pad.sm).foregroundStyle(Pad.textMuted).lineLimit(1)
                            Image(systemName: "chevron.down").font(Pad.font(9, .semibold)).foregroundStyle(Pad.textFaint)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Today's study session")
                    .popover(isPresented: $showToday, arrowEdge: .bottom) {
                        DailySessionCard(today: today, onOpen: { a in showToday = false; onOpenActivity(a) }).frame(width: 420).padding(4)
                    }
                    if let next, next.status == "pending" {
                        Button("Start") { today.mark(next, "active"); onOpenActivity(next) }.buttonStyle(.pad(.primary, small: true))
                    }
                    if !continueItems.isEmpty || resumeTitle != nil {
                        Rectangle().fill(Pad.cardBorder).frame(width: 1, height: 18).padding(.horizontal, 4)
                    }
                }
                if let resumeTitle {
                    chip(resumeTitle, icon: "ipad.landscape", help: "Continue where you were on your \(resumeDevice)", action: onResume)
                }
                ForEach(continueItems.prefix(resumeTitle == nil ? 3 : 2)) { nb in
                    chip(nb.title, icon: "doc.text", help: "Continue \(nb.title)") { onOpenNotebook(nb.id) }
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .frame(height: 44)
            .padCard(radius: 10)
        }
    }

    private func chip(_ title: String, icon: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Label(title, systemImage: icon)
                .labelStyle(PadLabelStyle(spacing: 5))
                .font(Pad.sm)
                .foregroundStyle(Pad.textBody)
                .lineLimit(1)
                .frame(maxWidth: 200, alignment: .leading)
                .padding(.horizontal, 8)
                .frame(height: 28)
                .background(Pad.slate50, in: RoundedRectangle(cornerRadius: 7, style: .continuous))
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(help)
    }
}
