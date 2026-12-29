import PadModel
import QuickLookThumbnailing
import SwiftUI

/// A heading in the course's file list and the files under it.
struct MacSourceGroup: Identifiable {
    typealias File = MacSourcesModel.SourceItem
    /// Files with no week come after the weeks. The course's own (textbooks, the syllabus) come last.
    enum Place: Hashable { case week(Int), unsorted, course }

    let id: Place
    let title: String
    var detail = ""
    var dates = ""
    let files: [File]

    /// Search and filters limit the group action. Ticks are for the next processing run.
    func sortable(_ inspection: SourceInspectionData?) -> [String] {
        guard id == .unsorted else { return [] }
        let eligible = Set((inspection?.runFiles ?? []).filter { $0.canAssign == true }.map(\.id))
        return files.filter { eligible.contains($0.id) }.map(\.id)
    }

    /// The latest week first, as on the Overview. `pages` are the weeks with a published page: they keep their
    /// heading without any files.
    static func all(_ files: [File], weeks: [MacTeachingWeek], assigned: [String: Int], pages: Set<Int> = []) -> [MacSourceGroup] {
        let places = Dictionary(grouping: files) { file -> Place in
            if file.textbook { return .course }
            if let week = assigned[file.id], week > 0 { return .week(week) }
            return file.sourceClass == "admin" || file.supplementary ? .course : .unsorted
        }
        let numbers = places.keys.reduce(into: pages) { all, place in
            if case .week(let n) = place { all.insert(n) }
        }
        var groups = numbers.filter { $0 > 0 }.sorted(by: >).map { n in
            let week = weeks.first { $0.id == n }, name = "Week \(n)"
            return MacSourceGroup(id: .week(n), title: name, detail: week.map { $0.label == name ? "" : $0.label } ?? "",
                                  dates: week?.dates ?? "", files: places[.week(n)] ?? [])
        }
        if let loose = places[.unsorted] { groups.append(.init(id: .unsorted, title: "No week yet", files: loose)) }
        if let shared = places[.course] { groups.append(.init(id: .course, title: "Whole course", files: shared)) }
        return groups
    }
}

/// The course's files under their teaching weeks, in the rows of the Overview's list. A week's published pages
/// are on its heading, and ticking the heading takes all its files.
struct MacSourceList<Links: View, WeekMenu: View, FileMenu: View>: View {
    typealias File = MacSourcesModel.SourceItem
    let groups: [MacSourceGroup]
    @Binding var selection: MacSourceSelection
    let rows: [String: SourceInspectionData.Row]
    let refused: [String: String]
    /// A run is going: it has its files already.
    let locked: Bool
    let starting: String?
    /// A week to bring to the top.
    @Binding var target: Int?
    let url: (File) -> URL?
    let open: (File) -> Void
    let sortable: [String]
    let sortHelp: String
    let sort: () -> Void
    @ViewBuilder let links: (Int) -> Links
    @ViewBuilder let weekMenu: (Int) -> WeekMenu
    @ViewBuilder let fileMenu: (File) -> FileMenu
    /// Beside the run in a small window. Names get the room that sizes would take.
    @State private var narrow = false

    private var weeks: [MacSourceGroup] {
        groups.filter { if case .week = $0.id { true } else { false } }
    }
    /// The target once its heading is here: ⌘K can ask for a week before the files have loaded.
    private var reachable: Int? { target.flatMap { week in groups.contains { $0.id == .week(week) } ? week : nil } }
    private func ticked(_ file: File) -> Bool { selection.checked(file, row: rows[file.id]) }
    private func tickable(_ file: File) -> Bool { file.selectable && refused[file.id] == nil }

    var body: some View {
        let selecting = groups.contains { $0.files.contains(where: ticked) }
        ScrollViewReader { scroll in
            VStack(alignment: .leading, spacing: 8) {
                // Fewer weeks than this fit in the window.
                if weeks.count > 4 { strip { move(scroll, to: $0) } }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 0, pinnedViews: .sectionHeaders) {
                        ForEach(groups) { group in
                            // The heading itself moves while it's pinned, so it can't be scrolled to.
                            Color.clear.frame(height: 1).id(SourceMark(place: group.id))
                            Section {
                                ForEach(group.files) { file in
                                    if file.id != group.files.first?.id { Rectangle().fill(Pad.slate100).frame(height: 1) }
                                    row(file, selecting: selecting)
                                }
                                Color.clear.frame(height: 18)
                            } header: { heading(group) }
                        }
                    }.padding(.bottom, 22)
                }.scrollBounceBehavior(.basedOnSize).onGeometryChange(for: Bool.self) { $0.size.width < 480 } action: { narrow = $0 }
            }
            .onChange(of: reachable, initial: true) { _, week in
                guard let week else { return }
                target = nil
                // The list lays out first when it opens at a week.
                DispatchQueue.main.async { move(scroll, to: .week(week)) }
            }
        }
    }

    private func move(_ scroll: ScrollViewProxy, to place: MacSourceGroup.Place) {
        guard groups.contains(where: { $0.id == place }) else { return }
        let mark = SourceMark(place: place)
        scroll.scrollTo(mark, anchor: .top)
        // The first pass goes by estimated heights. The rows are measured once they're on screen.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { scroll.scrollTo(mark, anchor: .top) }
    }

    /// Every week, one click away. Weeks with files that wait are in the accent colour.
    private func strip(_ go: @escaping (MacSourceGroup.Place) -> Void) -> some View {
        HStack(spacing: 2) {
            Text("Week").font(Pad.xs).foregroundStyle(Pad.textMuted).padding(.leading, 12).padding(.trailing, 4)
            ForEach(weeks.reversed()) { group in
                if case .week(let n) = group.id {
                    let waiting = group.files.contains(where: \.needsProcessing)
                    Button { go(group.id) } label: {
                        Text("\(n)").font(Pad.numbers(13, waiting ? .semibold : .regular))
                            .foregroundStyle(waiting ? Pad.brand700 : Pad.textMuted)
                    }.buttonStyle(.padIcon(size: 28)).help(group.detail.isEmpty ? group.title : group.title + " · " + group.detail)
                        .accessibilityLabel(group.title)
                }
            }
        }
    }

    private func heading(_ group: MacSourceGroup) -> some View {
        let files = group.files.filter(tickable), on = files.filter(ticked).count
        return HStack(spacing: 0) {
            ZStack {
                if !files.isEmpty {
                    Toggle("Select " + group.title, isOn: Binding(get: { on == files.count }, set: {
                        selection.set(group.files, selected: $0, refused: refused)
                    })).toggleStyle(PadToggleStyle(iconOnly: true, mixed: on > 0 && on < files.count, round: true))
                        .disabled(locked).help(on == files.count ? "Deselect \(group.title)" : "Select every file in \(group.title)")
                }
            }.frame(width: SourceRowMetrics.tick)
            HStack(alignment: .firstTextBaseline, spacing: 9) {
                Text(group.title).font(Pad.font(16, .semibold)).foregroundStyle(Pad.text).fixedSize()
                    .accessibilityAddTraits(.isHeader)
                Text(group.detail).font(Pad.sm).foregroundStyle(Pad.textMuted).help(group.dates)
            }
            Spacer(minLength: 14)
            if case .week(let n) = group.id {
                HStack(spacing: 16) { links(n) }.buttonStyle(PadRowStyle(link: true)).fixedSize().padding(.trailing, 10)
                MoreMenu { weekMenu(n) }.padding(.trailing, 8)
            } else if group.id == .unsorted {
                Button(sortable.isEmpty ? "Sort with AI" : "Sort with AI · \(sortable.count)", action: sort)
                    .buttonStyle(PadRowStyle(link: true)).disabled(locked || sortable.isEmpty)
                    .help(sortHelp).padding(.trailing, 12)
            }
        }.lineLimit(1).frame(height: 44).background(Pad.chrome)
    }

    private func row(_ file: File, selecting: Bool) -> some View {
        SourceFileRow(file: file, note: note(file), ticked: ticked(file), selecting: selecting, narrow: narrow, locked: locked || !tickable(file),
                      starting: starting == file.id, tick: tickable(file) ? { selection.set(file, selected: $0) } : nil,
                      url: { url(file) }, open: { open(file) }) { fileMenu(file) }
    }

    /// Why a file isn't in the run, or what went wrong with it. Nothing for a file that's fine.
    private func note(_ file: File) -> String? {
        guard file.status != "supplementary" else { return nil }
        if !ticked(file) {
            if let reason = refused[file.id] { return reason }
            switch rows[file.id]?.reason ?? "" {
            case "", "Not selected": break
            case "Assign a week", "Check uncertain week match", "Outside selected weeks": return "Not in automatic updates. Tick it to read it now."
            case let reason: return reason
            }
        }
        return file.readingIssue
    }
}

/// Where a heading starts in the list. The `ForEach` has the bare place as its own id.
private struct SourceMark: Hashable { let place: MacSourceGroup.Place }

/// The columns of the Overview's list rows (`ListRowNSView`).
private enum SourceRowMetrics {
    static let tick: CGFloat = 48
    /// The least a row takes. In a narrow list a long name with a note under it needs more.
    static let height: CGFloat = 60
    /// A slide fills its width, a sheet of paper its height.
    static let page = CGSize(width: 48, height: 40)
}

private struct SourceFileRow<Items: View>: View {
    let file: MacSourcesModel.SourceItem
    let note: String?
    let ticked, selecting, narrow, locked, starting: Bool
    let tick: ((Bool) -> Void)?
    let url: () -> URL?
    let open: () -> Void
    @ViewBuilder let menu: () -> Items
    @State private var hovering = false

    /// Read files say nothing. The rest have a word for it.
    private var state: (label: String, color: Color, fill: Color)? {
        switch file.status {
        case "processed": file.noMatches ? (file.statusLabel, Pad.amber700, Pad.amber50) : nil
        case "new": (file.statusLabel, Pad.brand700, ticked ? Pad.surface : Pad.brand50)
        case "changed": ("Revised", Pad.amber700, Pad.amber50)
        case "failed": (file.statusLabel, Pad.rose700, Pad.rose50)
        default: (file.statusLabel, Pad.slate500, Pad.slate100)
        }
    }

    var body: some View {
        HStack(spacing: 0) {
            ZStack {
                if let tick {
                    Toggle((file.status == "processed" ? "Read again " : "Include ") + file.name, isOn: Binding(get: { ticked }, set: { tick($0) }))
                        .toggleStyle(PadToggleStyle(iconOnly: true, round: true)).disabled(locked)
                        .opacity(ticked || selecting || hovering ? 1 : 0)
                }
            }.frame(width: SourceRowMetrics.tick)
            Button(action: open) {
                HStack(spacing: narrow ? 8 : 14) {
                    SourcePagePreview(version: file.id + file.fingerprint, icon: file.icon, url: url)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(file.name).font(Pad.font(14, .medium)).foregroundStyle(Pad.text).truncationMode(.middle)
                            .lineLimit(narrow ? 2 : 1)
                        if let note {
                            Text(note).font(Pad.xs).foregroundStyle(file.status == "failed" ? Pad.rose700 : Pad.textMuted).help(note)
                                .lineLimit(2)
                        }
                    }.frame(maxWidth: .infinity, alignment: .leading)
                    if let state { PadChip(text: state.label, capsule: false, color: state.color, fill: state.fill).fixedSize() }
                    if starting { ProgressView() }
                    if !narrow {
                        Text(ByteCountFormatter.string(fromByteCount: file.sizeBytes, countStyle: .file))
                            .font(Pad.sm).monospacedDigit().foregroundStyle(Pad.slate500).fixedSize().frame(minWidth: 62, alignment: .trailing)
                    }
                }.lineLimit(1).padding(.vertical, 5).frame(minHeight: SourceRowMetrics.height).contentShape(Rectangle())
            }.buttonStyle(.plain).help(file.path).accessibilityLabel(file.name + ", " + file.statusLabel)
            MoreMenu(items: menu).padding(.horizontal, 8)
        }
        .background(ticked ? Pad.brand50 : hovering ? Pad.slate50 : .clear)
        .onHover { hovering = $0 }
        .padContextMenu(items: menu)
    }
}

/// The file's first page, as the Overview's rows show a notebook's (L-208). Its type's icon until that's drawn,
/// and for a file that isn't on this Mac.
private struct SourcePagePreview: View {
    let version: String
    let icon: String
    let url: () -> URL?
    @State private var page: NSImage?
    private static let pages = NSCache<NSString, NSImage>()

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 4, style: .continuous)
        ZStack {
            if let page = page ?? Self.pages.object(forKey: version as NSString) {
                Image(nsImage: page).resizable().scaledToFit().background(Pad.paper)
                    .clipShape(shape).overlay(shape.strokeBorder(Pad.cardBorder))
            } else {
                Image(systemName: icon).font(Pad.font(16)).foregroundStyle(Pad.slate500)
            }
        }
        .frame(width: SourceRowMetrics.page.width, height: SourceRowMetrics.page.height).accessibilityHidden(true)
        .task(id: version) {
            page = Self.pages.object(forKey: version as NSString)
            guard page == nil, let url = url() else { return }
            let request = QLThumbnailGenerator.Request(fileAt: url, size: SourceRowMetrics.page, scale: 2, representationTypes: .thumbnail)
            guard let made = try? await QLThumbnailGenerator.shared.generateBestRepresentation(for: request), !Task.isCancelled else { return }
            Self.pages.setObject(made.nsImage, forKey: version as NSString)
            page = made.nsImage
        }
    }
}

extension MacSourcesModel.SourceItem {
    var icon: String {
        switch previewKind {
        case .pdf: "doc.richtext"
        case .markdown, .text: "doc.text"
        case .image: "photo"
        case .video: "video"
        case .audio: "waveform"
        case .other: "doc"
        }
    }
}
