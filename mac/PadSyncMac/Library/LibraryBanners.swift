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
                Image(systemName: "doc.on.doc").font(Pad.font(15)).foregroundStyle(Pad.textMuted)
                Text(inside ? "\(code) sources" : "Course sources").font(Pad.smMedium).foregroundStyle(Pad.text)
                if job != nil {
                    ActivityLabel(text: status, font: Pad.sm)
                } else {
                    Text(status).font(Pad.sm).foregroundStyle(pending.isEmpty ? Pad.textMuted : Pad.amber700).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                HStack(spacing: 3) {
                    Text("Open Sources")
                    Image(systemName: "chevron.right").font(Pad.font(10, .semibold))
                }
                .font(Pad.smMedium)
                .foregroundStyle(hovering ? Pad.text : Pad.brand700)
            }
            .padding(.horizontal, 12)
            .frame(height: 46)
            .background(hovering ? Pad.slate100 : Pad.slate50, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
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

/// Today's next step, with the rest in a popover. Only show hand-off here when the
/// device shortcut in the sidebar does not already offer it.
struct HomeStrip: View {
    let today: MacTodayModel
    let resumeTitle: String?
    let resumeDevice: String
    let onOpenActivity: (DailyActivity) -> Void
    let onResume: () -> Void
    @State private var showToday = false

    var body: some View {
        let next = today.left.first(where: { $0.status == "active" }) ?? today.left.first
        VStack(alignment: .leading, spacing: 10) {
            if today.loaded, !today.activities.isEmpty {
                HStack(spacing: 14) {
                    Button { showToday.toggle() } label: {
                        HStack(spacing: 14) {
                            Image(systemName: next == nil ? "checkmark" : "sun.max")
                                .font(.system(size: 20)).foregroundStyle(Pad.brand700)
                                .frame(width: 40, height: 40)
                                .background(Pad.brand50, in: RoundedRectangle(cornerRadius: 12))
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 6) {
                                    Text("Today").font(Pad.font(Pad.small, .semibold)).foregroundStyle(Pad.brand700)
                                    if let next { Text("· About \(next.estimatedMinutes) min").font(Pad.xs).foregroundStyle(Pad.textMuted) }
                                    Image(systemName: "chevron.down").font(Pad.font(10, .semibold)).foregroundStyle(Pad.textMuted)
                                }
                                Text(next.map { $0.kind == "onboarding" && $0.route == "/" ? "Set up your first course" : $0.title } ?? "All done for today").font(Pad.baseMedium).foregroundStyle(Pad.text).lineLimit(2)
                            }
                            Spacer(minLength: 0)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .help("Today's study session")
                    .popover(isPresented: $showToday, arrowEdge: .bottom) {
                        DailySessionCard(today: today, onOpen: { a in showToday = false; onOpenActivity(a) }).frame(width: 420).padding(4)
                    }
                    if let next, next.status == "pending" {
                        Button {
                            if next.kind != "onboarding" || next.route != "/" { today.mark(next, "active") }
                            onOpenActivity(next)
                        } label: {
                            HStack { Text("Start"); Image(systemName: "chevron.right").font(Pad.xs) }
                        }.buttonStyle(.padPrimary)
                    } else if let next, next.status == "active" {
                        Button("Done") { today.mark(next, "done") }.buttonStyle(.padSecondary)
                    }
                }
                .padding(.horizontal, 18).padding(.vertical, 16)
                .background {
                    LinearGradient(colors: [Pad.surface, Pad.brand50], startPoint: .leading, endPoint: .trailing)
                        .overlay(alignment: .trailing) { StudyContours().frame(maxWidth: 400).allowsHitTesting(false) }
                }
                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                .overlay { RoundedRectangle(cornerRadius: 16, style: .continuous).strokeBorder(Pad.brand500.opacity(0.18)) }
            }
            if let resumeTitle {
                Button(action: onResume) {
                    Label("Continue from \(resumeDevice) · \(resumeTitle)", systemImage: "ipad.landscape")
                        .lineLimit(1)
                }
                .buttonStyle(.pad(.secondary, small: true))
            }
        }
    }
}

/// The same fine lines as DailySession.tsx. Only drawn inside the Today background.
private struct StudyContours: View {
    var body: some View {
        Canvas { context, size in
            let x = size.width / 400, y = size.height / 80
            var curves = Path()
            for n in 0...16 {
                let i = CGFloat(n)
                curves.move(to: CGPoint(x: 0, y: (30 + i * 6) * y))
                curves.addCurve(to: CGPoint(x: 238 * x, y: (27 + i * 4) * y),
                                control1: CGPoint(x: 100 * x, y: (122 + i * 2) * y),
                                control2: CGPoint(x: 140 * x, y: (-43 + i * 6) * y))
                curves.addCurve(to: CGPoint(x: 415 * x, y: (-18 + i * 4) * y),
                                control1: CGPoint(x: 336 * x, y: (97 + i * 2) * y),
                                control2: CGPoint(x: 355 * x, y: (12 + i * 5) * y))
            }
            context.stroke(curves, with: .color(Pad.brand500.opacity(0.38)), lineWidth: 1)
        }
        .mask(LinearGradient(colors: [.clear, .black], startPoint: .leading, endPoint: UnitPoint(x: 0.65, y: 0)))
        .accessibilityHidden(true)
    }
}
