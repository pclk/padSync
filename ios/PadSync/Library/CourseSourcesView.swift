import QuickLook
import SwiftUI

/// Read the original in place without creating a notebook or starting a processing job.
struct CourseSourcesView: View {
    let course: CourseOffline
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""
    @State private var pdfsOnly = false

    var body: some View {
        let files = course.sources.filter { (!pdfsOnly || $0.isPDF) && (query.isEmpty || $0.path.localizedStandardContains(query)) }
        let groups = Dictionary(grouping: files, by: \.folder)
        let missing = Set(course.readiness?.missing.map(\.documentId) ?? [])
        NavigationStack {
            List {
                ForEach(groups.keys.sorted { $0.localizedStandardCompare($1) == .orderedAscending }, id: \.self) { folder in
                    Section(folder.isEmpty ? files.first?.code ?? "Course" : folder) {
                        ForEach(groups[folder] ?? []) { file in
                            NavigationLink(value: file) {
                                row(file, downloaded: file.documentId.map { !missing.contains($0) } ?? false)
                            }
                        }
                    }
                }
            }
            .overlay {
                if course.readiness == nil {
                    ProgressView()
                } else if course.sources.isEmpty {
                    ContentUnavailableView("No sources yet", systemImage: "doc.on.doc",
                                           description: Text("Scan the course folder on your Mac, then let both devices sync."))
                } else if files.isEmpty {
                    ContentUnavailableView.search(text: query)
                }
            }
            .navigationTitle("\(course.sources.first?.code ?? "Course") Sources")
            .navigationBarTitleDisplayMode(.inline)
            .searchable(text: $query, prompt: "File or folder")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Picker("File type", selection: $pdfsOnly) {
                        Text("All").tag(false)
                        Text("PDFs").tag(true)
                    }.pickerStyle(.segmented)
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
            .navigationDestination(for: CourseSource.self) { file in
                CourseSourceReader(file: file, course: course)
            }
        }
        .task(id: model.sync.lastSyncedAt) { await course.inspect() }
    }

    private func row(_ file: CourseSource, downloaded: Bool) -> some View {
        HStack(spacing: 14) {
            Image(systemName: file.isPDF ? "doc.richtext" : file.isMedia ? "play.rectangle" : "doc")
                .font(.title2).foregroundStyle(Color.brand).frame(width: 32)
            VStack(alignment: .leading, spacing: 4) {
                Text(file.name).lineLimit(2)
                HStack(spacing: 8) {
                    Text(file.size, format: .byteCount(style: .file))
                    if downloaded {
                        Label("Available offline", systemImage: "checkmark.circle")
                    } else if file.documentId == nil {
                        Label("Requires Mac", systemImage: "desktopcomputer")
                    }
                }.font(.caption).foregroundStyle(.secondary)
            }
        }.padding(.vertical, 5)
    }
}

extension CourseSource {
    var isMedia: Bool {
        ["mp4", "m4v", "mov", "mp3", "m4a", "wav", "aac"].contains((name as NSString).pathExtension.lowercased())
    }

    /// Same signed file route as citations. The server copy may still be in the Mac's
    /// upload queue. Check the scan before keeping a fallback under its document id.
    func downloadOriginal(from url: URL) async throws -> URL {
        let (temp, response) = try await URLSession.shared.download(from: url)
        let fm = FileManager.default
        defer { try? fm.removeItem(at: temp) }
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw PDFFiles.Failure.unavailable("Check the original on your Mac and scan the course folder again.")
        }
        guard try temp.resourceValues(forKeys: [.fileSizeKey]).fileSize == Int(size),
              try Importer.sha256Hex(temp) == fingerprint else {
            throw PDFFiles.Failure.unavailable("The file has changed. Scan the course folder on your Mac and sync again.")
        }
        try Task.checkCancellation()
        if let id = documentId {
            let target = PDFFiles.localURL(id)
            if !PDFFiles.hasLocalFile(id) { try fm.moveItem(at: temp, to: target) }
            return target
        }
        let directory = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        let target = directory.appendingPathComponent(name)
        try fm.moveItem(at: temp, to: target)
        return target
    }
}

private struct CourseSourceReader: View {
    let file: CourseSource
    let course: CourseOffline
    @State private var location: URL?
    @State private var error: String?
    @State private var attempt = 0

    var body: some View {
        Group {
            if !course.sources.contains(file) {
                ContentUnavailableView("Source changed", systemImage: "doc.badge.clock",
                                       description: Text("Return to Sources to see the current files."))
            } else if let location {
                if file.isMedia {
                    RecordingView(url: location, start: 0)
                } else if QLPreviewController.canPreview(location as NSURL) {
                    OriginalPreview(url: location, name: file.name)
                } else {
                    ShareLink(item: location, label: { Label("Open in another app", systemImage: "square.and.arrow.up") })
                }
            } else if let error {
                ContentUnavailableView {
                    Label("Couldn’t open the file", systemImage: "doc.badge.ellipsis")
                } description: { Text(error) } actions: {
                    Button("Try again") { attempt += 1 }.buttonStyle(.borderedProminent)
                }
            } else {
                ProgressView("Opening \(file.name)…")
            }
        }
        .navigationTitle(file.name)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: attempt) { await open() }
        .onDisappear {
            if let location, location.isFileURL, file.documentId == nil {
                try? FileManager.default.removeItem(at: location.deletingLastPathComponent())
                self.location = nil
            }
        }
    }

    private func open() async {
        error = nil
        do {
            if let id = file.documentId {
                if (try? await course.fetchPdf(id)) != nil {
                    location = PDFFiles.localURL(id)
                    await course.inspect()
                    return
                }
                try Task.checkCancellation()
            }
            guard let host = await LecternHost.fetch(), let url = host.file(course: file.code, path: file.path) else {
                throw PDFFiles.Failure.unavailable(file.documentId == nil
                    ? "This file needs the Mac bridge. Start it on your Mac and try again."
                    : "Check your connection. If this PDF hasn’t uploaded yet, open padSync on your Mac to finish syncing.")
            }
            location = file.isMedia ? url : try await file.downloadOriginal(from: url)
            if file.documentId != nil { await course.inspect() }
        } catch {
            if !Task.isCancelled { self.error = error.localizedDescription }
        }
    }
}

/// Quick Look supplies the full document reader, including PDF zoom and page navigation.
/// Use the scanned filename for the title instead of the cache's fingerprint.
private struct OriginalPreview: UIViewControllerRepresentable {
    let url: URL
    let name: String

    final class Item: NSObject, QLPreviewItem, QLPreviewControllerDataSource {
        let previewItemURL: URL?
        let previewItemTitle: String?
        init(_ url: URL, _ title: String) { previewItemURL = url; previewItemTitle = title }
        func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
        func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { self }
    }

    func makeCoordinator() -> Item { Item(url, name) }
    func makeUIViewController(context: Context) -> QLPreviewController {
        let controller = QLPreviewController()
        controller.dataSource = context.coordinator
        controller.view.accessibilityIdentifier = "source-preview"
        return controller
    }
    func updateUIViewController(_ controller: QLPreviewController, context: Context) {}
}
