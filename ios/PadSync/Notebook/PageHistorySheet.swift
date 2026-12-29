import PencilKit
import SwiftUI

/// Page history (FT-014), as PageHistory.tsx on the Mac: the page as it was at any moment it
/// changed, drawn read-only, with what's been erased, deleted or changed since listed beside it.
/// Chosen items come back as they were (Store/History.swift `restore`); Undo takes a restore back.
struct PageHistorySheet: View {
    let notebookId: String
    let sectionId: String
    let database: AppDatabase
    /// How the page opens its drop-downs, for what was written on what they hold.
    var opening: PageOpening?
    /// Restores the versions (writes, syncs, registers undo); returns how many came back.
    let onRestore: ([HistoryVersion]) -> Int
    let onDone: () -> Void

    @State private var history: PageHistory?
    @State private var deletedPages: [Entity] = []
    @State private var index = 0.0
    @State private var chosen: Set<String> = []
    @State private var status = ""

    private var at: Double {
        guard let h = history, !h.moments.isEmpty else { return 0 }
        return h.moments[min(h.moments.count - 1, max(0, Int(index.rounded())))]
    }

    var body: some View {
        NavigationStack {
            Form {
                if let h = history {
                    if h.moments.count < 2 {
                        Text("Nothing on this page has changed yet.").foregroundStyle(.secondary)
                    } else {
                        Section {
                            VStack(alignment: .leading) {
                                Text("As it was at \(Date(timeIntervalSince1970: at / 1000).formatted(date: .abbreviated, time: .standard))")
                                    .font(.callout.monospacedDigit())
                                Slider(value: $index, in: 0...Double(h.moments.count - 1), step: 1)
                                    .accessibilityLabel("Moment")
                                    .accessibilityValue(Date(timeIntervalSince1970: at / 1000).formatted(date: .abbreviated, time: .standard))
                            }
                            preview(h)
                        }
                        let items = h.restorable(at: at)
                        Section(items.isEmpty ? "The page was the same then as now" : "\(items.count) different then") {
                            ForEach(items) { item in
                                Toggle(isOn: Binding(get: { chosen.contains(item.id) }, set: { on in if on { chosen.insert(item.id) } else { chosen.remove(item.id) } })) {
                                    VStack(alignment: .leading) {
                                        Text(item.label)
                                        if let line = opening?.title(of: item.version.parentId) { Text("on “\(line)”").font(.caption).foregroundStyle(.secondary) }
                                        Text(item.change == .deleted ? (item.version.kind == .stroke ? "Erased since" : "Deleted since") : "Changed since")
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                }
                            }
                            if !items.isEmpty {
                                Button("Restore selected") {
                                    let picked = items.filter { chosen.contains($0.id) }.map(\.version)
                                    let n = onRestore(picked)
                                    status = n > 0 ? "Restored \(n) \(n == 1 ? "item" : "items"). Undo takes it back." : "Couldn’t restore."
                                    chosen = []
                                    Task { await load() }
                                }
                                .disabled(chosen.isEmpty)
                                .accessibilityIdentifier("restoreSelected")
                            }
                        }
                    }
                } else {
                    ProgressView("Reading the page’s history…")
                }
                if !deletedPages.isEmpty {
                    Section("Deleted pages in this notebook") {
                        ForEach(deletedPages, id: \.id) { page in
                            HStack {
                                Text(page.data["title"]?.string ?? "Untitled page")
                                Spacer()
                                Button("Restore page") {
                                    var v = HistoryVersion(page)
                                    v.deleted = false
                                    _ = onRestore([v])
                                    status = "Restored the page. Undo takes it back."
                                    Task { await load() }
                                }
                            }
                        }
                    }
                }
                if !status.isEmpty { Text(status).foregroundStyle(.green).accessibilityAddTraits(.updatesFrequently) }
            }
            .navigationTitle("Page history")
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done", action: onDone) } }
        }
        .task { await load(); index = Double(max(0, (history?.moments.count ?? 1) - 2)) }
        .onChange(of: index) { chosen = [] }
    }

    private func load() async {
        try? database.pruneRevisions()
        let local = (try? database.localHistory(notebookId: notebookId, sectionId: sectionId)) ?? []
        let remote = await RemoteHistory.fetch(notebookId: notebookId, sectionId: sectionId, transport: HTTPTransport()) ?? []
        history = PageHistory(sectionId: sectionId, versions: local + remote.filter { $0.notebookId == notebookId })
        deletedPages = (try? database.deletedSections(notebookId: notebookId)) ?? []
    }

    /// The page then: its ink drawn with the same codec as the canvas, notes as text, chosen items outlined.
    @ViewBuilder private func preview(_ h: PageHistory) -> some View {
        let live = h.shown(at: at, opening: opening)
        let strokes = live.filter { $0.kind == .stroke }.compactMap { v in StrokeCodec.stroke(id: v.id, data: v.data).map { (v.id, $0) } }
        let drawing = PKDrawing(strokes: strokes.map(\.1))
        let height = max(800, strokes.map { $0.1.renderBounds.maxY }.max() ?? 0) + 20
        let width = SectionView.pageWidth
        let scale = 320 / width
        let image = drawing.picture(from: CGRect(x: 0, y: 0, width: width, height: height), scale: 1)
        ZStack(alignment: .topLeading) {
            Image(uiImage: image).resizable().frame(width: 320, height: height * scale)
            ForEach(live.filter { $0.kind == .textbox }, id: \.id) { t in
                textNote(t, scale: scale)
            }
            ForEach(strokes.filter { chosen.contains($0.0) }, id: \.0) { _, s in
                Rectangle().stroke(Color.orange, lineWidth: 1.5)
                    .frame(width: s.renderBounds.width * scale + 6, height: s.renderBounds.height * scale + 6)
                    .offset(x: s.renderBounds.minX * scale - 3, y: s.renderBounds.minY * scale - 3)
            }
        }
        .frame(width: 320, height: height * scale, alignment: .topLeading)
        .background(Color.white)
        .border(Color.gray.opacity(0.3))
        .accessibilityLabel("The page as it was")
    }

    /// One typed note in the preview. Split out with typed locals so the type-checker stays fast.
    private func textNote(_ t: HistoryVersion, scale: CGFloat) -> some View {
        let text: String = t.data["text"]?.string ?? ""
        let fontSize: CGFloat = max(4, CGFloat(t.data["fontSize"]?.double ?? 18) * scale)
        let width: CGFloat = CGFloat(t.data["w"]?.double ?? 300) * scale
        let x: CGFloat = CGFloat(t.data["x"]?.double ?? 0) * scale
        let y: CGFloat = CGFloat(t.data["y"]?.double ?? 0) * scale
        let edge: Color = chosen.contains(t.id) ? .orange : .clear
        return Text(text)
            .font(.system(size: fontSize))
            .frame(width: width, alignment: .topLeading)
            .offset(x: x, y: y)
            .border(edge)
    }
}
