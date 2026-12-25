import PadModel
import SwiftUI

/// The top bar of the Library and of a course's tools: history, where you are, then the screen's own
/// controls. Both screens use it, so a course's tabs switch between them without moving anything.
struct LibraryBar<Crumb: View, Actions: View>: View {
    let app: MacAppModel
    let compact: Bool
    let path: [LibraryFolder]
    /// At the top of the Library, which then has no link to itself.
    var root = false
    var recent = false
    /// Opens the course from its own name in the path. Its Overview is already there, so it passes none.
    var openCurrent: (() -> Void)?
    /// The link to a folder above, from its ID and name. The Library's ID is "".
    @ViewBuilder let crumb: (String, String) -> Crumb
    @ViewBuilder let actions: Actions

    var body: some View {
        HStack(spacing: compact ? 8 : 14) {
            LibraryArrows(app: app)
            HStack(spacing: 4) {
                if root && !recent {
                    Text("Library").font(.system(size: 16, weight: .semibold))
                } else {
                    crumb("", "Library")
                    if recent { Image(systemName: "chevron.right"); Text("Recent") }
                    ForEach(path) { f in
                        let name = f.courseCode ?? f.name
                        Image(systemName: "chevron.right").font(.system(size: 10, weight: .medium)).foregroundStyle(Pad.slate500)
                        if f.id != path.last?.id { crumb(f.id, name) }
                        else if let openCurrent {
                            Button(action: openCurrent) { current(name) }.buttonStyle(.plain).help("Course overview")
                        } else { current(name) }
                    }
                }
            }.lineLimit(1).foregroundStyle(Pad.text)
            Spacer(minLength: 0)
            actions
        }
        .padding(.horizontal, compact ? 14 : 24).frame(height: 72)
        .background(WindowDragArea())
    }

    private func current(_ name: String) -> some View {
        Text(name).font(.system(size: 15, weight: .semibold))
    }
}

/// A course's tabs and title, under the bar on its Overview and in every tool. The page beneath has
/// the same margin (`LibraryGridMetrics.courseInset`).
struct CourseHeader<Actions: View>: View {
    let app: MacAppModel
    let course: LibraryFolder
    var selection = "Overview"
    var week: MacTeachingWeek?
    var onSelect: ((String) -> Void)?
    @ViewBuilder let actions: Actions

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            CourseNavigation(app: app, course: course.id, selection: selection, onSelect: onSelect)
            HStack(spacing: 12) {
                Text(course.name).font(.system(size: 26, weight: .semibold)).tracking(-0.65)
                    .foregroundStyle(Pad.text).layoutPriority(1)
                if let code = course.courseCode, code != course.name {
                    Label(code, systemImage: "graduationcap").font(.system(size: 13, weight: .medium))
                        .foregroundStyle(LibraryStyle.tint(code)).padding(.horizontal, 9).padding(.vertical, 4)
                        .background(Pad.slate100, in: Capsule()).fixedSize()
                }
                if let week {
                    HStack(spacing: 8) {
                        Text("Week \(week.id)").font(Pad.smMedium).foregroundStyle(Pad.brand700).fixedSize()
                        if week.label != "Week \(week.id)" { Text(week.label).font(Pad.smMedium).foregroundStyle(Pad.text) }
                        Text(week.dates).font(Pad.sm).foregroundStyle(Pad.textMuted)
                    }
                }
                Spacer(minLength: 0)
                actions
            }
            .lineLimit(1).frame(height: 32)
        }
        .frame(maxWidth: LibraryGridMetrics.maxWidth, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 14)
    }
}

/// The folder is the course overview. Keep the same destinations when opening a tool.
struct CourseNavigation: View {
    let app: MacAppModel
    let course: String
    var selection = "Overview"
    var onSelect: ((String) -> Void)?

    /// The tab a page opens from, for the pages without a tab of their own. The tab leads back from them.
    static func tab(of panel: String) -> String {
        switch panel {
        case "Review", "Inspector": "Pipeline"
        case "Run log": "Activity"
        case "Topics": "Study"
        default: panel
        }
    }

    private func choose(_ panel: String) {
        app.showCourse(course, panel: panel)
        onSelect?(panel)
    }

    var body: some View {
        // Only when an edit to pages you already have waits for you. Sources leads with it.
        let reviews = app.sources.reviewCounts[course] ?? 0
        HStack(spacing: 10) {
            PadSegmented(selection: Binding(get: { Self.tab(of: selection) }, set: choose), items: [
                .init(value: "Overview", label: "Overview", icon: "square.grid.2x2", help: "Course notebooks and folders"),
                .init(value: "Pipeline", label: reviews > 0 ? "Sources (\(reviews))" : "Sources", icon: "doc.on.doc",
                      help: reviews > 0 ? "\(plural(reviews, "proposed change")) to preview" : "Files and course updates"),
                .init(value: "Activity", label: app.sources.liveRun(courseId: course) ? "Live activity" : "AI activity", icon: "waveform", help: "Processing history"),
                .init(value: "Study", label: "Study", icon: "book", help: "Practice, topics, print and offline")
            ])
            Spacer(minLength: 0)
            Button { choose("Settings") } label: { Image(systemName: "gearshape") }
                .buttonStyle(.padIcon(size: 28, active: selection == "Settings"))
                .help("Course settings").accessibilityLabel("Course settings")
        }.lineLimit(1)
    }
}
