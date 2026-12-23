import SwiftUI

struct PhoneJobActivity: Decodable {
    struct File: Decodable, Identifiable {
        let id, path: String
        let fingerprint, pages, result, note: String?
        let week: Int?
        var name: String { (path as NSString).lastPathComponent }
        var folder: String { (path as NSString).deletingLastPathComponent }
        var scope: String {
            [week.map { "Week \($0)" }, pages.map { "Pages \($0)" }].compactMap { $0 }.joined(separator: " · ")
        }
    }
    struct Step: Decodable, Identifiable {
        let id, title, model, status: String
        let phase, source, error: String?
        let createdAt: Double
        let endedAt: Double?
        var active: Bool { status == "running" || status == "queued" }
    }
    let status: String
    let steps: [Step]
    let lines: [String]
    var files: [File]?

    var selection: [String: String] {
        var picks: [String: String] = [:]
        for file in files ?? [] { picks[file.id] = file.fingerprint }
        return picks
    }
}

struct JobActivitySections: View {
    let job: PhoneJob
    let activity: PhoneJobActivity
    @Binding var showingFiles: Bool

    var body: some View {
        let active = activity.steps.filter(\.active)
        let recent = activity.steps.filter { !$0.active }
        if let files = activity.files, !files.isEmpty {
            Section {
                Button {
                    showingFiles = true
                } label: {
                    HStack {
                        VStack(alignment: .leading, spacing: 4) {
                            let count = files.count == 1 ? "1 file" : "\(files.count) files"
                            Text(job.kind == "sources" ? "Scan results · \(count)" : "Files in this run · \(count)").font(.headline)
                            Text(fileSummary(files)).font(.subheadline).foregroundStyle(Color.quiet).lineLimit(2)
                        }
                        Spacer()
                        Image(systemName: "list.bullet").accessibilityHidden(true)
                    }
                }
            }
        }
        if !active.isEmpty || !activity.lines.isEmpty || !recent.isEmpty {
            Section("Activity") {
                ForEach(active) { step in StepRow(step: step) }
                if let line = activity.lines.first {
                    if activity.lines.count == 1 {
                        Text(line).font(.callout).textSelection(.enabled)
                    } else {
                        DisclosureGroup {
                            ForEach(Array(activity.lines.enumerated()), id: \.offset) { _, entry in
                                Text(entry).font(.callout).textSelection(.enabled)
                            }
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(job.active ? "Latest from Mac" : "Run summary").font(.headline)
                                Text(line).font(.subheadline).foregroundStyle(Color.quiet).lineLimit(2)
                            }
                        }
                    }
                }
                if !recent.isEmpty {
                    DisclosureGroup("Recent steps (\(recent.count))") {
                        ForEach(recent) { step in StepRow(step: step) }
                    }
                }
            }
        }
    }

    private func fileSummary(_ files: [PhoneJobActivity.File]) -> String {
        let counts = Dictionary(grouping: files.compactMap(\.result), by: { $0 }).mapValues(\.count)
        if !counts.isEmpty {
            return counts.keys.sorted().map { "\(counts[$0]!) \($0.lowercased())" }.joined(separator: " · ")
        }
        return files.prefix(3).map(\.name).joined(separator: ", ")
    }
}

private struct StepRow: View {
    let step: PhoneJobActivity.Step

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack {
                Text(step.phase ?? "Model call").font(.subheadline.weight(.semibold))
                Spacer()
                Text(step.status == "error" ? "Failed" : step.status.capitalized)
                    .foregroundStyle(step.status == "error" ? Color.jobDestructive : step.active ? Color.brand : Color.quiet)
            }
            Text(step.title).font(.callout)
            if let source = step.source { Text(source).font(.subheadline).foregroundStyle(Color.quiet) }
            HStack {
                Text(PhoneJob.displayName(step.model))
                Spacer()
                if let end = step.endedAt {
                    Text(Duration.seconds(max(0, end - step.createdAt) / 1000).formatted(.time(pattern: .minuteSecond)))
                } else if step.active {
                    Text(Date(timeIntervalSince1970: step.createdAt / 1000), style: .timer)
                }
            }.font(.footnote).foregroundStyle(Color.quiet)
            if let error = step.error { Text(error).font(.footnote).foregroundStyle(Color.jobDestructive) }
        }.padding(.vertical, 2)
    }
}

struct JobFilesView: View {
    let job: PhoneJob
    let files: [PhoneJobActivity.File]
    @State private var search = ""

    var body: some View {
        let matches = files.filter { file in
            search.isEmpty || [file.path, file.scope, file.result ?? "", file.note ?? ""].contains { $0.localizedStandardContains(search) }
        }
        List {
            ForEach(matches) { file in
                VStack(alignment: .leading, spacing: 4) {
                    Text(file.name).font(.headline)
                    if !file.folder.isEmpty { Text(file.folder).font(.subheadline).foregroundStyle(Color.quiet) }
                    if !file.scope.isEmpty { Text(file.scope).font(.subheadline).foregroundStyle(Color.quiet) }
                    if let result = file.result {
                        Text(result).font(.subheadline.bold()).foregroundStyle(result == "Failed" ? Color.jobDestructive : Color.brand)
                    } else if job.progress?.sourceId == file.id ||
                                (job.progress?.sourceId == nil && job.progress?.file == file.name && uniqueName(file.name)) {
                        Text(job.state).font(.subheadline.bold()).foregroundStyle(job.appearance.tint)
                    }
                    if let note = file.note { Text(note).font(.footnote).foregroundStyle(Color.quiet) }
                }.padding(.vertical, 3)
            }
        }
        .overlay { if matches.isEmpty { ContentUnavailableView.search(text: search) } }
        .navigationTitle(job.kind == "sources" ? "Scan results" : "Files in this run")
        .navigationBarTitleDisplayMode(.inline)
        .searchable(text: $search, prompt: "File, week or result")
    }

    private func uniqueName(_ name: String) -> Bool {
        files.lazy.filter { $0.name == name }.prefix(2).count == 1
    }
}
