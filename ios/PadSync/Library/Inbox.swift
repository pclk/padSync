import Foundation

/// PDFs the Share extension saved to the App Group, named `<ms>-<original name>`.
enum Inbox {
    static let waiting = Notification.Name("padsync.inbox")

    static func files(in folder: URL? = AppGroup.inbox) -> [URL] {
        guard let folder else { return [] }
        return ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil)) ?? [])
            .filter { $0.pathExtension.lowercased() == "pdf" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    /// Every waiting PDF with its bytes: the bridge's `inbox` op, for web apps from before `inboxList`.
    static func list(in folder: URL? = AppGroup.inbox) -> [(id: String, name: String, base64: String)] {
        files(in: folder).compactMap { url in
            guard let data = try? Data(contentsOf: url) else { return nil }
            let id = url.lastPathComponent
            return (id, InboxNames.displayName(for: id), data.base64EncodedString())
        }
    }

    /// The waiting PDFs, names and sizes only: no file is read.
    static func entries(in folder: URL? = AppGroup.inbox) -> [(id: String, name: String, size: Int)] {
        guard let folder else { return [] }
        let urls = ((try? FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: [.fileSizeKey])) ?? [])
            .filter { $0.pathExtension.lowercased() == "pdf" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        return urls.map { url in
            let id = url.lastPathComponent
            return (id, InboxNames.displayName(for: id), (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
    }

    /// One waiting PDF's bytes, by its id from `entries`; nil if it's gone or the id isn't a plain name.
    nonisolated static func read(_ id: String, in folder: URL? = AppGroup.inbox) -> (id: String, name: String, base64: String)? {
        guard let folder, safe(id), let data = try? Data(contentsOf: folder.appendingPathComponent(id)) else { return nil }
        return (id, InboxNames.displayName(for: id), data.base64EncodedString())
    }

    /// Only plain names from the inbox, never a path.
    nonisolated static func safe(_ id: String) -> Bool { !id.isEmpty && !id.contains("/") && !id.hasPrefix(".") }

    static func remove(_ ids: [String], in folder: URL? = AppGroup.inbox) {
        guard let folder else { return }
        for id in ids where safe(id) {
            try? FileManager.default.removeItem(at: folder.appendingPathComponent(id))
        }
    }
}

