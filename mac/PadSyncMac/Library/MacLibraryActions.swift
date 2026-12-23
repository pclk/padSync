import Foundation
import GRDB
import PadData
import PadModel

/// The library's edits beyond create and rename, written as src/lib/store.ts and
/// src/components/Library.tsx write them, each returning what puts it back (the Undo toast).
extension MacLibraryModel {
    /// A notebook or folder in the library, for actions that take both.
    enum Item: Hashable, Identifiable {
        case notebook(LibraryNotebook)
        case folder(LibraryFolder)

        var id: String {
            switch self {
            case .notebook(let n): n.id
            case .folder(let f): f.id
            }
        }
        var name: String {
            switch self {
            case .notebook(let n): n.title
            case .folder(let f): f.name
            }
        }
        var folderId: String? {
            switch self {
            case .notebook(let n): n.folderId
            case .folder(let f): f.folderId
            }
        }
        var isFolder: Bool { if case .folder = self { true } else { false } }
        var notebook: LibraryNotebook? { if case .notebook(let n) = self { n } else { nil } }
    }

    typealias Undo = @MainActor () -> Void

    func item(_ id: String) -> Item? {
        if let f = snapshot.folderMap[id] { return .folder(f) }
        if let n = snapshot.notebookMap[id] { return .notebook(n) }
        return nil
    }

    func items(_ ids: [String]) -> [Item] { ids.compactMap(item) }

    /// The folder an item sits in ("" = the top level, also when its folder is gone).
    func parentOf(_ item: Item) -> String { Library.folderOf(item.folderId, folders: snapshot.folderMap) }

    /// The folder one level up, or nil at the top level (`parentFolder`).
    func parentFolder(_ item: Item) -> String? {
        let here = parentOf(item)
        guard !here.isEmpty else { return nil }
        return Library.folderOf(snapshot.folderMap[here]?.folderId, folders: snapshot.folderMap)
    }

    /// Items directly inside a folder (notebooks off the shelf and folders).
    func inside(_ folderId: String) -> Int {
        (snapshot.notebooksByFolder[folderId]?.count ?? 0) + (snapshot.foldersByParent[folderId]?.count ?? 0)
    }

    /// "CS2040S › Week 5", or "Top level" (`where`).
    func location(_ item: Item) -> String {
        let path = Library.folderPath(parentOf(item), folders: snapshot.folderMap).map(\.name).joined(separator: " › ")
        return path.isEmpty ? "Top level" : path
    }

    func folderName(_ id: String) -> String {
        id.isEmpty ? "the top level" : "“\(snapshot.folderMap[id]?.name ?? "folder")”"
    }

    /// The items that can go into `to`: not already there, and no folder into itself (`movable`).
    func movable(_ all: [Item], to: String) -> [Item] {
        all.filter { item in
            if parentOf(item) == to { return false }
            if item.isFolder, !to.isEmpty, Library.isWithin(to, item.id, folders: snapshot.folderMap) { return false }
            return true
        }
    }

    // MARK: Writes

    private func writeFolderId(_ ids: [(id: String, to: String)]) throws {
        let fetched = try fetchEntities(ids.map(\.id))
        var rows: [Entity] = []
        rows.reserveCapacity(ids.count)
        for (id, to) in ids {
            guard var e = fetched[id], var obj = e.data.object else { continue }
            if to.isEmpty { obj.removeValue(forKey: "folderId") } else { obj["folderId"] = .string(to) }
            e.data = .object(obj)
            rows.append(e)
        }
        guard !rows.isEmpty else { return }
        try database.save(rows)
        noteLocalWrite()
        sync.requestEditSync()
    }

    /// Puts one item in a folder that may have been made a moment ago, before `snapshot` has it.
    func put(_ id: String, in folder: String) throws -> Undo {
        guard let row = try fetchEntity(id), !row.deleted else { throw CocoaError(.fileNoSuchFile) }
        let from = row.data["folderId"]?.string ?? ""
        try writeFolderId([(id, folder)])
        return { [weak self] in try? self?.writeFolderId([(id, from)]) }
    }

    /// Moves items into `to`; returns how to put each back (`moveItems`).
    @discardableResult
    func move(_ ids: [String], to: String) -> (moved: [Item], undo: Undo)? {
        let ok = movable(items(ids), to: to)
        guard !ok.isEmpty else { return nil }
        let back = ok.map { (id: $0.id, to: parentOf($0)) }
        try? writeFolderId(ok.map { ($0.id, to) })
        return (ok, { [weak self] in try? self?.writeFolderId(back) })
    }

    /// Up one level from wherever each item is.
    func moveUp(_ ids: [String]) -> (moved: [Item], target: String?, undo: Undo)? {
        let all = items(ids)
        let moves = all.compactMap { item -> (Item, String)? in
            guard let to = parentFolder(item), !movable([item], to: to).isEmpty else { return nil }
            return (item, to)
        }
        guard !moves.isEmpty else { return nil }
        let back = moves.map { (id: $0.0.id, to: parentOf($0.0)) }
        try? writeFolderId(moves.map { ($0.0.id, $0.1) })
        let targets = Set(moves.map(\.1))
        return (moves.map(\.0), targets.count == 1 ? targets.first : nil, { [weak self] in try? self?.writeFolderId(back) })
    }

    /// A new folder in `under` holding the items (`group`).
    func group(_ ids: [String], name: String, under: String) -> (folderId: String, count: Int, undo: Undo)? {
        guard let id = try? createFolder(name: name, parentId: under) else { return nil }
        let all = items(ids)
        let ok = all.filter { item in !(item.isFolder && Library.isWithin(id, item.id, folders: snapshot.folderMap)) && item.id != id }
        let back = ok.map { (id: $0.id, to: parentOf($0)) }
        try? writeFolderId(ok.map { ($0.id, id) })
        return (id, ok.count, { [weak self] in
            try? self?.writeFolderId(back)
            try? self?.setDeleted(id: id, deleted: true)
        })
    }

    /// Deletes notebooks and folders; what was inside a deleted folder moves up to the nearest
    /// folder that stays (`deleteFolders`). Returns how to put everything back.
    func delete(_ ids: [String]) -> Undo? {
        let all = items(ids)
        guard !all.isEmpty else { return nil }
        let gone = Set(all.filter(\.isFolder).map(\.id))
        let contents: [(id: String, folderId: String?)] = snapshot.notebooks.map { ($0.id, $0.folderId) } + snapshot.folders.map { ($0.id, $0.folderId) }
        let moves = gone.isEmpty ? [] : Library.moveOutOf(deleting: gone, keep: Set(ids), items: contents, folders: snapshot.folderMap)
        do {
            let fetched = try fetchEntities(moves.map(\.id) + all.map(\.id))
            var rows: [Entity] = []
            rows.reserveCapacity(moves.count + all.count)
            for m in moves {
                guard var e = fetched[m.id], var obj = e.data.object else { continue }
                if m.to.isEmpty { obj.removeValue(forKey: "folderId") } else { obj["folderId"] = .string(m.to) }
                e.data = .object(obj)
                rows.append(e)
            }
            for item in all {
                guard var e = fetched[item.id] else { continue }
                e.deleted = true
                rows.append(e)
            }
            try database.save(rows)
            noteLocalWrite()
            sync.requestEditSync()
        } catch { return nil }
        return { [weak self] in
            guard let self else { return }
            let fetched = (try? self.fetchEntities(all.map(\.id) + moves.map(\.id))) ?? [:]
            var rows: [Entity] = []
            rows.reserveCapacity(all.count + moves.count)
            for item in all {
                if var e = fetched[item.id] { e.deleted = false; rows.append(e) }
            }
            for m in moves {
                guard var e = fetched[m.id], var obj = e.data.object else { continue }
                obj["folderId"] = .string(m.from)
                e.data = .object(obj)
                rows.append(e)
            }
            _ = try? self.database.save(rows)
            self.noteLocalWrite()
            self.sync.requestEditSync()
        }
    }

    /// Archives folders with everything inside them, or brings them back (`setArchived`); returns how to undo it.
    func setArchived(_ ids: [String], _ on: Bool) -> Undo? {
        let changing = ids.filter { id in snapshot.folderMap[id].map { ($0.archivedAt != nil) != on } ?? false }
        guard !changing.isEmpty, writeArchived(changing, on) else { return nil }
        return { [weak self] in _ = self?.writeArchived(changing, !on) }
    }

    private func writeArchived(_ ids: [String], _ on: Bool) -> Bool {
        guard let fetched = try? fetchEntities(ids) else { return false }
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let rows = ids.compactMap { id -> Entity? in
            guard var e = fetched[id], !e.deleted, var obj = e.data.object else { return nil }
            if on { obj["archivedAt"] = .int(now) } else { obj.removeValue(forKey: "archivedAt") }
            e.data = .object(obj)
            return e
        }
        guard !rows.isEmpty, (try? database.save(rows)) != nil else { return false }
        noteLocalWrite()
        sync.requestEditSync()
        return true
    }

    /// A folder set up as a course (`newCourse`): its files live in ~/padSync/Courses/<code>/ on the Mac.
    func setCourseCode(_ code: String, folder id: String) throws {
        guard NewCourseDialog.codeOK(code), var e = try fetchEntity(id), e.kind == .folder,
              !e.deleted, var object = e.data.object else { throw CocoaError(.fileReadNoSuchFile) }
        var course = object["course"]?.object ?? [:]
        course["code"] = .string(code)
        object["course"] = .object(course)
        e.data = .object(object)
        try database.save([e])
        noteLocalWrite()
        sync.requestEditSync()
    }

    func createCourse(name: String, code: String, under: String) throws -> String {
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let id = Self.nanoid()
        var data: [String: JSONValue] = [
            "name": .string(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Untitled folder" : name),
            "createdAt": .int(now),
            "course": .object(["code": .string(code)]),
        ]
        if !under.isEmpty { data["folderId"] = .string(under) }
        let folder = Entity(id: id, kind: .folder, notebookId: "", parentId: "", data: .object(data), hlc: "", deleted: false, dirty: true)
        try database.save([folder])
        noteLocalWrite()
        sync.requestEditSync()
        return id
    }

    /// A blank notebook in a paper (`createBlank`): `pages` pages, and the paper new pages get.
    @discardableResult
    func createNotebook(title: String, paper: MacPaper.Choice, pages: Int, folderId: String) throws -> String {
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        let nbId = Self.nanoid()
        var nbData: [String: JSONValue] = [
            "title": .string(title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Untitled notebook" : title),
            "createdAt": .int(now),
            "paper": paper.json,
        ]
        if !folderId.isEmpty { nbData["folderId"] = .string(folderId) }
        var rows = [Entity(id: nbId, kind: .notebook, notebookId: nbId, parentId: "", data: .object(nbData), hlc: "", deleted: false, dirty: true)]
        for i in 0..<max(1, min(100, pages)) {
            var sec = paper.sectionFields
            sec["order"] = .int(Int64(i + 1))
            sec["createdAt"] = .int(now)
            sec["blocks"] = .array([])
            rows.append(Entity(id: Self.nanoid(), kind: .section, notebookId: nbId, parentId: "", data: .object(sec), hlc: "", deleted: false, dirty: true))
        }
        try database.save(rows)
        noteLocalWrite()
        sync.requestEditSync()
        UserDefaults.standard.set(paper.json.serializedString, forKey: Self.lastPaperKey)
        return nbId
    }

    nonisolated static let lastPaperKey = "padsync.paper.last"

    /// The paper last used for a new notebook (`lastPaper`).
    func lastPaper() -> MacPaper.Choice {
        guard let raw = UserDefaults.standard.string(forKey: Self.lastPaperKey), let v = try? JSONValue.parse(Data(raw.utf8)) else { return MacPaper.Choice() }
        var c = MacPaper.Choice()
        if let t = v["template"]?.string, MacPaper.templates.contains(t) { c.template = t }
        if let x = v["color"]?.string, MacPaper.colorLabels.contains(where: { $0.id == x }) { c.color = x }
        if let w = v["weight"]?.string, ["faint", "normal", "bold"].contains(w) { c.weight = w }
        if let z = v["size"]?.string, MacPaper.sizeLabels.contains(where: { $0.id == z }) { c.size = z }
        return c
    }

    /// Changes a book's reading state (`setReading`): finished, read again, companion, shelf.
    func updateReading(_ id: String, _ patch: (inout [String: JSONValue]) -> Void) {
        updateReadings([id], patch)
    }

    private func updateReadings(_ ids: [String], _ patch: (inout [String: JSONValue]) -> Void) {
        guard let fetched = try? fetchEntities(ids) else { return }
        var rows: [Entity] = []
        rows.reserveCapacity(ids.count)
        for id in ids {
            guard var e = fetched[id], var obj = e.data.object, var reading = obj["reading"]?.object else { continue }
            patch(&reading)
            obj["reading"] = .object(reading)
            e.data = .object(obj)
            rows.append(e)
        }
        guard !rows.isEmpty else { return }
        _ = try? database.save(rows)
        noteLocalWrite()
        sync.requestEditSync()
    }

    /// Books on or off the shelf (`shelve`); returns how to flip them back.
    func setShelf(_ ids: [String], _ on: Bool) -> Undo {
        updateReadings(ids) { $0["shelf"] = .bool(on) }
        return { [weak self] in
            self?.updateReadings(ids) { $0["shelf"] = .bool(!on) }
        }
    }
}

extension JSONValue {
    var serializedString: String { String(data: serialized(), encoding: .utf8) ?? "null" }
}
