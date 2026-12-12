import AppKit
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// The drag payload for library items moved onto a folder (`DRAG_TYPE` on the web).
enum LibraryDrag {
    static let prefix = "padsync-items:"
    static func provider(_ ids: [String]) -> NSItemProvider {
        NSItemProvider(object: (prefix + ids.joined(separator: ",")) as NSString)
    }
    static func ids(_ text: String) -> [String]? {
        guard text.hasPrefix(prefix) else { return nil }
        return text.dropFirst(prefix.count).split(separator: ",").map(String.init)
    }

    /// Accepts library items or files dropped on a folder: items move there, files import there.
    static func handle(_ providers: [NSItemProvider], onItems: @escaping ([String]) -> Void, onFiles: @escaping ([URL]) -> Void) -> Bool {
        // Called back on the main actor only (each load hops there before calling them).
        nonisolated(unsafe) let onItems = onItems
        nonisolated(unsafe) let onFiles = onFiles
        var accepted = false
        for p in providers {
            if p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                accepted = true
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    guard let url else { return }
                    Task { @MainActor in onFiles([url]) }
                }
            } else if p.canLoadObject(ofClass: NSString.self) {
                accepted = true
                _ = p.loadObject(ofClass: NSString.self) { s, _ in
                    guard let s = s as? String, let ids = ids(s) else { return }
                    Task { @MainActor in onItems(ids) }
                }
            }
        }
        return accepted
    }
}

/// The round tick that selects a card (shown on hover, while selecting, or when selected).
struct SelectCheck: View {
    let selected: Bool
    let visible: Bool
    let action: () -> Void
    @State private var hovering = false
    var body: some View {
        Button(action: action) {
            Image(systemName: "checkmark")
                .font(Pad.font(10, .bold))
                .foregroundStyle(selected ? Pad.onAccent : .clear)
                .frame(width: 24, height: 24)
                .background(selected ? Pad.accent : Pad.surface, in: Circle())
                .overlay(Circle().strokeBorder(selected ? Pad.accent : hovering ? Pad.brand500 : Pad.borderStrong, lineWidth: 1))
                .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .opacity(selected || visible ? 1 : 0)
        .allowsHitTesting(selected || visible)
        .onHover { hovering = $0 }
        .help(selected ? "Deselect" : "Select")
    }
}

/// "…": the item's menu, as a button (`More actions`).
struct MoreMenu<Items: View>: View {
    @ViewBuilder let items: () -> Items
    var body: some View {
        Menu(content: items) {
            Image(systemName: "ellipsis")
                .font(Pad.font(14, .semibold))
                .foregroundStyle(Pad.textMuted)
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(PadIconButtonStyle(size: 32))
        .menuIndicator(.hidden)
        .fixedSize()
        .help("More actions")
    }
}

/// What every library card shares: selection state, the open and select gestures, the context
/// menu, dragging, and (for folders) taking drops.
struct LibraryCardChrome: ViewModifier {
    let id: String
    let selected: Bool
    let cut: Bool
    let onClick: () -> Void
    let onDoubleClick: () -> Void
    let dragIds: () -> [String]
    var dropFolder: String?
    var onDropItems: (([String]) -> Void)?
    var onDropFiles: (([URL]) -> Void)?
    @Binding var dropTarget: String?

    func body(content: Content) -> some View {
        content
            .opacity(cut ? 0.5 : 1)
            .contentShape(Rectangle())
            .onTapGesture(count: 2, perform: onDoubleClick)
            .simultaneousGesture(TapGesture().onEnded(onClick))
            .onDrag { LibraryDrag.provider(dragIds()) }
            .modifier(FolderDrop(folder: dropFolder, onItems: onDropItems, onFiles: onDropFiles, dropTarget: $dropTarget))
    }
}

/// A folder, breadcrumb or sidebar row that takes library items and files.
struct FolderDrop: ViewModifier {
    let folder: String?
    let onItems: (([String]) -> Void)?
    let onFiles: (([URL]) -> Void)?
    @Binding var dropTarget: String?

    func body(content: Content) -> some View {
        if let folder, let onItems, let onFiles {
            content.onDrop(of: [.fileURL, .plainText], isTargeted: Binding(
                get: { dropTarget == folder },
                set: { on in
                    if on { dropTarget = folder } else if dropTarget == folder { dropTarget = nil }
                }
            )) { providers in
                dropTarget = nil
                return LibraryDrag.handle(providers, onItems: onItems, onFiles: onFiles)
            }
        } else {
            content
        }
    }
}

// MARK: - Cards

/// A notebook in the grid: its page preview over the title and "1 section · Edited 2 min ago".
struct NotebookGridCard<Menu: View>: View {
    let notebook: LibraryNotebook
    let meta: String
    let location: String?
    let thumbs: MacThumbnails
    let stamp: Int64
    let selected: Bool
    let selecting: Bool
    let onToggle: () -> Void
    @ViewBuilder let menu: () -> Menu
    @State private var hovering = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ZStack(alignment: .topTrailing) {
                Color.clear
                    .aspectRatio(16 / 10, contentMode: .fit)
                    .frame(maxWidth: .infinity)
                    .overlay {
                        NotebookThumbView(thumbs: thumbs, notebookId: notebook.id, stamp: stamp)
                            .scaleEffect(hovering ? 1.03 : 1)
                            .animation(.easeOut(duration: 0.3), value: hovering)
                    }
                    .clipped()
                if selected { Pad.brand500.opacity(0.1) }
                if notebook.reading != nil {
                    Label("Book", systemImage: "book")
                        .font(Pad.font(11, .medium))
                        .labelStyle(PadLabelStyle(spacing: 4))
                        .foregroundStyle(Pad.onAccent)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(.black.opacity(0.6), in: Capsule())
                        .padding(10)
                }
            }
            .overlay(alignment: .bottom) { Rectangle().fill(Pad.slate100).frame(height: 1) }
            .overlay(alignment: .topLeading) {
                SelectCheck(selected: selected, visible: hovering || selecting, action: onToggle).padding(10)
            }
            HStack(alignment: .bottom, spacing: 4) {
                VStack(alignment: .leading, spacing: 2) {
                    Text(notebook.title)
                        .font(Pad.baseMedium)
                        .foregroundStyle(Pad.text)
                        .lineLimit(1)
                        .help(notebook.title)
                    if let location {
                        Label(location, systemImage: "folder")
                            .labelStyle(PadLabelStyle(spacing: 4))
                            .font(Pad.xs)
                            .foregroundStyle(Pad.slate500)
                            .lineLimit(1)
                    }
                    Text(meta)
                        .font(Pad.xs)
                        .foregroundStyle(Pad.slate500)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                MoreMenu(items: menu).offset(x: 4, y: 2)
            }
            .padding(.leading, 14)
            .padding(.trailing, 6)
            .padding(.vertical, 10)
        }
        .padCard(hover: true, lift: 2, selected: selected)
        .onHover { hovering = $0 }
    }
}

/// A plain folder: its tile, name and "3 items" (or what's running in it).
struct FolderGridCard<Menu: View>: View {
    let folder: LibraryFolder
    let meta: String
    let activity: String?
    let selected: Bool
    let selecting: Bool
    let dropTarget: Bool
    let onToggle: () -> Void
    @ViewBuilder let menu: () -> Menu
    @State private var hovering = false

    var body: some View {
        HStack(spacing: 12) {
            ZStack {
                PadIconTile(icon: folder.courseCode != nil ? "graduationcap" : "folder",
                            tint: folder.courseCode != nil ? Pad.emerald700 : Pad.brand600,
                            fill: folder.courseCode != nil ? Pad.emerald50 : Pad.brand50)
                    .opacity(hovering || selecting || selected ? 0.35 : 1)
                SelectCheck(selected: selected, visible: hovering || selecting, action: onToggle)
            }
            VStack(alignment: .leading, spacing: 1) {
                Text(folder.name).font(Pad.baseMedium).foregroundStyle(Pad.text).lineLimit(1).help(folder.name)
                HStack(spacing: 6) {
                    if let code = folder.courseCode {
                        PadChip(text: code, capsule: false, color: Pad.slate600)
                    }
                    if let activity {
                        ActivityLabel(text: activity)
                    } else {
                        Text(meta).font(Pad.xs).foregroundStyle(Pad.slate500).lineLimit(1)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            MoreMenu(items: menu)
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 12)
        .padCard(hover: true, selected: selected, dropTarget: dropTarget)
        .onHover { hovering = $0 }
    }
}

/// A course: its tile, code and count, and a "Sources and study pages" row that shows its job.
struct CourseGridCard<Menu: View>: View {
    let folder: LibraryFolder
    let meta: String
    let activity: String?
    let selected: Bool
    let selecting: Bool
    let dropTarget: Bool
    let onToggle: () -> Void
    let onSources: () -> Void
    @ViewBuilder let menu: () -> Menu
    @State private var hovering = false
    @State private var footerHover = false

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                ZStack {
                    PadIconTile(icon: "graduationcap", tint: Pad.emerald700, fill: Pad.emerald50)
                        .opacity(hovering || selecting || selected ? 0.35 : 1)
                    SelectCheck(selected: selected, visible: hovering || selecting, action: onToggle)
                }
                VStack(alignment: .leading, spacing: 1) {
                    Text(folder.name).font(Pad.baseMedium).foregroundStyle(Pad.text).lineLimit(1).help(folder.name)
                    HStack(spacing: 6) {
                        if let code = folder.courseCode {
                            PadChip(text: code, capsule: false, color: Pad.slate600)
                        }
                        Text(meta).font(Pad.xs).foregroundStyle(Pad.slate500).lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                MoreMenu(items: menu)
            }
            .padding(.leading, 16)
            .padding(.trailing, 8)
            .padding(.vertical, 16)
            Rectangle().fill(Pad.slate100).frame(height: 1)
            Button(action: onSources) {
                HStack(spacing: 8) {
                    if let activity {
                        ActivityLabel(text: activity, font: Pad.sm)
                    } else {
                        Image(systemName: "doc").foregroundStyle(Pad.textFaint)
                        Text("Sources and study pages").foregroundStyle(footerHover ? Pad.brand700 : Pad.textMuted)
                    }
                    Spacer(minLength: 4)
                    Image(systemName: "chevron.right").font(Pad.font(11, .semibold)).foregroundStyle(Pad.textFaint)
                }
                .font(Pad.sm)
                .padding(.horizontal, 16)
                .frame(minHeight: 44)
                .background(footerHover ? Pad.slate50 : .clear)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { footerHover = $0 }
        }
        .padCard(hover: true, selected: selected, dropTarget: dropTarget)
        .onHover { hovering = $0 }
    }
}

/// "Processing sources… 3/12 weeks" with a spinning arrow, in brand blue.
struct ActivityLabel: View {
    let text: String
    var font: Font = Pad.xs
    @State private var spin = false
    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.2.circlepath")
                .rotationEffect(.degrees(spin ? 360 : 0))
                .animation(.linear(duration: 1).repeatForever(autoreverses: false), value: spin)
                .onAppear { spin = true }
            Text(text).lineLimit(1)
        }
        .font(font)
        .foregroundStyle(Pad.brand700)
    }
}

/// One row of the list view (`view === "list"`).
struct LibraryListRow<Menu: View>: View {
    let item: MacLibraryModel.Item
    let meta: String
    let location: String?
    let activity: String?
    let selected: Bool
    let selecting: Bool
    let dropTarget: Bool
    let onToggle: () -> Void
    let onSources: (() -> Void)?
    @ViewBuilder let menu: () -> Menu
    @State private var hovering = false

    var body: some View {
        let course: String? = if case .folder(let f) = item { f.courseCode } else { nil }
        HStack(spacing: 12) {
            SelectCheck(selected: selected, visible: hovering || selecting, action: onToggle)
            Image(systemName: course != nil ? "graduationcap" : item.isFolder ? "folder" : (item.notebook?.reading != nil ? "book" : "book.closed"))
                .font(Pad.font(15))
                .foregroundStyle(course != nil ? Pad.emerald700 : item.isFolder ? Pad.brand600 : Pad.slate500)
                .frame(width: 32, height: 32)
                .background(course != nil ? Pad.emerald50 : item.isFolder ? Pad.brand50 : Pad.slate100, in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            VStack(alignment: .leading, spacing: 1) {
                Text(item.name).font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(1)
                if let location { Text("In \(location)").font(Pad.xs).foregroundStyle(Pad.slate500).lineLimit(1) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if let activity {
                ActivityLabel(text: activity)
            } else {
                Text(meta).font(Pad.xs).foregroundStyle(Pad.slate500).lineLimit(1)
            }
            if let onSources {
                Button("Sources", action: onSources).buttonStyle(.pad(.ghost, small: true))
            }
            MoreMenu(items: menu)
        }
        .padding(.leading, 12)
        .padding(.trailing, 8)
        .padding(.vertical, 6)
        .background(selected || dropTarget ? Pad.brand50 : hovering ? Pad.slate50 : .clear)
        .onHover { hovering = $0 }
    }
}

/// A Continue card: a small preview beside the title, where it is and when it was edited.
struct ContinueCard: View {
    let notebook: LibraryNotebook
    let location: String?
    /// When it was last edited (ms since 1970), shown short and relative, exact on hover (P-41).
    let editedAt: Int64
    let thumbs: MacThumbnails
    let stamp: Int64

    var body: some View {
        HStack(spacing: 12) {
            NotebookThumbView(thumbs: thumbs, notebookId: notebook.id, stamp: stamp)
                .frame(width: 80, height: 56)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Pad.slate100, lineWidth: 1))
            VStack(alignment: .leading, spacing: 2) {
                Text(notebook.title).font(Pad.smMedium).foregroundStyle(Pad.text).lineLimit(1).help(notebook.title)
                if let location {
                    Label(location, systemImage: "folder")
                        .labelStyle(PadLabelStyle(spacing: 4))
                        .font(Pad.xs)
                        .foregroundStyle(Pad.slate500)
                        .lineLimit(1)
                }
                PadRelativeDate(date: Date(timeIntervalSince1970: Double(editedAt) / 1000)).font(Pad.xs).foregroundStyle(Pad.slate500).lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(10)
        .frame(minHeight: 64)
        .padCard(hover: true)
        .contentShape(Rectangle())
    }
}

/// "Courses 2": a group's heading with its count.
struct GroupHeading: View {
    let label: String
    let count: Int
    var body: some View {
        HStack(spacing: 8) {
            Text(label).font(Pad.font(14, .semibold)).foregroundStyle(Pad.slate700)
            PadChip(text: "\(count)")
        }
    }
}
