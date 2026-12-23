import GRDB
import SwiftUI

/// The phone can select a synced version. The desktop owns eligibility and page ranges.
struct PhoneCourseFile: Identifiable, Sendable {
    let id, path, fingerprint, state: String
    let size: Int64
    let error: String?
    var name: String { (path as NSString).lastPathComponent }
    var folder: String { (path as NSString).deletingLastPathComponent }

    nonisolated static func load(_ db: Database, course: String) throws -> [Self] {
        let rows = try Row.fetchAll(db, sql: """
            SELECT id, json_extract(data,'$.path') AS path, json_extract(data,'$.fingerprint') AS fingerprint,
                   json_extract(data,'$.state') AS state, json_extract(data,'$.size') AS size,
                   json_extract(data,'$.error') AS error
            FROM entity WHERE kind='source' AND notebookId=? AND deleted=0
              AND json_extract(data,'$.state') IN ('new','changed','failed','processed')
            """, arguments: [course])
        return rows.compactMap { row -> Self? in
            guard let path: String = row["path"], let fingerprint: String = row["fingerprint"],
                  !path.isEmpty, !fingerprint.isEmpty else { return nil }
            return Self(id: row["id"], path: path, fingerprint: fingerprint, state: row["state"],
                        size: row["size"] ?? 0, error: row["error"])
        }.sorted { $0.path.localizedStandardCompare($1.path) == .orderedAscending }
    }
}

struct PhoneCourseFilePicker: View {
    @Environment(\.dismiss) private var dismiss
    let files: [PhoneCourseFile]
    @Binding var picked: [String: String]
    @State private var filter = "pending"
    @State private var search = ""

    private var matches: [PhoneCourseFile] {
        files.filter { file in
            let shown = filter == "all" || (filter == "pending" ? file.state != "processed" : picked[file.id] != nil)
            return shown && (search.isEmpty || file.path.localizedStandardContains(search) || file.state.localizedStandardContains(search))
        }
    }

    var body: some View {
        let visible = matches
        let allPicked = visible.allSatisfy { picked[$0.id] == $0.fingerprint }
        NavigationStack {
            List {
                Picker("Show files", selection: $filter) {
                    Text("Pending").tag("pending")
                    Text("All files").tag("all")
                    Text("Selected").tag("picked")
                }.pickerStyle(.segmented).listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
                Section {
                    if visible.isEmpty {
                        if !search.isEmpty { ContentUnavailableView.search(text: search) }
                        else if filter == "picked" { Text("Choose files from Pending or All files.") }
                        else { Text("No pending files. Open All files to process a file again.") }
                    } else {
                        Button(allPicked ? "Deselect shown" : "Select all shown") {
                            for file in visible { picked[file.id] = allPicked ? nil : file.fingerprint }
                        }
                        ForEach(visible) { file in
                            let selected = picked[file.id] == file.fingerprint
                            Button {
                                picked[file.id] = selected ? nil : file.fingerprint
                            } label: {
                                HStack(alignment: .top, spacing: 12) {
                                    Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                        .font(.title2).foregroundStyle(selected ? Color.brand : Color.secondary)
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(file.name).font(.headline)
                                        if !file.folder.isEmpty { Text(file.folder).font(.subheadline).foregroundStyle(Color.quiet) }
                                        Text("\(file.state.capitalized) · \(ByteCountFormatter.string(fromByteCount: file.size, countStyle: .file))")
                                            .font(.footnote).foregroundStyle(file.state == "failed" ? Color.jobDestructive : Color.quiet)
                                        if let error = file.error, file.state == "failed" {
                                            Text(error).font(.footnote).foregroundStyle(Color.warning).lineLimit(3)
                                        }
                                    }
                                    Spacer(minLength: 0)
                                }.contentShape(Rectangle()).padding(.vertical, 3)
                            }
                            .buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                } header: {
                    Text("\(picked.count) selected · \(visible.count) shown")
                }
            }
            .navigationTitle("Choose files").navigationBarTitleDisplayMode(.inline)
            .searchable(text: $search, prompt: "Name, folder or status")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Clear") { picked.removeAll() }.disabled(picked.isEmpty)
                }
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }
}
