import PadModel
import SwiftUI

/// The folders you archived (`ArchiveList.tsx`): look inside one, or bring it back.
struct LibraryArchive: View {
    let app: MacAppModel
    let unarchive: (String) -> Void
    @State private var query = ""
    private var model: MacLibraryModel { app.library }

    var body: some View {
        let term = query.trimmingCharacters(in: .whitespaces)
        let folders = model.snapshot.archived.filter {
            term.isEmpty || $0.name.localizedCaseInsensitiveContains(term) || ($0.courseCode ?? "").localizedCaseInsensitiveContains(term)
        }
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                LibraryArrows(app: app)
                Text("Archive").font(Pad.baseMedium)
                Spacer()
                LibrarySearch(prompt: "Search archive", text: $query).frame(maxWidth: 234)
            }.padding(.horizontal, 26).frame(height: 72).background(WindowDragArea())
            if folders.isEmpty {
                PadEmpty(icon: "archivebox", title: term.isEmpty ? "Nothing archived" : "No folders match “\(term)”",
                         message: term.isEmpty ? "Right-click a folder and choose Archive when you're done with it." : "") {
                    if !term.isEmpty { Button("Clear search") { query = "" }.buttonStyle(.padSecondary) }
                }.frame(maxHeight: .infinity)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 3) {
                        Text("Hidden from Library, ⌘K, search and Today. Their cards stay in review.")
                            .font(Pad.sm).foregroundStyle(Pad.textMuted).padding(.horizontal, 10).padding(.bottom, 12)
                        ForEach(folders) { row($0) }
                    }
                    .frame(maxWidth: 1152, alignment: .leading).padding(.horizontal, 22).padding(.vertical, 14)
                    .frame(maxWidth: .infinity)
                }
            }
        }
    }

    private func open(_ f: LibraryFolder) {
        app.currentFolderId = f.id
        app.route = .library
    }

    private func row(_ f: LibraryFolder) -> some View {
        let place = model.parentOf(.folder(f)).isEmpty ? nil : "In " + model.location(.folder(f))
        return HStack(spacing: 12) {
            Button { open(f) } label: {
                HStack(spacing: 12) {
                    LibraryFolderIcon(code: f.courseCode).frame(width: 35, height: 34)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(f.name).font(Pad.smMedium).foregroundStyle(Pad.text)
                        Text([place, plural(model.inside(f.id), "item")].compactMap { $0 }.joined(separator: " · "))
                            .font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }.lineLimit(1)
                    Spacer()
                }.contentShape(Rectangle())
            }.buttonStyle(.plain)
            Button("Unarchive") { unarchive(f.id) }.buttonStyle(.pad(.secondary, small: true))
        }
        .padding(10)
        .padContextMenu {
            Button("Open") { open(f) }
            Button("Unarchive") { unarchive(f.id) }
        }
    }
}
