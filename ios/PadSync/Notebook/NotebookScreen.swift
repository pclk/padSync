import PencilKit
import SwiftUI

/// The native notebook editor, full screen: the section column with the web's floating tool and
/// prompt circles over it (no bar; the tool circle's panel has the way back to the library).
/// On the iPhone it is a reader instead (`readOnly`). Waits for the notebook if it hasn't synced
/// to this device yet.
struct NotebookScreen: View {
    @Environment(AppModel.self) private var model
    @AppStorage(NotebookConnection.showButtonKey) private var showConnection = true
    let notebookId: String
    let database: AppDatabase
    let sync: SyncEngine
    var readOnly = false
    /// A place a link asked for (plan 5.3); changes while open move there.
    var target: RouteTarget?
    let onClose: () -> Void
    /// The reader's Cards button.
    var onCards: () -> Void = {}
    /// Another notebook, from Contents.
    var onOpenNotebook: (String) -> Void = { _ in }
    /// A place in a notebook (an exam's revisit link, a citation): the one route (plan 5.3).
    var onOpenAt: ((String, RouteTarget?) -> Void)?
    /// The notebook turned out deleted (here or on another device): the widget's list is stale.
    var onDeleted: () -> Void = {}
    @State private var meta: AppDatabase.NotebookMeta?
    @State private var editor: EditorBox?

    private var syncLine: String {
        switch sync.status {
        case .offline: "Offline. It opens once this iPad is back online."
        case .needsLogin: "Sign in to download it."
        case .error: "Can't reach the server. Trying again…"
        case .localOnly: "Not on this iPad."
        default: "Downloading its pages…"
        }
    }

    var body: some View {
        ZStack {
            Color(red: 0xf1 / 255, green: 0xf5 / 255, blue: 0xf9 / 255).ignoresSafeArea()
            if meta?.deleted == true {
                VStack(spacing: 16) {
                    Image(systemName: "trash").font(.largeTitle).foregroundStyle(.secondary)
                    Text("This notebook was deleted").font(.headline)
                    Text("It was removed on this or another device.").foregroundStyle(.secondary)
                    Button("Back to Library", action: onClose).buttonStyle(.borderedProminent)
                }
            } else if let editor {
                // One controller per notebook: a new id mounts a new one.
                NotebookCanvas(controller: editor.controller)
                    .id(editor.controller.context.notebookId)
                    .ignoresSafeArea()
                    .overlay(alignment: .top) {
                        // A practice or timed paper (plan 7.4): its clock and Submit over the page.
                        if let exam = meta?.notebook?.data["exam"], exam.object != nil {
                            ExamBarView(notebookId: notebookId, exam: exam, database: database, sync: sync) { id, t in
                                if let onOpenAt { onOpenAt(id, t) } else { onOpenNotebook(id) }
                            }
                            .padding(.top, 8)
                        }
                    }
                    .overlay {
                        if !readOnly && showConnection {
                            NotebookConnectionButton(connection: model.notebookConnection, sync: sync,
                                                     belowExam: meta?.notebook?.data["exam"]?.object != nil)
                        }
                    }
            } else {
                // Not here yet: its title, what sync is doing now, and a way back (M-169).
                VStack(spacing: 0) {
                    HStack {
                        Button(action: onClose) { Label("Back to Library", systemImage: "chevron.left") }
                        Spacer()
                    }
                    .padding(.horizontal, 20).padding(.top, 12)
                    Spacer()
                    VStack(spacing: 12) {
                        Text(meta?.notebook?.data["title"]?.string ?? "Notebook").font(.title3.weight(.semibold))
                        ProgressView().progressViewStyle(.linear).frame(width: 220).tint(Color.brand)
                        Text(syncLine).font(.subheadline).foregroundStyle(Color.quiet)
                    }
                    Spacer()
                }
            }
        }
        .statusBarHidden(!readOnly)
        .persistentSystemOverlays(readOnly ? .automatic : .hidden)
        .task(id: notebookId) {
            // Never keep another notebook's editor: its writes and callbacks belong to that notebook.
            if let old = editor, old.controller.context.notebookId != notebookId {
                old.controller.stop()
                editor = nil
                meta = nil
            }
            do {
                // The notebook's row alone: drawing and paging re-read one row and emit nothing.
                for try await next in database.observeNotebookMeta(id: notebookId) {
                    meta = next
                    if next.deleted {
                        // Deleted elsewhere while open (or a stale widget link): stop writing into it.
                        editor?.controller.stop()
                        editor = nil
                        onDeleted()
                        continue
                    }
                    if editor == nil, next.notebook != nil {
                        let box = EditorBox(notebookId: notebookId, database: database, sync: sync, readOnly: readOnly)
                        box.controller.onClose = onClose
                        box.controller.onCards = onCards
                        box.controller.onOpenNotebook = onOpenNotebook
                        if let target { box.controller.go(to: target) }
                        editor = box
                    }
                    if let editor {
                        let title = next.title
                        editor.controller.notebookTitle = { title }
                        let reading = next.notebook?.data["reading"]
                        editor.controller.notebookReading = { reading }
                        let paper = next.notebook?.data["paper"]
                        editor.controller.notebookPaper = { paper }
                        let exam = next.notebook?.data["exam"]
                        editor.controller.notebookExam = { exam }
                    }
                }
            } catch {}
        }
        .onChange(of: target) { _, t in if let t { editor?.controller.go(to: t) } }
        .onDisappear { editor?.controller.stop() }
    }
}

/// Holds the UIKit editor for the screen's lifetime.
@MainActor
final class EditorBox {
    let controller: NotebookViewController

    init(notebookId: String, database: AppDatabase, sync: SyncEngine, readOnly: Bool = false) {
        controller = NotebookViewController(context: EditorContext(notebookId: notebookId, database: database, sync: sync, readOnly: readOnly))
    }
}

struct NotebookCanvas: UIViewControllerRepresentable {
    let controller: NotebookViewController
    func makeUIViewController(context: Context) -> NotebookViewController { controller }
    func updateUIViewController(_ controller: NotebookViewController, context: Context) {}
}

/// Icon only when `compact`, else title and icon.
struct AdaptiveLabelStyle: LabelStyle {
    let compact: Bool
    func makeBody(configuration: Configuration) -> some View {
        if compact { Label(configuration).labelStyle(.iconOnly) } else { Label(configuration).labelStyle(.titleAndIcon) }
    }
}

extension LabelStyle where Self == AdaptiveLabelStyle {
    static func adaptive(compact: Bool) -> AdaptiveLabelStyle { AdaptiveLabelStyle(compact: compact) }
}

struct SyncBadge: View {
    let sync: SyncEngine
    var compact = false

    var body: some View {
        Label(sync.heldRows > 0 ? "\(label) · \(sync.heldRows) too large" : label, systemImage: sync.heldRows > 0 ? "exclamationmark.icloud" : icon)
            .labelStyle(.adaptive(compact: compact))
            .accessibilityLabel(sync.heldRows > 0 ? "\(label). \(sync.heldRows) edits too large to sync stay on this iPad." : label)
            .font(.caption)
            .foregroundStyle(color)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(color.opacity(0.1), in: Capsule())
    }

    private var label: String {
        switch sync.status {
        case .idle: "Starting"
        case .syncing: "Syncing"
        case .synced: "Synced"
        case .offline: "Offline"
        case .localOnly: "Local only"
        case .needsLogin: "Signed out"
        case .error: "Sync error"
        }
    }

    private var icon: String {
        switch sync.status {
        case .synced: "checkmark.icloud"
        case .syncing, .idle: "arrow.triangle.2.circlepath.icloud"
        case .offline, .localOnly: "icloud.slash"
        case .needsLogin, .error: "exclamationmark.icloud"
        }
    }

    private var color: Color {
        switch sync.status {
        case .synced: .green
        case .needsLogin, .error: .red
        default: .secondary
        }
    }
}
