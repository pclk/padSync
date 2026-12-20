import AppKit
import PadModel
import SwiftUI

/// Temporary tasks keep the current native screen, selection and scroll position mounted.
enum MacTool: Identifiable {
    case source(JSONValue)
    case review(String, String, String)
    case settings(String)
    case imports(String, [URL])
    case revisions([String])

    var id: String { title }
    var title: String {
        switch self {
        case .source(let anchor): anchor.str("label").isEmpty ? "Source" : anchor.str("label")
        case .review: "Review AI results"
        case .imports: "Import options"
        case .revisions: "Send change requests"
        case .settings(let item):
            switch item {
            case "#devices": "Manage devices"
            case "#models": "Account usage"
            case "#gestures": "Touch gestures"
            case "#lasso": "Lasso"
            default: "Usage and latency"
            }
        }
    }
}

extension MacAppModel {
    /// Accept links from older builds without mounting the former web tool.
    func presentNativeTool(_ url: URLComponents) -> Bool {
        func param(_ name: String) -> String { url.queryItems?.first { $0.name == name }?.value ?? "" }
        switch url.path {
        case "/settings":
            guard let fragment = url.fragment, ["devices","models","gestures","lasso","performance"].contains(fragment) else { return false }
            route = .settings
            settingsSection = ["gestures","lasso"].contains(fragment) ? "writing" : fragment == "models" ? "ai" : fragment == "performance" ? "performance" : "account"
            tool = .settings("#" + fragment)
        case "/review":
            tool = .review(param("job"), param("notebook"), "")
        case "/mac-tools":
            if param("show") == "import" { tool = .imports(param("folder"), []); return true }
            guard let hash = url.fragment, let data = Data(base64Encoded: hash), let value = try? JSONValue.parse(data) else {
                notice = "This link is incomplete."
                return true
            }
            if param("show") == "session" { resume(value, id: value.str("notebookId")) }
            else { openCitation(value) }
        default: return false
        }
        return true
    }
}

struct MacToolSheet: View {
    let app: MacAppModel
    let tool: MacTool
    @Environment(\.dismiss) private var dismiss
    @State private var busy = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(tool.title).font(.headline).lineLimit(1)
                Spacer()
                if busy { ProgressView().controlSize(.small) }
                Button("Done") { dismiss() }.keyboardShortcut(.cancelAction).disabled(busy)
            }.padding(16)
            Divider()
            Group {
                switch tool {
                case .source(let anchor): MacSourceViewer(app: app, reference: anchor)
                case .settings(let item): MacAccountTool(item: item, app: app)
                case .imports(let folder, let files): MacImportSheet(app: app, folder: folder, files: files, busy: $busy)
                case .review(let job, let notebook, let parent): MacReviewSheet(app: app, job: job, notebook: notebook, parent: parent, busy: $busy)
                case .revisions(let decks): MacRevisionSheet(app: app, decks: decks, busy: $busy)
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .frame(width: min(820, max(620, (NSApp.keyWindow?.frame.width ?? 940) - 90)),
               height: min(680, max(410, (NSApp.keyWindow?.frame.height ?? 780) - 90)))
        .interactiveDismissDisabled(busy)
    }
}

/// Offline chapter navigation and full-text search over the guide bundled with the app.
struct MacGuide: View {
    let chapter: String
    let showBack: Bool
    let back: () -> Void
    @State private var query = ""
    @State private var selected = ""
    @State private var chapters: [Chapter] = MacGuide.cachedChapters ?? []
    struct Chapter: Identifiable, Sendable {
        let title: String
        let markdown: String
        let sections: [MacGuideFigure.Block]
        var id: String { "md-" + title.lowercased().split { !$0.isLetter && !$0.isNumber }.joined(separator: "-") }
    }
    @MainActor private static var cachedChapters: [Chapter]?
    private nonisolated static let wikiLinkRegex = try? NSRegularExpression(pattern: #"\[\[([^\]|]+)(?:\|[^\]]+)?\]\]"#)

    private nonisolated static func loadBundledChapters() -> [Chapter] {
        guard let directory = Bundle.main.resourceURL?.appendingPathComponent("developer"),
              let files = try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil) else { return [] }
        return files.filter { $0.pathExtension == "md" }.sorted { $0.lastPathComponent < $1.lastPathComponent }.compactMap {
            guard let text = try? String(contentsOf: $0, encoding: .utf8), let heading = text.split(separator: "\n").first else { return nil }
            let clean: String
            if let regex = wikiLinkRegex {
                let ns = text as NSString
                clean = regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: ns.length), withTemplate: "$1")
            } else {
                clean = text
            }
            let sections = MacGuideFigure.blocks(clean)
            return Chapter(title: String(heading.dropFirst(2)), markdown: clean, sections: sections)
        }
    }

    private var visible: [Chapter] {
        chapters.filter { query.isEmpty || $0.markdown.localizedCaseInsensitiveContains(query) }
    }

    var body: some View {
        GeometryReader { bounds in
            let compact = bounds.size.width < 820
            VStack(spacing: 0) {
                HStack(spacing: 12) {
                    if showBack { Button(action: back) { Label("Back", systemImage: "chevron.left") } }
                    Text("Developer Guide").font(.headline).fixedSize()
                    if compact {
                        Menu {
                            ForEach(visible) { item in
                                Button(item.title) { selected = item.id }
                            }
                        } label: { Label("Chapters", systemImage: "list.bullet") }
                        .fixedSize().disabled(visible.isEmpty)
                    }
                    Spacer()
                    TextField("Search the guide", text: $query).frame(minWidth: 120, maxWidth: 220)
                }
                .padding(.horizontal, 16).frame(height: 52).background(WindowDragArea())
                Divider()
                HSplitView {
                    if !compact {
                        List(visible, selection: $selected) { item in Text(item.title).tag(item.id) }
                            .frame(minWidth: 175, idealWidth: 210, maxWidth: 260)
                    }
                    if let current = visible.first(where: { $0.id == selected }) ?? visible.first {
                        ScrollView {
                            LazyVStack(alignment: .leading, spacing: 18) {
                                ForEach(Array(current.sections.enumerated()), id: \.offset) { _, block in
                                    switch block {
                                    case .markdown(let text):
                                        MacRichTextView(markdown: text, fontSize: 15)
                                    case .figure(let figure):
                                        MacGuideIllustration(figure: figure)
                                    }
                                }
                            }.padding(26).frame(maxWidth: 860)
                        }.id(current.id)
                    } else { ContentUnavailableView.search(text: query) }
                }
            }
        }.background(Pad.surface)
        .task {
            if let cached = Self.cachedChapters {
                chapters = cached
            } else {
                let loaded = await Task.detached(priority: .userInitiated) { Self.loadBundledChapters() }.value
                Self.cachedChapters = loaded
                chapters = loaded
            }
            if selected.isEmpty || !chapters.contains(where: { $0.id == selected }) {
                selected = chapter.isEmpty ? chapters.first?.id ?? "" : chapter
            }
        }
        .environment(\.openURL, OpenURLAction { url in
            guard let fragment = url.fragment, chapters.contains(where: { $0.id == fragment }) else { return .systemAction }
            query = ""
            selected = fragment
            return .handled
        })
    }
}
