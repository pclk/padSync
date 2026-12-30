import AppKit
import GRDB
import Observation
import PadData
import PadModel
import UniformTypeIdentifiers

/// One editor per open notebook. Recycled page views never own drafts, undo or paste targets.
@MainActor @Observable
final class MacNotebookEditor {
    struct Target {
        let page: String
        let point: CGPoint
        let width: CGFloat
    }
    /// A text box being written, as it's kept: a line opened meanwhile moves only where it shows.
    struct Draft: Identifiable {
        let original: Entity
        var id: String { original.id }
    }
    /// A row as its page shows it with its drop-downs open as they are, and as it's kept
    /// (PadData.PageOpening). The page, its selection and every gesture use the first.
    @ObservationIgnored var shown: (Entity) -> Entity? = { $0 }
    @ObservationIgnored var stored: (Entity) -> Entity = { $0 }

    private let book: String
    private let store: MacStore
    @ObservationIgnored weak var column: NotebookColumnView?
    @ObservationIgnored var insertion: Target?
    @ObservationIgnored let handles = NotebookHandlesView()
    // Only the start and end affect following. Preview frames stay in AppKit.
    @ObservationIgnored var drag: NotebookDrag? {
        didSet {
            if (oldValue == nil) != (drag == nil) { dragging = drag != nil }
        }
    }
    private var dragging = false
    @ObservationIgnored private var selectInsertedPicture = false
    let history = UndoManager()
    private(set) var selection: NotebookObject?
    private(set) var crop: CGRect?
    private(set) var processing = false
    var draft: Draft?
    /// The page's picture being looked at, larger.
    var preview: ShownPicture?
    var error: String?

    // A pasted picture has a fixed destination. Decoding it and showing its handles
    // don't hold the page in place, unlike working on the picture or editing text.
    var isEditing: Bool { dragging || crop != nil || preview != nil || draft != nil || selection?.text != nil }
    var available: Bool { draft == nil && !processing && crop == nil }

    init(book: String, store: MacStore) {
        self.book = book
        self.store = store
        history.levelsOfUndo = 30
    }

    func select(_ item: NotebookObject?) {
        selection = item
        drag = nil
        crop = nil
        refreshHandles()
    }

    func followMoved() {
        guard !isEditing else { return }
        // The iPad may move before the clipboard image has finished decoding.
        selectInsertedPicture = false
        if selection != nil { select(nil) }
    }

    func reconcile(_ fresh: NotebookObject?) {
        guard let selection else { return }
        // A read already in flight can report an earlier version just after a local commit.
        if let fresh, fresh.row.hlc <= selection.row.hlc { return }
        if fresh == nil {
            let id = selection.row.id
            if let stored = try? store.database.writer.read({ try Entity.fetchOne($0, key: id) }),
               !stored.deleted, stored.hlc == selection.row.hlc { return }
        }
        if crop != nil || drag != nil { error = "This item changed on another device. Select it again to continue." }
        select(fresh)
    }

    private func newRow(_ kind: Entity.Kind, target: Target, size: CGSize) -> Entity {
        let rect = NotebookGeometry.place(size, at: target.point, pageWidth: target.width)
        return Entity(id: UUID().uuidString, kind: kind, notebookId: book, parentId: target.page,
                      data: .object(["x": .double(rect.minX), "y": .double(rect.minY), "w": .double(rect.width)]),
                      hlc: "", deleted: false, dirty: true)
    }

    private func textRow(_ string: String, at target: Target) -> Entity {
        var row = newRow(.textbox, target: target, size: CGSize(width: min(420, target.width), height: 36))
        row.data["text"] = .string(string)
        row.data["fontSize"] = .int(20)
        row.data["color"] = .string("#1f2937")
        return row
    }

    func previewPicture() {
        guard available, let selection, let image = selection.image else { return }
        preview = ShownPicture(id: selection.row.id, title: "Picture on this page", src: image.src)
        if preview == nil { error = "This picture couldn’t be opened." }
    }

    func addText() {
        guard available, let target = column?.pasteTarget() else { return }
        draft = Draft(original: stored(textRow("", at: target)))
    }

    func editText() {
        guard available, let selection, selection.text != nil else { return }
        draft = Draft(original: stored(selection.row))
    }

    func finishText(_ original: Entity, text: String, size: Double) {
        var row = original
        row.data["text"] = .string(text)
        if size != original.data["fontSize"]?.double { row.data["fontSize"] = .double(size) }
        if row.data == original.data || save(row, replacing: original.hlc.isEmpty ? nil : original, name: "Edit Text") {
            draft = nil
        }
    }

    @discardableResult
    func paste(_ board: NSPasteboard = .general) -> Bool {
        guard available, let target = column?.pasteTarget() else { return false }
        if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL],
           let url = urls.first {
            insertFile(url, at: target)
        } else if let data = board.data(forType: .png) ?? board.data(forType: .init("public.jpeg")) ?? board.data(forType: .tiff) {
            insertPicture(at: target) { data }
        } else if let string = board.string(forType: .string) ?? board.data(forType: .rtf).flatMap({
            NSAttributedString(rtf: $0, documentAttributes: nil)?.string
        }), !string.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return commit(textRow(string, at: target), replacing: nil, name: "Paste Text")
        } else if let data = NSImage(pasteboard: board)?.tiffRepresentation {
            insertPicture(at: target) { data }
        } else {
            error = "Copy an image or some text first."
            return false
        }
        return true
    }

    func choosePicture() {
        guard available, let target = column?.pasteTarget() else { return }
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.image]
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        insertFile(url, at: target)
    }

    private func insertFile(_ url: URL, at target: Target) {
        insertPicture(at: target) {
            guard url.isFileURL, (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
            else { return nil }
            return try? Data(contentsOf: url, options: .mappedIfSafe)
        }
    }

    private func insertPicture(at target: Target, data: @escaping @Sendable () -> Data?) {
        processing = true
        selectInsertedPicture = true
        Task {
            defer { processing = false }
            let decoded = await Task.detached(priority: .userInitiated) { data().flatMap(NotebookPicture.read) }.value
            guard let decoded else { error = "Couldn’t read that image. Try a PNG or JPEG."; return }
            let size = decoded.pageSize(pageWidth: target.width)
            var row = newRow(.image, target: target, size: size)
            row.data["h"] = .double(size.height)
            row.data["src"] = .string(decoded.src)
            if commit(row, replacing: nil, name: "Insert Image"), !selectInsertedPicture { select(nil) }
        }
    }

    func beginCrop() {
        guard !processing, let selection, selection.image != nil else { return }
        setCrop(selection.frame)
    }

    func setCrop(_ rect: CGRect?) {
        drag = nil
        crop = rect
        refreshHandles()
        column?.window?.makeFirstResponder(column)
    }

    func applyCrop() {
        guard !processing, let item = selection, let src = item.image?.src, let keep = crop else { return }
        guard keep != item.frame else { setCrop(nil); return }
        processing = true
        Task {
            defer { processing = false }
            let cut = await Task.detached(priority: .userInitiated) {
                NotebookPicture.cropped(src, frame: item.frame, keep: keep)
            }.value
            guard let cut else { error = "Couldn’t crop this image. The original is unchanged."; return }
            var row = item.positioned(keep)
            row.data["src"] = .string(cut.src)
            commit(row, replacing: item.row, name: "Crop Image")
        }
    }

    func move(_ item: NotebookObject, to rect: CGRect) {
        guard available, rect != item.frame else { return }
        commit(item.positioned(rect), replacing: item.row, name: rect.size == item.frame.size ? "Move" : "Resize")
    }

    func duplicate() {
        guard available, let item = selection, let page = column?.mountedPageViews[item.row.parentId] else { return }
        let rect = NotebookGeometry.transform(item.frame, grip: .body, delta: CGPoint(x: 24, y: 24),
                                              pageWidth: page.bounds.width, text: item.text != nil)
        var copy = item.positioned(rect)
        copy.id = UUID().uuidString
        copy.hlc = ""
        commit(copy, replacing: nil, name: "Duplicate")
    }

    func deleteSelection() {
        guard available, let item = selection else { return }
        var row = item.row
        row.deleted = true
        commit(row, replacing: item.row, name: "Delete")
    }

    func copy(to board: NSPasteboard = .general, cut: Bool = false) {
        guard available, let item = selection else { return }
        let ok: Bool
        if let image = item.image, let cg = QuartzRenderer.decodeDataURIImage(image.src) {
            let picture = NSImage(cgImage: cg, size: item.frame.size)
            board.clearContents()
            ok = board.writeObjects([picture])
        } else if let text = item.text {
            board.clearContents()
            ok = board.setString(text.text, forType: .string)
        } else { ok = false }
        guard ok else { error = "Couldn’t copy this item."; return }
        if cut { deleteSelection() }
    }

    private enum EditError: LocalizedError {
        case stale, oversized
        var errorDescription: String? {
            switch self {
            case .stale: "The page or item changed. Your edit wasn’t saved. Reopen the item to try again."
            case .oversized: "This text is too long to sync. Paste a shorter selection."
            }
        }
    }

    /// A completed gesture on the page as it shows.
    @discardableResult
    private func commit(_ row: Entity, replacing previous: Entity?, name: String) -> Bool {
        save(stored(row), replacing: previous.map(stored), name: name)
    }

    /// One write per completed gesture, in the coordinates rows are kept in. Undo is also a synced edit, including a tombstone
    /// for an insertion. Never overwrite intervening changes from another device.
    @discardableResult
    private func save(_ row: Entity, replacing previous: Entity?, name: String) -> Bool {
        do {
            guard row.kind == .image || row.kind == .textbox, row.notebookId == book else { throw EditError.stale }
            if row.kind == .textbox && row.data.serialized().count > 6_000_000 { throw EditError.oversized }
            let replay = history.isUndoing || history.isRedoing
            let saved = try store.database.save([row], validating: { db in
                // On what a drop-down opened, the page is its `fold` row's.
                let parent = try Entity.fetchOne(db, key: row.parentId)
                guard let page = parent?.kind == .fold ? try Entity.fetchOne(db, key: parent!.parentId) : parent, page.kind == .section,
                      !page.deleted, page.notebookId == row.notebookId,
                      let notebook = try Entity.fetchOne(db, key: row.notebookId), notebook.kind == .notebook, !notebook.deleted
                else { throw EditError.stale }
                let current = try Entity.fetchOne(db, key: row.id)
                if let previous {
                    guard let current, current.parentId == previous.parentId, current.kind == previous.kind,
                          current.notebookId == previous.notebookId, current.deleted == previous.deleted else { throw EditError.stale }
                    // An earlier undo of the same object stamped the expected content again.
                    if current.hlc != previous.hlc {
                        guard replay, current.data == (try JSONValue.parse(previous.data.serialized())) else { throw EditError.stale }
                    }
                } else if current != nil { throw EditError.stale }
            })[0]
            store.sync.requestEditSync(reason: "notebook object")
            var before = previous ?? saved
            if previous == nil { before.deleted = true }
            history.registerUndo(withTarget: self) { [before] editor in
                MainActor.assumeIsolated { _ = editor.save(before, replacing: saved, name: name) }
            }
            history.setActionName(name)
            let placed = saved.deleted ? nil : shown(saved)
            select(placed.flatMap(NotebookObject.init))
            // Offset consecutive pastes instead of hiding one copy under the next.
            if previous == nil, let target = insertion, target.page == placed?.parentId {
                let p = CGPoint(x: target.point.x + 24, y: target.point.y + 24)
                insertion = Target(page: target.page, point: p, width: target.width)
            }
            column?.window?.makeFirstResponder(column)
            return true
        } catch {
            self.error = error.localizedDescription
            refreshHandles()
            return false
        }
    }
}
