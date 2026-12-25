import SwiftUI

/// Today (plan 3.3, 6.5): this iPad's Continue first, then the day's study items with their reason
/// and time (Start / Done / Skip), then — separately, and only on request — continuing where the
/// Mac or iPhone left off. Due cards are information here: the iPhone reviews them.
struct TodayView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var notice: String?
    @State private var lastOpen: String?

    private var showing: Bool { model.openNotebook == nil && scenePhase == .active }

    var body: some View {
        let today = model.today
        List {
            if let id = lastOpen, let nb = model.library.notebook(id) {
                Section("Continue") {
                    Button { model.open(notebook: id) } label: {
                        HStack(spacing: 16) {
                            Image(systemName: "pencil.and.scribble").font(.title2)
                                .frame(width: 48, height: 48).background(Color.surface, in: .rect(cornerRadius: 12))
                            Text(nb.title).font(.title3.weight(.semibold)).foregroundStyle(Color.primary).lineLimit(2)
                            Spacer()
                            Image(systemName: "arrow.right").accessibilityHidden(true)
                        }
                        .foregroundStyle(Color.brand)
                        .padding(.vertical, 10)
                        .contentShape(Rectangle())
                    }
                    .listRowBackground(Color.selectionFill)
                    .accessibilityIdentifier("today.continue")
                }
            }
            Section {
                if !today.loaded {
                    ProgressView()
                } else {
                    ForEach(today.activities) { a in ActivityRow(activity: a, destination: today.destination(a, library: model.library)) { open(a) } }
                }
            } header: {
                let remaining = today.activities.filter { $0.status != "done" && $0.status != "skipped" }
                let minutes = remaining.reduce(0) { $0 + $1.estimatedMinutes }
                HStack {
                    Text("Today's study")
                    Spacer()
                    if remaining.count > 1 && minutes > 0 { Text("About \(minutes) min").font(.subheadline).foregroundStyle(Color.quiet) }
                }
            } footer: {
                let due = model.cards.queue.counts
                if due.due + due.fresh > 0 {
                    Text("\(due.due) cards due and \(due.fresh) new: review them on your iPhone.")
                }
            }
            if today.remote != nil {
                Section {
                    RemoteSessionRow(session: today.remote!, library: model.library) { continueRemote() }
                } header: {
                    Text("Continue from another device")
                }
            }
        }
        .scrollContentBackground(.hidden)
        .background(Color.chrome)
        .navigationTitle("Today")
        .overlay(alignment: .bottom) {
            if let notice {
                Text(notice).font(.callout).padding(14).glassEffect(.regular, in: .rect(cornerRadius: 14)).padding()
                    .task(id: notice) {
                        try? await Task.sleep(for: .seconds(6))
                        self.notice = nil
                    }
            }
        }
        // Again when the notebook over it closes and when you come back to the app: Continue is the
        // notebook you just left, and the plan is the day's.
        .task(id: showing) {
            guard showing else { return }
            lastOpen = try? await model.database.writer.read { try AppDatabase.lastOpenNotebookId($0) }
            await today.refresh(newPerDay: model.cards.newPerDay)
        }
        .refreshable { await today.refresh(newPerDay: model.cards.newPerDay) }
    }

    private func open(_ a: DailyActivity) {
        switch model.today.destination(a, library: model.library) {
        case .notebook(let id, let target):
            model.today.mark(a, "active")
            model.open(notebook: id, at: target)
        case .phone(let why), .mac(let why):
            notice = why
        }
    }

    private func continueRemote() {
        Task {
            guard let r = await model.today.resolveRemote(library: model.library) else { return }
            if let id = r.notebookId { model.open(notebook: id, at: r.target) }
            notice = r.notice
        }
    }
}

private struct ActivityRow: View {
    @Environment(AppModel.self) private var model
    let activity: DailyActivity
    let destination: TodayModel.Destination
    let start: () -> Void

    var body: some View {
        let finished = activity.status == "done" || activity.status == "skipped"
        HStack(alignment: .top, spacing: 14) {
            // The icon and its lines read as one item, so the row's swipe actions have one target.
            HStack(alignment: .top, spacing: 14) {
                Image(systemName: symbol).font(.title3).foregroundStyle(finished ? Color.secondary : Color.brand).frame(width: 28)
                VStack(alignment: .leading, spacing: 4) {
                    Text(activity.title).font(.headline).strikethrough(activity.status == "done")
                    Text("\(activity.reason) · about \(activity.estimatedMinutes) min").font(.subheadline).foregroundStyle(.secondary)
                    if case .mac(let why) = destination { Text(why).font(.footnote).foregroundStyle(.secondary) }
                    if case .phone(let why) = destination { Text(why).font(.footnote).foregroundStyle(.secondary) }
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44)
            .accessibilityElement(children: .combine)
            Spacer()
            if finished {
                Text(activity.status == "done" ? "Done" : "Skipped").font(.footnote).foregroundStyle(.secondary)
            } else {
                HStack(spacing: 8) {
                    if case .notebook = destination {
                        Button(activity.status == "active" ? "Continue" : "Start", action: start).buttonStyle(.borderedProminent)
                    }
                    Menu {
                        Button("Done", systemImage: "checkmark") { model.today.mark(activity, "done") }
                        Button("Skip today", systemImage: "forward") { model.today.mark(activity, "skipped") }
                    } label: { Image(systemName: "ellipsis.circle").font(.title3) }
                    .accessibilityLabel("More for \(activity.title)")
                }
            }
        }
        .padding(.vertical, 4)
        .opacity(finished ? 0.6 : 1)
        // Swipe left for Done and Skip, as well as the ⋯ menu (M-174).
        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
            if !finished {
                Button("Done", systemImage: "checkmark") { model.today.mark(activity, "done") }.tint(.green)
                Button("Skip", systemImage: "forward") { model.today.mark(activity, "skipped") }.tint(.gray)
            }
        }
    }

    private var symbol: String {
        switch activity.kind {
        case "cards": "rectangle.on.rectangle.angled"
        case "follow-up": "arrow.uturn.backward.circle"
        case "recite-gap": "lightbulb"
        case "exam-prep": "timer"
        case "diagnostic": "stethoscope"
        case "practice": "figure.run"
        default: "sparkles"
        }
    }
}

private struct RemoteSessionRow: View {
    let session: JSONValue
    let library: LibraryModel
    let resume: () -> Void

    var body: some View {
        let nb = session["notebookId"]?.string.flatMap { library.notebook($0) }
        let device = switch session["sourceDeviceKind"]?.string { case "phone": "iPhone"; case "ipad": "other iPad"; default: "Mac" }
        let at = Date(timeIntervalSince1970: (session["at"]?.double ?? 0) / 1000)
        Button(action: resume) {
            VStack(alignment: .leading, spacing: 4) {
                Label("Continue from your \(device)", systemImage: "arrow.triangle.turn.up.right.diamond")
                Text("\(nb?.title ?? "A notebook not on this iPad yet") · \(at.formatted(.relative(presentation: .named)))")
                    .font(.footnote).foregroundStyle(.secondary)
            }
        }
        .accessibilityIdentifier("today.remote")
    }
}
