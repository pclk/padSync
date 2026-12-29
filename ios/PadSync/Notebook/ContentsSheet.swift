import SwiftUI

/// The Contents panel opens from the iPad dial or iPhone reader bar. It shows the notebook's contents (an
/// annotation pack's questions, a book's chapters), the notebooks used last, and the ways to the
/// library and the cards. Choosing nothing leaves the page exactly where it was.
struct ContentsSheet: View {
    enum Tab: Hashable { case contents, notebooks }

    struct Recent: Identifiable, Equatable {
        var id: String
        var title: String
        var edited: Date
    }

    let notebookId: String
    let title: String
    var startTab = Tab.contents
    let pageIDs: [String]
    let readOnly: Bool
    let onReturn: (() -> Void)?
    /// The contents from the section data alone, shown at once; `load` refines them from the PDFs.
    let initial: [NotebookContents.Entry]
    let load: () async -> [NotebookContents.Entry]
    let currentId: ([NotebookContents.Entry]) -> NotebookContents.Entry.ID?
    let recents: () async -> [Recent]
    /// Folds the notebook's other pages away too, beside this panel.
    let onQuestionsOnly: (Bool) -> Void
    let onJump: (String) -> Void
    let onOpen: (String) -> Void
    let onLibrary: () -> Void
    let onCards: () -> Void
    let onDone: () -> Void

    @State private var tab = Tab.contents
    @State private var entries: [NotebookContents.Entry] = []
    @State private var loading = true
    @State private var recent: [Recent] = []
    @State private var questionsOnly = false
    @State private var search = ""
    @Environment(\.dynamicTypeSize) private var typeSize

    private var query: String { search.trimmingCharacters(in: .whitespacesAndNewlines) }
    private func matches(_ title: String) -> Bool { query.isEmpty || title.localizedStandardContains(query) }

    private var questionsKey: String { "padsync.questionsOnly.\(notebookId)" }
    private var hasQuestions: Bool { entries.contains(where: \.isQuestion) }
    private var shown: [NotebookContents.Entry] {
        questionsOnly && hasQuestions ? NotebookContents.questionsOnly(entries) : entries
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if !readOnly {
                    Picker("Show", selection: $tab) {
                        Text("Contents").tag(Tab.contents)
                        Text("Notebooks").tag(Tab.notebooks)
                    }
                    .segmentedUnlessLarge(typeSize)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                    .onChange(of: tab) { _, _ in search = "" }
                }
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass").foregroundStyle(Color.quiet).accessibilityHidden(true)
                    TextField(tab == .contents ? "Page number or heading" : "Find a recent notebook", text: $search)
                        .autocorrectionDisabled()
                        .submitLabel(.go)
                        .onSubmit {
                            guard tab == .contents, !query.isEmpty else { return }
                            if let target = pageTarget ?? shown.first(where: { matches($0.title) })?.sectionId { onJump(target) }
                        }
                    if !search.isEmpty {
                        Button("Clear search", systemImage: "xmark.circle.fill") { search = "" }
                            .labelStyle(.iconOnly).frame(width: 44, height: 44)
                    }
                }
                .padding(.leading, 12).frame(minHeight: 44)
                .background(Color.rail, in: .rect(cornerRadius: 12))
                .padding(.horizontal, 16).padding(.bottom, 8)
                switch tab {
                case .contents: contents
                case .notebooks: notebooks
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done", action: onDone) }
            }
            .safeAreaInset(edge: .bottom) { if !readOnly { links } }
        }
        .tint(Color.brand)
        .task {
            tab = startTab
            entries = initial
            questionsOnly = UserDefaults.standard.bool(forKey: questionsKey)
            let refined = await load()
            if refined != entries { entries = refined }
            loading = false
        }
        .task { if !readOnly { recent = await recents() } }
    }

    private var pageTarget: String? {
        guard let n = Int(query), n > 0, n <= pageIDs.count else { return nil }
        return pageIDs[n - 1]
    }

    private var contents: some View {
        ScrollViewReader { proxy in
            List {
                if let onReturn, query.isEmpty {
                    Button(action: onReturn) {
                        Label("Return to last position", image: "NotebookReturn").frame(minHeight: 44)
                    }
                }
                if let target = pageTarget {
                    Button { onJump(target) } label: {
                        Label("Go to page \(query)", systemImage: "arrow.turn.down.right")
                            .frame(minHeight: 44)
                    }
                }
                if hasQuestions {
                    Toggle("Questions only", isOn: $questionsOnly)
                        .onChange(of: questionsOnly) { _, on in onQuestionsOnly(on) }
                }
                let here = currentId(shown)
                let results = shown.filter { matches($0.title) }
                if !loading && results.isEmpty && pageTarget == nil {
                    Text(query.isEmpty ? "No headings yet" : "No matching headings").foregroundStyle(Color.quiet)
                }
                ForEach(results) { e in
                    Button { onJump(e.sectionId) } label: { row(e, here: e.id == here) }
                        .buttonStyle(.plain)
                        .listRowBackground(e.id == here ? Color.selectionFill : Color.clear)
                        .id(e.id)
                }
                if loading {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("Reading the PDF’s bookmarks…").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .listStyle(.plain)
            .scrollDismissesKeyboard(.immediately)
            .onChange(of: query) { _, text in if text.isEmpty { scrollToHere(proxy) } }
            .onChange(of: entries) { _, _ in scrollToHere(proxy) }
            .onAppear { scrollToHere(proxy) }
        }
    }

    private func scrollToHere(_ proxy: ScrollViewProxy) {
        if query.isEmpty, let here = currentId(shown) { proxy.scrollTo(here, anchor: .center) }
    }

    private func row(_ e: NotebookContents.Entry, here: Bool) -> some View {
        HStack(spacing: 10) {
            if e.isQuestion {
                Image(systemName: "questionmark.circle.fill")
                    .foregroundStyle(Color.brand)
                    .accessibilityHidden(true)
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(e.title)
                    .font(e.depth == 0 ? .body.weight(.semibold) : .body)
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                if e.pages > 1 {
                    Text("\(e.pages) pages").font(.caption).foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: 8)
            if here {
                Text("Here")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Color.brand)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.brand.opacity(0.1), in: Capsule())
            }
        }
        .padding(.leading, CGFloat(e.depth) * 18)
        .frame(minHeight: 44)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .accessibilityLabel(e.isQuestion ? "Question: \(e.title)" : e.title)
        .accessibilityHint(here ? "You are here" : "Goes to this page")
    }

    private var notebooks: some View {
        List {
            Section("Recent notebooks") {
                let results = recent.filter { matches($0.title) }
                if results.isEmpty { Text(query.isEmpty ? "No recent notebooks" : "No matching notebooks").foregroundStyle(Color.quiet) }
                ForEach(results) { n in
                    Button { if n.id != notebookId { onOpen(n.id) } } label: {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(n.title).foregroundStyle(.primary).lineLimit(2)
                                Text(n.edited, format: .relative(presentation: .named))
                                    .font(.caption).foregroundStyle(.secondary)
                            }
                            Spacer(minLength: 8)
                            if n.id == notebookId {
                                Text("Open").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                            }
                        }
                        .frame(minHeight: 44)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(n.id == notebookId)
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    private var links: some View {
        HStack(spacing: 12) {
            Button(action: onLibrary) {
                Label("Library", systemImage: "books.vertical")
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            .accessibilityHint("Closes this notebook and shows all your notebooks")
            Button(action: onCards) {
                Label("Cards", systemImage: "rectangle.on.rectangle.angled")
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            .accessibilityLabel("This notebook’s cards")
        }
        .buttonStyle(.bordered)
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(.bar)
    }
}
