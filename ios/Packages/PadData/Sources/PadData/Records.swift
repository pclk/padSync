import Foundation
import PadModel
import GRDB

// The rows' GRDB conformances: the values themselves are PadModel's (Records.swift there).

extension Entity: @retroactive FetchableRecord, @retroactive PersistableRecord {
    public static let databaseTableName = "entity"

    public init(row: Row) throws {
        guard let kind = Kind(rawValue: row["kind"]) else {
            throw DatabaseError(message: "unknown entity kind \(String(describing: row["kind"] as String?))")
        }
        self.init(id: row["id"], kind: kind, notebookId: row["notebookId"], parentId: row["parentId"],
                  data: try JSONValue.parse(row["data"]), hlc: row["hlc"], deleted: row["deleted"], dirty: row["dirty"])
    }

    public func encode(to container: inout PersistenceContainer) throws {
        container["id"] = id
        container["kind"] = kind.rawValue
        container["notebookId"] = notebookId
        container["parentId"] = parentId
        container["data"] = data.serialized()
        container["hlc"] = hlc
        container["deleted"] = deleted
        container["dirty"] = dirty
    }
}

extension PadEvent: @retroactive FetchableRecord, @retroactive PersistableRecord {
    public static let databaseTableName = "event"

    public init(row: Row) throws {
        self.init(id: row["id"], notebookId: row["notebookId"], sectionId: row["sectionId"], type: row["type"], t: row["t"],
                  device: row["device"], data: try JSONValue.parse(row["data"]), synced: row["synced"])
    }

    public func encode(to container: inout PersistenceContainer) throws {
        container["id"] = id
        container["notebookId"] = notebookId
        container["sectionId"] = sectionId
        container["type"] = type
        container["t"] = t
        container["device"] = device
        container["data"] = data.serialized()
        container["synced"] = synced
    }
}
