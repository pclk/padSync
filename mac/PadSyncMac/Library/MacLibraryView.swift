import AppKit
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// Native macOS Library, Books shelf, and Recently Deleted views backed by `MacLibraryModel`.
struct MacLibraryView: View {
    enum Mode {
        case library
        case books
        case deleted
    }

    @Bindable var model: MacLibraryModel
    let mode: Mode
    @Binding var currentFolderId: String
    let onOpenNotebook: (String) -> Void
    let onOpenNotebookWeb: (String) -> Void
    let onOpenCourseSources: (String) -> Void
    let onExportNotebookPDF: (String) -> Void

    @State private var query = ""
    @State private var sort: LibrarySort = .recent
    @State private var isGrid = true
    @State private var showingNewNotebook = false
    @State private var showingNewFolder = false
    @State private var newItemName = ""
    @State private var renamingId: String?
    @State private var renamingIsFolder = false
    @State private var renamingTitle = ""
    @State private var dropTargeted = false

    private let columns = [GridItem(.adaptive(minimum: 210, maximum: 280), spacing: 14)]

    var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()
            if let status = model.importStatus {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(status).font(.caption).foregroundStyle(.secondary)
                    Spacer()
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 8)
                .background(.bar)
                Divider()
            }
            if let err = model.importError {
                HStack {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                    Text(err).font(.caption)
                    Spacer()
                }
                .padding(.horizontal, 20)
                .padding(.vertical, 6)
                .background(Color.orange.opacity(0.1))
                Divider()
            }
            contentBody
        }
        .overlay {
            if dropTargeted {
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(Color.accentColor, style: StrokeStyle(lineWidth: 2, dash: [8]))
                    .background(Color.accentColor.opacity(0.06))
                    .padding(12)
                    .allowsHitTesting(false)
            }
        }
        .onDrop(of: [.fileURL], isTargeted: $dropTargeted) { providers in
            handleDrop(providers)
        }
        .sheet(isPresented: $showingNewNotebook) {
            nameSheet(title: "New Notebook", placeholder: "Notebook title") { name in
                if let id = try? model.createNotebook(title: name, folderId: currentFolderId.isEmpty ? nil : currentFolderId) {
                    onOpenNotebook(id)
                }
            }
        }
        .sheet(isPresented: $showingNewFolder) {
            nameSheet(title: "New Folder", placeholder: "Folder name") { name in
                _ = try? model.createFolder(name: name, parentId: currentFolderId.isEmpty ? nil : currentFolderId)
            }
        }
        .sheet(isPresented: Binding(get: { renamingId != nil }, set: { if !$0 { renamingId = nil } })) {
            nameSheet(title: renamingIsFolder ? "Rename Folder" : "Rename Notebook", placeholder: "Name", initial: renamingTitle) { name in
                guard let id = renamingId else { return }
                if renamingIsFolder {
                    try? model.renameFolder(id: id, name: name)
                } else {
                    try? model.renameNotebook(id: id, title: name)
                }
                renamingId = nil
            }
        }
    }

    private var headerBar: some View {
        HStack(spacing: 12) {
            if mode == .library {
                breadcrumbView
            } else if mode == .books {
                Label("Books", systemImage: "books.vertical").font(.title3.weight(.semibold))
            } else {
                Label("Recently Deleted", systemImage: "trash").font(.title3.weight(.semibold))
            }
            Spacer()
            if mode != .deleted {
                HStack(spacing: 6) {
                    Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                    TextField("Search…", text: $query)
                        .textFieldStyle(.plain)
                        .frame(width: 170)
                    if !query.isEmpty {
                        Button { query = "" } label: {
                            Image(systemName: "xmark.circle.fill").foregroundStyle(.secondary)
                        }.buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Color(nsColor: .separatorColor)))

                Picker("Sort", selection: $sort) {
                    Text("Recent").tag(LibrarySort.recent)
                    Text("Newest").tag(LibrarySort.newest)
                    Text("Oldest").tag(LibrarySort.oldest)
                    Text("Title").tag(LibrarySort.title)
                }
                .labelsHidden()
                .frame(width: 96)

                Picker("Layout", selection: $isGrid) {
                    Image(systemName: "square.grid.2x2").tag(true)
                    Image(systemName: "list.bullet").tag(false)
                }
                .pickerStyle(.segmented)
                .labelsHidden()
                .frame(width: 68)

                Button {
                    pickAndImportFiles()
                } label: {
                    Label("Import", systemImage: "square.and.arrow.down")
                }
                .help("Import PDF or EPUB natively with PDFKit")

                if mode == .library {
                    Button {
                        newItemName = ""
                        showingNewFolder = true
                    } label: {
                        Image(systemName: "folder.badge.plus")
                    }
                    .help("New Folder")

                    Button {
                        newItemName = ""
                        showingNewNotebook = true
                    } label: {
                        Label("New", systemImage: "plus")
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.vertical, 12)
    }

    private var breadcrumbView: some View {
        HStack(spacing: 6) {
            Button {
                currentFolderId = ""
            } label: {
                Text("Library")
                    .font(.title3.weight(currentFolderId.isEmpty ? .semibold : .regular))
                    .foregroundStyle(currentFolderId.isEmpty ? .primary : .secondary)
            }
            .buttonStyle(.plain)

            let trail = currentFolderId.isEmpty ? [] : model.breadcrumb(for: currentFolderId)
            ForEach(trail) { folder in
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                Button {
                    currentFolderId = folder.id
                } label: {
                    Text(folder.name)
                        .font(.title3.weight(folder.id == currentFolderId ? .semibold : .regular))
                        .foregroundStyle(folder.id == currentFolderId ? .primary : .secondary)
                }
                .buttonStyle(.plain)
            }

            if let current = model.snapshot.folderMap[currentFolderId], current.courseCode != nil {
                Button("Course Sources") {
                    onOpenCourseSources(current.id)
                }
                .controlSize(.small)
                .padding(.leading, 8)
            }
        }
    }

    @ViewBuilder
    private var contentBody: some View {
        switch mode {
        case .deleted:
            deletedBody
        case .books:
            let items = model.books(query: query, sort: sort)
            notebookCollection(items, folders: [], showContinue: false, emptyMessage: "Drop a PDF or EPUB here to start your bookshelf.")
        case .library:
            let folders = query.isEmpty ? model.folders(in: currentFolderId) : []
            let items = model.notebooks(in: currentFolderId, query: query, sort: sort)
            notebookCollection(items, folders: folders, showContinue: currentFolderId.isEmpty && query.isEmpty && !model.snapshot.recent.isEmpty, emptyMessage: "No notebooks here yet. Click New or drop a PDF.")
        }
    }

    private func notebookCollection(_ notebooks: [LibraryNotebook], folders: [LibraryFolder], showContinue: Bool, emptyMessage: String) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                if showContinue {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Continue")
                            .font(.headline)
                            .foregroundStyle(.secondary)
                        LazyVGrid(columns: columns, spacing: 12) {
                            ForEach(model.snapshot.recent) { nb in
                                notebookCard(nb)
                            }
                        }
                    }
                }

                if !folders.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Folders")
                            .font(.headline)
                            .foregroundStyle(.secondary)
                        LazyVGrid(columns: columns, spacing: 10) {
                            ForEach(folders) { folder in
                                folderCard(folder)
                            }
                        }
                    }
                }

                if notebooks.isEmpty && folders.isEmpty {
                    ContentUnavailableView {
                        Label(query.isEmpty ? "Nothing here yet" : "No matches", systemImage: mode == .books ? "books.vertical" : "doc.text")
                    } description: {
                        Text(query.isEmpty ? emptyMessage : "Try a different search term.")
                    }
                    .frame(maxWidth: .infinity, minHeight: 280)
                } else if !notebooks.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        if showContinue || !folders.isEmpty {
                            Text(mode == .books ? "Books" : "Notebooks")
                                .font(.headline)
                                .foregroundStyle(.secondary)
                        }
                        if isGrid {
                            LazyVGrid(columns: columns, spacing: 12) {
                                ForEach(notebooks) { nb in
                                    notebookCard(nb)
                                }
                            }
                        } else {
                            VStack(spacing: 1) {
                                ForEach(notebooks) { nb in
                                    notebookRow(nb)
                                }
                            }
                            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
                            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color(nsColor: .separatorColor)))
                        }
                    }
                }
            }
            .padding(20)
        }
    }

    private func folderCard(_ folder: LibraryFolder) -> some View {
        Button {
            currentFolderId = folder.id
        } label: {
            HStack(spacing: 10) {
                Image(systemName: folder.courseCode != nil ? "graduationcap.fill" : "folder.fill")
                    .font(.title3)
                    .foregroundStyle(folder.courseCode != nil ? .blue : .secondary)
                VStack(alignment: .leading, spacing: 2) {
                    Text(folder.name)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                    if let code = folder.courseCode {
                        Text(code)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    } else {
                        let count = model.notebooks(in: folder.id).count + model.folders(in: folder.id).count
                        Text("\(count) item\(count == 1 ? "" : "s")")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                }
                Spacer()
            }
            .padding(12)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color(nsColor: .separatorColor)))
        }
        .buttonStyle(.plain)
        .contextMenu {
            if folder.courseCode != nil {
                Button("Open Course Sources") { onOpenCourseSources(folder.id) }
            }
            Button("Rename…") {
                renamingId = folder.id
                renamingIsFolder = true
                renamingTitle = folder.name
            }
            Divider()
            Button("Delete", role: .destructive) { try? model.setDeleted(id: folder.id, deleted: true) }
        }
    }

    private func notebookCard(_ nb: LibraryNotebook) -> some View {
        Button {
            onOpenNotebook(nb.id)
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top) {
                    Image(systemName: nb.onShelf ? "book.closed.fill" : (nb.isExam ? "checklist" : "note.text"))
                        .font(.title3)
                        .foregroundStyle(nb.isExam ? Color.orange : Color.accentColor)
                    Spacer()
                    let pageCount = model.snapshot.pages[nb.id] ?? 0
                    Text("\(pageCount)p")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Color.secondary.opacity(0.12), in: Capsule())
                }
                Text(nb.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Spacer(minLength: 4)
                Text(model.editedLabel(for: nb))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .padding(14)
            .frame(minHeight: 112)
            .background(Color(nsColor: .controlBackgroundColor), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(Color(nsColor: .separatorColor)))
        }
        .buttonStyle(.plain)
        .contextMenu { notebookContextMenu(nb) }
    }

    private func notebookRow(_ nb: LibraryNotebook) -> some View {
        Button {
            onOpenNotebook(nb.id)
        } label: {
            HStack(spacing: 12) {
                Image(systemName: nb.onShelf ? "book.closed" : "note.text")
                    .foregroundStyle(Color.accentColor)
                Text(nb.title).font(.subheadline.weight(.medium)).lineLimit(1)
                Spacer()
                let pageCount = model.snapshot.pages[nb.id] ?? 0
                Text("\(pageCount) pages")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(.secondary)
                Text(model.editedLabel(for: nb))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .frame(width: 90, alignment: .trailing)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 9)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .contextMenu { notebookContextMenu(nb) }
    }

    @ViewBuilder
    private func notebookContextMenu(_ nb: LibraryNotebook) -> some View {
        Button("Open") { onOpenNotebook(nb.id) }
        Button("Open in Web Editor") { onOpenNotebookWeb(nb.id) }
        Button("Export Vector PDF…") { onExportNotebookPDF(nb.id) }
        Divider()
        Button("Rename…") {
            renamingId = nb.id
            renamingIsFolder = false
            renamingTitle = nb.title
        }
        Button("Delete", role: .destructive) { try? model.setDeleted(id: nb.id, deleted: true) }
    }

    private var deletedBody: some View {
        Group {
            if model.snapshot.deleted.isEmpty {
                ContentUnavailableView("Trash is empty", systemImage: "trash", description: Text("Deleted items stay here for 30 days."))
            } else {
                List(model.snapshot.deleted) { item in
                    HStack {
                        Image(systemName: item.isFolder ? "folder" : "doc.text")
                            .foregroundStyle(.secondary)
                        Text(item.name)
                        Spacer()
                        Button("Restore") {
                            try? model.setDeleted(id: item.id, deleted: false)
                        }
                    }
                    .padding(.vertical, 4)
                }
            }
        }
    }

    private func nameSheet(title: String, placeholder: String, initial: String = "", onSave: @escaping (String) -> Void) -> some View {
        NamePromptSheet(title: title, placeholder: placeholder, initial: initial, onSave: onSave)
    }

    private func pickAndImportFiles() {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = true
        panel.canChooseDirectories = false
        panel.allowedContentTypes = [.pdf, UTType(filenameExtension: "epub") ?? .data]
        guard panel.runModal() == .OK else { return }
        let urls = panel.urls
        Task {
            for url in urls {
                _ = await model.importFile(url: url, folderId: currentFolderId.isEmpty ? nil : currentFolderId, asBook: mode == .books)
            }
        }
    }

    private func handleDrop(_ providers: [NSItemProvider]) -> Bool {
        var accepted = false
        for provider in providers where provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
            accepted = true
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                guard let data = item as? Data, let url = URL(dataRepresentation: data, relativeTo: nil) else { return }
                Task { @MainActor in
                    _ = await model.importFile(url: url, folderId: currentFolderId.isEmpty ? nil : currentFolderId, asBook: mode == .books)
                }
            }
        }
        return accepted
    }
}

private struct NamePromptSheet: View {
    let title: String
    let placeholder: String
    @State var text: String
    let onSave: (String) -> Void
    @Environment(\.dismiss) private var dismiss

    init(title: String, placeholder: String, initial: String, onSave: @escaping (String) -> Void) {
        self.title = title
        self.placeholder = placeholder
        self._text = State(initialValue: initial)
        self.onSave = onSave
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(title).font(.headline)
            TextField(placeholder, text: $text)
                .textFieldStyle(.roundedBorder)
                .onSubmit { submit() }
            HStack {
                Spacer()
                Button("Cancel") { dismiss() }.keyboardShortcut(.cancelAction)
                Button("Save") { submit() }
                    .keyboardShortcut(.defaultAction)
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 340)
    }

    private func submit() {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        onSave(trimmed)
        dismiss()
    }
}
