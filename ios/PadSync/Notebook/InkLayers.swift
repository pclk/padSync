import Foundation
import GRDB

/// Handwriting layers (FT-037), as src/lib/layers.ts: a notebook's layers are synced on its row
/// (`layers`); each stroke names its own (`layerId`, missing on the first); which one this iPad
/// writes on, hides or shows faintly is this iPad's (meta "layers:<notebookId>"). Changing the
/// view never writes a stroke.
enum InkLayers {
    static let defaultLayer = "default"
    static let defaultOpacity = 0.3

    struct Layer: Sendable, Hashable, Identifiable {
        var id: String
        var name: String
        var kind: String?
        var createdAt: Double

        var json: JSONValue {
            var o: [String: JSONValue] = ["id": .string(id), "name": .string(name), "createdAt": .double(createdAt)]
            if let kind { o["kind"] = .string(kind) }
            return .object(o)
        }
    }

    struct View: Sendable, Hashable {
        var activeLayerId = InkLayers.defaultLayer
        var hiddenLayerIds: [String] = []
        var overlayLayerIds: [String] = []
        var overlayOpacity = InkLayers.defaultOpacity

        var json: JSONValue {
            .object(["activeLayerId": .string(activeLayerId), "hiddenLayerIds": .array(hiddenLayerIds.map(JSONValue.string)),
                     "overlayLayerIds": .array(overlayLayerIds.map(JSONValue.string)), "overlayOpacity": .double(overlayOpacity)])
        }
    }

    enum Role { case active, visible, overlay, hidden }

    /// The layer a stroke is on.
    static func layer(of data: JSONValue) -> String {
        if let id = data["layerId"]?.string, !id.isEmpty { return id }
        return defaultLayer
    }

    /// The notebook's layers, the first (implicit) one included.
    static func layers(notebook data: JSONValue?) -> [Layer] {
        var extra: [Layer] = []
        if case .array(let items)? = data?["layers"] {
            for item in items {
                guard let id = item["id"]?.string else { continue }
                extra.append(Layer(id: id, name: item["name"]?.string ?? "Layer", kind: item["kind"]?.string, createdAt: item["createdAt"]?.double ?? 0))
            }
        }
        let first = extra.first { $0.id == defaultLayer } ?? Layer(id: defaultLayer, name: "Attempt 1", kind: "attempt", createdAt: 0)
        return [first] + extra.filter { $0.id != defaultLayer }
    }

    /// A stored view kept to the layers there are; the active one never hidden.
    static func normalize(_ json: JSONValue?, layers: [Layer]) -> View {
        let ids = Set(layers.map(\.id))
        var v = View()
        if let a = json?["activeLayerId"]?.string, ids.contains(a) { v.activeLayerId = a }
        func list(_ key: String) -> [String] {
            guard case .array(let xs)? = json?[key] else { return [] }
            return xs.compactMap(\.string).filter { ids.contains($0) && $0 != v.activeLayerId }
        }
        v.hiddenLayerIds = list("hiddenLayerIds")
        v.overlayLayerIds = list("overlayLayerIds")
        if let o = json?["overlayOpacity"]?.double, o > 0, o <= 1 { v.overlayOpacity = o }
        return v
    }

    static func role(_ layerId: String, in v: View) -> Role {
        if layerId == v.activeLayerId { return .active }
        if v.hiddenLayerIds.contains(layerId) { return .hidden }
        if v.overlayLayerIds.contains(layerId) { return .overlay }
        return .visible
    }

    /// A stroke's data put on `layerId`.
    static func onLayer(_ data: JSONValue, _ layerId: String) -> JSONValue {
        guard case .object(var o) = data else { return data }
        if layerId == defaultLayer { o["layerId"] = nil } else { o["layerId"] = .string(layerId) }
        return .object(o)
    }
}

extension AppDatabase {
    private static func layerKey(_ notebookId: String) -> String { "layers:\(notebookId)" }

    /// This iPad's view of a notebook's layers.
    func layerView(notebookId: String, layers: [InkLayers.Layer]) throws -> InkLayers.View {
        InkLayers.normalize(try writer.read { db in try Self.meta(db, Self.layerKey(notebookId)) }, layers: layers)
    }

    func setLayerView(_ view: InkLayers.View, notebookId: String) throws {
        try writer.write { db in try Self.setMeta(db, Self.layerKey(notebookId), view.json) }
    }

    /// Adds a layer ("Attempt 2", "Corrections") to the notebook row, which syncs.
    @discardableResult
    func addLayer(notebookId: String, kind: String) throws -> InkLayers.Layer {
        guard var nb = try writer.read({ db in try Entity.fetchOne(db, key: notebookId) }) else { throw DatabaseError(message: "no notebook") }
        let layers = InkLayers.layers(notebook: nb.data)
        let n = layers.filter { ($0.kind ?? "attempt") == kind }.count + 1
        let name = kind == "correction" ? (n == 1 ? "Corrections" : "Corrections \(n)") : kind == "notes" ? "Notes \(n)" : "Attempt \(n)"
        let made = InkLayers.Layer(id: String(newId().prefix(10)), name: name, kind: kind, createdAt: Date().timeIntervalSince1970 * 1000)
        guard case .object(var o) = nb.data else { throw DatabaseError(message: "bad notebook") }
        var list: [JSONValue] = []
        if case .array(let xs)? = o["layers"] { list = xs }
        list.append(made.json)
        o["layers"] = .array(list)
        nb.data = .object(o)
        try save([nb])
        return made
    }

    /// Erases a layer's ink (recoverable in page history) and takes it off the notebook. Not the first.
    @discardableResult
    func deleteLayer(notebookId: String, layerId: String) throws -> Int {
        guard layerId != InkLayers.defaultLayer else { return 0 }
        let strokes = try writer.read { db in
            try Entity.filter(sql: "notebookId = ? AND kind = 'stroke' AND deleted = 0", arguments: [notebookId]).fetchAll(db)
        }.filter { InkLayers.layer(of: $0.data) == layerId }
        try save(strokes.map { var s = $0; s.deleted = true; return s })
        if var nb = try writer.read({ db in try Entity.fetchOne(db, key: notebookId) }), case .object(var o) = nb.data, case .array(let xs)? = o["layers"] {
            o["layers"] = .array(xs.filter { $0["id"]?.string != layerId })
            nb.data = .object(o)
            try save([nb])
        }
        return strokes.count
    }
}
