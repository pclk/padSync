import PadModel
import SwiftUI

/// The cross-folder shortcuts are independent of the selection in the folder below them.
struct LibraryContinue<MenuContent: View, Actions: View>: View {
    let app: MacAppModel
    let width: CGFloat
    let preferences: LibraryPersonalization
    let allRecent: () -> Void
    let newCourse: () -> Void
    @ViewBuilder let menu: (LibraryNotebook) -> MenuContent
    @ViewBuilder let actions: () -> Actions
    @AppStorage("padsync.resume.dismissed") private var resumeDismissed = ""
    private var model: MacLibraryModel { app.library }

    var body: some View {
        let items = recent
        let columns = width < 740 ? 2 : 3
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                if !items.isEmpty { Text("Continue").font(Pad.font(19, .semibold)) }
                Spacer()
                actions()
                if model.snapshot.nonShelfCount > 0 {
                    Button(action: allRecent) { Label("All recent", systemImage: "clock") }
                        .buttonStyle(.plain).foregroundStyle(Pad.brand700)
                }
            }
            if !items.isEmpty {
                HStack(spacing: 12) {
                    ForEach(items.prefix(columns)) { nb in
                        HStack(spacing: 6) {
                            Button { resume(nb) } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: model.ipadNotebookId == nb.id ? "ipad" : "book.closed.fill")
                                        .font(.system(size: 19)).foregroundStyle(Pad.brand700)
                                        .frame(width: 36, height: 40).background(Pad.current, in: RoundedRectangle(cornerRadius: 9))
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(nb.title).font(Pad.smMedium)
                                        Text((model.ipadNotebookId == nb.id ? "On iPad" : location(nb)) + " · " + edited(nb))
                                            .font(Pad.xs).foregroundStyle(Pad.textMuted)
                                    }.lineLimit(1)
                                }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                            }.buttonStyle(.plain).onDrag { LibraryDrag.provider([nb.id]) }
                            MoreMenu { menu(nb) }
                        }.padding(10).padCard(radius: 12).padContextMenu { menu(nb) }
                    }
                }
            }
            if model.snapshot.loaded && !model.snapshot.folders.contains(where: { $0.courseCode != nil }) {
                HStack(spacing: 14) {
                    LibraryFolderIcon(code: "").frame(width: 56, height: 50)
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Set up your first course").font(Pad.baseMedium)
                        Text("Keep lecture notes, PDFs and tutorials together.").foregroundStyle(Pad.textMuted)
                    }
                    Spacer()
                    Button(action: newCourse) { Label("New course", systemImage: "plus") }.buttonStyle(.padSecondary)
                }.padding(14).padCard(radius: 14)
            }
        }.padding(.bottom, 8)
    }

    private var recent: [LibraryNotebook] {
        // Keep the complete selectable grid below. Filter before ranking so a busy
        // top level cannot crowd out every cross-folder shortcut.
        let visible = Set((model.snapshot.notebooksByFolder[""] ?? []).map(\.id)).union(preferences.pins)
        var items = model.continueNotebooks(limit: 3, excluding: visible)
        let handoff = app.today.remoteKey == resumeDismissed ? nil : app.today.remote?["notebookId"]?.string
        for id in [model.ipadNotebookId, handoff].compactMap({ $0 }) {
            guard !visible.contains(id), let nb = model.snapshot.notebookMap[id], !nb.onShelf, !model.isArchived(nb) else { continue }
            items.removeAll { $0.id == id }
            items.insert(nb, at: 0)
        }
        return items
    }

    private func location(_ nb: LibraryNotebook) -> String {
        let folder = model.snapshot.folderMap[nb.folderId ?? ""]
        return folder?.courseCode ?? folder?.name ?? "Library"
    }

    private func edited(_ nb: LibraryNotebook) -> String {
        Library.edited(model.snapshot.edited[nb.id] ?? nb.createdAt, now: Int64(Date.now.timeIntervalSince1970 * 1000))
            .text.replacingOccurrences(of: "Edited ", with: "")
    }

    private func resume(_ nb: LibraryNotebook) {
        if app.today.remote?["notebookId"]?.string == nb.id { app.resumeSession() }
        else { app.openNotebook(nb.id) }
    }

}

struct LibraryPins<MenuContent: View>: View {
    let app: MacAppModel
    let notebooks: [LibraryNotebook]
    let preferences: LibraryPersonalization
    @ViewBuilder let menu: (LibraryNotebook) -> MenuContent

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Pinned").font(Pad.font(19, .semibold))
                Spacer()
                Image(systemName: "pin").foregroundStyle(Pad.textMuted)
            }
            ScrollView(.horizontal) {
                LazyHStack(spacing: 22) {
                    ForEach(notebooks) { nb in
                        let parent = app.library.snapshot.folderMap[nb.folderId ?? ""]
                        let location = parent?.courseCode ?? parent?.name ?? "Library"
                        HStack(spacing: 12) {
                            Button { app.openNotebook(nb.id) } label: {
                                HStack(spacing: 12) {
                                    if let style = preferences.cover(for: nb.id, blank: app.library.snapshot.blankNotebooks.contains(nb.id)) {
                                        LibraryCover(title: nb.title, subtitle: location, style: style).frame(width: 92, height: 126)
                                    } else {
                                        NotebookThumbView(thumbs: app.thumbs, notebookId: nb.id,
                                                          stamp: app.library.snapshot.thumbStamps[nb.id] ?? nb.createdAt, kind: .cover)
                                            .frame(width: 92, height: 126).clipShape(RoundedRectangle(cornerRadius: 6))
                                    }
                                    VStack(alignment: .leading, spacing: 6) {
                                        Text(nb.title).font(Pad.smMedium).lineLimit(2)
                                        Text(location).font(Pad.xs).foregroundStyle(Pad.textMuted).lineLimit(1)
                                        PadRelativeDate(date: Date(timeIntervalSince1970: Double(app.library.snapshot.edited[nb.id] ?? nb.createdAt) / 1000))
                                            .font(Pad.xs).foregroundStyle(Pad.textMuted)
                                    }
                                }
                            }.buttonStyle(.plain).onDrag { LibraryDrag.provider([nb.id]) }
                            Spacer(minLength: 0)
                            MoreMenu { menu(nb) }
                        }.frame(width: 256).padContextMenu { menu(nb) }
                    }
                }.padding(.vertical, 8)
            }.frame(height: 148)
        }
    }
}
