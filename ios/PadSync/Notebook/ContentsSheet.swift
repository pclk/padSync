import SwiftUI

/// The Contents popover, from the tool circle's panel: where things are in this notebook (an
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
    /// The contents from the section data alone, shown at once; `load` refines them from the PDFs.
    let initial: [NotebookContents.Entry]
    let load: () async -> [NotebookContents.Entry]
    let currentId: ([NotebookContents.Entry]) -> NotebookContents.Entry.ID?
    let recents: () async -> [Recent]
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

    private var questionsKey: String { "padsync.questionsOnly.\(notebookId)" }
    private var hasQuestions: Bool { entries.contains(where: \.isQuestion) }
    private var shown: [NotebookContents.Entry] {
        questionsOnly && hasQuestions ? NotebookContents.questionsOnly(entries) : entries
    }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("Show", selection: $tab) {
                    Text("Contents").tag(Tab.contents)
                    Text("Notebooks").tag(Tab.notebooks)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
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
            .safeAreaInset(edge: .bottom) { links }
        }
        .task {
            tab = startTab
            entries = initial
            questionsOnly = UserDefaults.standard.bool(forKey: questionsKey)
            let refined = await load()
            if refined != entries { entries = refined }
            loading = false
        }
        .task { recent = await recents() }
    }

    private var contents: some View {
        ScrollViewReader { proxy in
            List {
                if hasQuestions {
                    Toggle("Questions only", isOn: $questionsOnly)
                        .onChange(of: questionsOnly) { _, on in UserDefaults.standard.set(on, forKey: questionsKey) }
                }
                let here = currentId(shown)
                ForEach(shown) { e in
                    Button { onJump(e.sectionId) } label: { row(e, here: e.id == here) }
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
            .onChange(of: entries) { _, _ in scrollToHere(proxy) }
            .onAppear { scrollToHere(proxy) }
        }
    }

    private func scrollToHere(_ proxy: ScrollViewProxy) {
        if let here = currentId(shown) { proxy.scrollTo(here, anchor: .center) }
    }

    private func row(_ e: NotebookContents.Entry, here: Bool) -> some View {
        HStack(spacing: 10) {
            if e.isQuestion {
                Image(systemName: "questionmark.circle.fill")
                    .foregroundStyle(Color(red: 0x43 / 255, green: 0x38 / 255, blue: 0xca / 255))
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
                    .foregroundStyle(.white)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(Color.accentColor, in: Capsule())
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
                ForEach(recent) { n in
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
