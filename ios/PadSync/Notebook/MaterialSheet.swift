import GRDB
import SwiftUI

/// Material (plan 7.2a, src/components/MaterialPanel.tsx): for a question page of an annotation
/// pack, its answers, the slide it practises, where it's worked in lessons, the answer sheet and
/// related reading, each with a preview of the material half of its page and an exact Go to page;
/// on any other page of the pack, the questions that point to it. Read-only: previewing moves
/// nothing, and only Go to page leaves the question.
struct MaterialSheet: View {
    struct Resolved: Equatable {
        var notebookId: String
        var sectionId: String
        var documentId: String
        var page: Int
        var size: CGSize
    }

    let notebookId: String
    let current: Entity
    let sections: [Entity]
    let pack: PDFContents
    let database: AppDatabase
    var jump: (String) -> Void
    var openElsewhere: (String, String) -> Void
    @Environment(\.dismiss) private var modalDismiss
    @Environment(\.closePanel) private var closePanel
    /// Closes the side panel it's shown in, or a modal presentation.
    private func dismiss() { if let closePanel { closePanel() } else { modalDismiss() } }
    @State private var resolved: [PackRef: Resolved?] = [:]
    @State private var open: PackRef?

    static let groups: [(kind: String, title: String)] = [
        ("answer", "Answers"), ("taught", "The slide it practises"), ("worked", "Worked in lessons"), ("sheet", "Answer sheet"), ("reading", "Related reading"),
    ]
    static let roles = ["question": "Question", "answer": "Answers", "sheet": "Answer sheet", "material": "Material"]

    private var pdfPage: Int? { current.data["pdf"]?["page"]?.int.map(Int.init) }
    private var documentId: String? { current.data["pdf"]?["documentId"]?.string }
    private var page: PackPage? { pdfPage.flatMap { p in pack.pack.flatMap { $0.indices.contains(p - 1) ? $0[p - 1] : nil } } }

    var body: some View {
        NavigationStack {
            List {
                if let page {
                    Section {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(page.title.isEmpty ? current.data["title"]?.string ?? "Page" : page.title).font(.headline)
                                Spacer()
                                Text(Self.roles[page.role] ?? page.role).font(.caption.weight(.medium)).padding(.horizontal, 8).padding(.vertical, 2)
                                    .background(Color.secondary.opacity(0.12), in: .capsule)
                            }
                            if !page.chapter.isEmpty { Text(page.chapter).font(.caption).foregroundStyle(.secondary) }
                        }
                    }
                    if page.isQuestion {
                        ForEach(Self.groups, id: \.kind) { g in
                            let refs = page.material.filter { $0.kind == g.kind }
                            if !refs.isEmpty {
                                Section(g.title) { ForEach(refs, id: \.self) { refRow($0) } }
                            }
                        }
                        if page.material.isEmpty { Text("No material is linked to this page.").foregroundStyle(.secondary) }
                    } else {
                        let usedBy = questionsUsingThisPage()
                        if usedBy.isEmpty {
                            Text("No question in this notebook points to this page.").foregroundStyle(.secondary)
                        } else {
                            Section("Questions that use this page") {
                                ForEach(usedBy, id: \.id) { s in
                                    Button { dismiss(); jump(s.id) } label: {
                                        HStack { Text(packPage(s)?.title ?? s.data["title"]?.string ?? "Question"); Spacer(); Image(systemName: "chevron.right").foregroundStyle(.tertiary) }
                                    }
                                }
                            }
                        }
                    }
                } else {
                    Text("This PDF has no page map. Annotation packs built for padSync list each question’s answers, worked slides and reading here.")
                        .foregroundStyle(.secondary)
                }
            }
            .navigationTitle("Material")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .task { await resolveAll() }
    }

    @ViewBuilder private func refRow(_ r: PackRef) -> some View {
        let target = resolved[r] ?? nil
        let known = resolved[r] != nil
        let elsewhere = target.map { $0.notebookId != notebookId } ?? false
        VStack(alignment: .leading, spacing: 8) {
            Button { withAnimation { open = open == r ? nil : r } } label: {
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(r.label)
                        if known && target == nil { Text("In “\(r.file)”: import it to open this").font(.caption).foregroundStyle(.secondary) }
                        if elsewhere { Text("In \(r.file.replacingOccurrences(of: ".pdf", with: "", options: [.caseInsensitive, .anchored, .backwards]))").font(.caption).foregroundStyle(.secondary) }
                    }
                    Spacer()
                    if target != nil { Image(systemName: open == r ? "chevron.down" : "chevron.right").foregroundStyle(.tertiary) }
                }
            }
            .disabled(target == nil)
            if open == r, let target {
                MaterialPreview(target: target)
                Button(elsewhere ? "Open in \(r.file.replacingOccurrences(of: ".pdf", with: "", options: [.caseInsensitive, .anchored, .backwards]))" : "Go to page") {
                    dismiss()
                    if elsewhere { openElsewhere(target.notebookId, target.sectionId) } else { jump(target.sectionId) }
                }
                .buttonStyle(.bordered)
            }
        }
    }

    private func packPage(_ s: Entity) -> PackPage? {
        guard s.data["pdf"]?["documentId"]?.string == documentId, let p = s.data["pdf"]?["page"]?.int, let pages = pack.pack, pages.indices.contains(Int(p) - 1) else { return nil }
        return pages[Int(p) - 1]
    }

    /// On a page that isn't a question: the questions in this notebook whose material includes it.
    private func questionsUsingThisPage() -> [Entity] {
        guard let file = pack.packFile, let pdfPage else { return [] }
        return sections.filter { s in packPage(s)?.material.contains { $0.file == file && $0.page == pdfPage } == true }
    }

    /// `resolveRef`: in this notebook when it names this pack's own file, else in any notebook whose
    /// PDF was imported under that name (the newest, if twice).
    private func resolveAll() async {
        guard let page, let documentId else { return }
        let packFile = pack.packFile
        let sections = sections
        let refs = page.material
        let found = (try? await database.writer.read { db -> [PackRef: Resolved?] in
            var out: [PackRef: Resolved?] = [:]
            for r in refs {
                func resolved(_ s: Entity) -> Resolved? {
                    guard let doc = s.data["pdf"]?["documentId"]?.string, let p = s.data["pdf"]?["page"]?.int else { return nil }
                    let w = s.data["pdf"]?["width"]?.double ?? 1376, h = s.data["pdf"]?["height"]?.double ?? 1032
                    return Resolved(notebookId: s.notebookId, sectionId: s.id, documentId: doc, page: Int(p), size: CGSize(width: w, height: h))
                }
                if r.file == packFile {
                    out[r] = sections.first { $0.data["pdf"]?["documentId"]?.string == documentId && $0.data["pdf"]?["page"]?.int == Int64(r.page) }.flatMap(resolved)
                    continue
                }
                let rows = try Entity.fetchAll(db, sql: """
                    SELECT s.* FROM entity s JOIN entity n ON n.id = s.notebookId AND n.deleted = 0
                    WHERE s.kind = 'section' AND s.deleted = 0 AND json_extract(s.data, '$.pdf.name') = ? AND json_extract(s.data, '$.pdf.page') = ?
                    ORDER BY json_extract(n.data, '$.createdAt') DESC LIMIT 1
                    """, arguments: [r.file, r.page])
                out[r] = rows.first.flatMap(resolved)
            }
            return out
        }) ?? [:]
        resolved = found
    }
}

/// The left half of a pack page, where its material is.
private struct MaterialPreview: View {
    let target: MaterialSheet.Resolved
    @State private var image: UIImage?

    var body: some View {
        let ratio = max(1, target.size.width / 2) / max(1, target.size.height)
        ZStack {
            Color.white
            if let image {
                GeometryReader { g in
                    Image(uiImage: image).resizable().frame(width: g.size.width * 2, height: g.size.height).clipped()
                        .frame(width: g.size.width, alignment: .leading).clipped()
                }
            } else {
                ProgressView()
            }
        }
        .aspectRatio(ratio, contentMode: .fit)
        .clipShape(.rect(cornerRadius: 6))
        .overlay(RoundedRectangle(cornerRadius: 6).stroke(Color.secondary.opacity(0.25)))
        .task {
            image = try? await PDFStore.shared.image(documentId: target.documentId, page: target.page, size: target.size, scale: 1)
        }
    }
}
