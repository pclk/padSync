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
        VStack(alignment: .leading, spacing: 18) {
            if !items.isEmpty {
                HStack {
                    Text("Continue").modifier(LibraryHeading())
                    Spacer()
                    actions()
                    if items.count > columns {
                        Button(action: allRecent) {
                            Label("All recent", systemImage: "chevron.right")
                        }.buttonStyle(.plain).foregroundStyle(Pad.brand700)
                    }
                }
                if items.count == 1, let first = items.first {
                    HStack(spacing: 32) {
                        thumbnail(first).frame(maxWidth: 420)
                        VStack(alignment: .leading, spacing: 12) {
                            if model.ipadNotebookId == first.id { Text("On your iPad").foregroundStyle(Pad.brand700) }
                            Text(first.title).font(Pad.font(24, .semibold)).lineLimit(2)
                            Text(plural(model.snapshot.pages[first.id] ?? 0, "section") + " · " + edited(first))
                                .font(Pad.sm).foregroundStyle(Pad.textMuted)
                            Button { resume(first) } label: { Label("Open notebook", systemImage: "arrow.up.right") }
                                .buttonStyle(LibraryPill(primary: true))
                        }.frame(maxWidth: .infinity, alignment: .leading)
                        MoreMenu { menu(first) }
                    }.padding(22).background(Pad.slate50, in: RoundedRectangle(cornerRadius: 18))
                } else {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 24), count: columns), spacing: 20) {
                        ForEach(items.prefix(columns)) { nb in
                            VStack(alignment: .leading, spacing: 9) {
                                thumbnail(nb)
                                HStack(spacing: 6) {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(nb.title).font(Pad.baseMedium).lineLimit(1)
                                        Text(location(nb) + " · " + edited(nb)).font(Pad.xs).foregroundStyle(Pad.textMuted).lineLimit(1)
                                    }.onTapGesture { resume(nb) }
                                    Spacer(minLength: 0)
                                    if model.ipadNotebookId == nb.id {
                                        Label("On iPad", systemImage: "ipad").font(Pad.xs).foregroundStyle(Pad.brand700)
                                    }
                                    MoreMenu { menu(nb) }
                                }
                            }
                        }
                    }
                }
            }
            if model.snapshot.courses.isEmpty && model.snapshot.loaded && !items.isEmpty {
                Text("Courses").font(Pad.font(20, .semibold)).padding(.top, 10)
                HStack(spacing: 22) {
                    LibraryFolderIcon(code: "").frame(width: 87, height: 76)
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Set up your first course").font(Pad.baseMedium)
                        Text("Keep lecture notes, PDFs and tutorials together.").foregroundStyle(Pad.textMuted)
                    }
                    Spacer()
                    Button(action: newCourse) { Label("New course", systemImage: "plus") }.buttonStyle(.padSecondary)
                }.padding(24).overlay(RoundedRectangle(cornerRadius: 16).strokeBorder(Pad.borderStrong, style: StrokeStyle(dash: [4])))
            }
        }.padding(.bottom, items.isEmpty ? 0 : 14)
    }

    private var recent: [LibraryNotebook] {
        var items = model.continueNotebooks(limit: 4)
        let handoff = app.today.remoteKey == resumeDismissed ? nil : app.today.remote?["notebookId"]?.string
        for id in [model.ipadNotebookId, handoff].compactMap({ $0 }) {
            guard let nb = model.snapshot.notebookMap[id], !nb.onShelf else { continue }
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

    private func thumbnail(_ nb: LibraryNotebook) -> some View {
        Button { resume(nb) } label: {
            LibraryPageStack(thumbs: app.thumbs, id: nb.id, stamp: model.snapshot.thumbStamps[nb.id] ?? nb.createdAt,
                             cover: preferences.covers[nb.id])
                .aspectRatio(1.72, contentMode: .fit)
        }.buttonStyle(.plain).accessibilityLabel("Continue \(nb.title)")
            .contextMenu { menu(nb) }
            .onDrag { LibraryDrag.provider([nb.id]) }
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
                                    if let style = preferences.covers[nb.id] {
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
                        }.frame(width: 256).contextMenu { menu(nb) }
                    }
                }.padding(.vertical, 8)
            }.frame(height: 148)
        }
    }
}
