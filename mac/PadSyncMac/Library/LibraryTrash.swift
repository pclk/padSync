import PadModel
import SwiftUI

struct LibraryTrash: View {
    typealias Item = MacLibraryModel.DeletedItem
    let app: MacAppModel
    @Binding var query: String
    @Binding var selected: String?
    @Binding var soonestFirst: Bool
    let restore: (Item) -> Void
    @State private var expanded = false

    private var filtered: [Item] {
        app.library.snapshot.deleted.filter { query.isEmpty || $0.name.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        let items = filtered
        let current = items.first { $0.id == selected } ?? (soonestFirst ? items.last : items.first)
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                LibraryArrows(app: app)
                Text("Recently Deleted").font(Pad.baseMedium)
                Spacer()
                LibrarySearch(prompt: "Search deleted", text: $query).frame(maxWidth: 234)
            }.padding(.horizontal, 26).frame(height: 72).background(WindowDragArea())
            HStack(spacing: 16) {
                if !expanded || current == nil || current?.isFolder == true {
                    VStack(alignment: .leading, spacing: 10) {
                        HStack {
                            Text("Recently deleted").font(Pad.font(19, .semibold))
                            Spacer()
                            Button { soonestFirst.toggle() } label: {
                                Image(systemName: soonestFirst ? "arrow.up" : "arrow.down")
                            }.buttonStyle(.padIcon).help(soonestFirst ? "Show newest first" : "Show expiring first")
                        }
                        Text("Deleted items stay here for 30 days.").font(Pad.sm).foregroundStyle(Pad.textMuted)
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 3) {
                                ForEach([soonestFirst, !soonestFirst], id: \.self) { soon in
                                    let group = items.filter { (days($0) <= 7) == soon }
                                    if !group.isEmpty {
                                        Text(soon ? "Expiring soon" : "Other items").font(Pad.smMedium).foregroundStyle(Pad.textMuted)
                                            .padding(.top, 20).padding(.leading, 10).padding(.bottom, 6)
                                        ForEach(soonestFirst ? Array(group.reversed()) : group) { item in
                                            row(item, active: current?.id == item.id)
                                        }
                                    }
                                }
                            }
                        }
                    }.padding(.top, 14).frame(minWidth: 220, idealWidth: 322, maxWidth: 340)
                }
                Group {
                    if let current { inspector(current) }
                    else {
                        ContentUnavailableView(query.isEmpty ? "Nothing deleted" : "No matches", systemImage: "trash")
                    }
                }.frame(maxWidth: .infinity, maxHeight: .infinity).padding(26)
                    .background(LibraryStyle.soft, in: RoundedRectangle(cornerRadius: 20))
                    .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(Pad.border))
            }.padding(.horizontal, 16).padding(.bottom, 16)
                .onChange(of: query) { _, _ in expanded = false }
        }
    }

    private func days(_ item: Item) -> Int {
        LibraryGridMetrics.daysRemaining(deletedAt: item.deletedAt, now: Int64(Date.now.timeIntervalSince1970 * 1000))
    }

    private func parent(_ item: Item) -> String {
        let f = app.library.snapshot.folderMap[item.folderId ?? ""]
        return f?.courseCode ?? f?.name ?? "Library"
    }

    private func date(_ item: Item) -> String {
        Date(timeIntervalSince1970: Double(item.deletedAt) / 1000).formatted(.dateTime.day().month(.abbreviated))
    }

    private func row(_ item: Item, active: Bool) -> some View {
        Button { selected = item.id } label: {
            HStack(spacing: 12) {
                if item.isFolder {
                    LibraryFolderIcon().frame(width: 35, height: 34)
                } else {
                    NotebookThumbView(thumbs: app.thumbs, notebookId: item.id, stamp: item.deletedAt, kind: .cover)
                        .frame(width: 34, height: 46).clipShape(RoundedRectangle(cornerRadius: 4))
                }
                VStack(alignment: .leading, spacing: 5) {
                    Text(item.name).font(Pad.smMedium)
                    Text("\(parent(item)) · \(plural(days(item), "day")) left").font(Pad.xs).foregroundStyle(Pad.textMuted)
                }.lineLimit(1)
                Spacer()
                Text(date(item)).font(Pad.xs).foregroundStyle(Pad.textMuted)
            }.padding(10).background(active ? Pad.current : .clear, in: RoundedRectangle(cornerRadius: 12))
                .contentShape(Rectangle())
        }.buttonStyle(.plain).contextMenu { Button("Restore") { restore(item) } }
    }

    private func inspector(_ item: Item) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            HStack {
                VStack(alignment: .leading, spacing: 5) {
                    Text(item.name).font(Pad.font(19, .semibold)).lineLimit(1)
                    Text("\(parent(item)) / Deleted \(date(item))").font(Pad.sm).foregroundStyle(Pad.textMuted)
                }
                Spacer()
                Button { expanded = false; restore(item) } label: { Label("Restore", systemImage: "arrow.uturn.backward") }.buttonStyle(LibraryPill(primary: true))
            }
            Label("\(plural(days(item), "day")) left to restore this \(item.isFolder ? "folder" : "notebook").", systemImage: "clock")
                .foregroundStyle(days(item) <= 7 ? Pad.amber700 : Pad.textMuted)
            if item.isFolder {
                LibraryFolderIcon().frame(width: 170, height: 150)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                LibraryPagePreview(thumbs: app.thumbs, id: item.id, stamp: item.deletedAt,
                                   count: app.library.snapshot.pages[item.id] ?? 0, expanded: $expanded).id(item.id)
            }
        }
    }
}
