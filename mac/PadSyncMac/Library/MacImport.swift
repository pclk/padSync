import Foundation
import WebKit

extension MacAppModel {
    func importFiles(_ urls: [URL], into folder: String, asBook: Bool = false, select: ((String) -> Void)? = nil) {
        Task {
            var pages: [URL] = []
            for url in urls {
                failedImports.removeAll { $0.url == url }
                if !asBook && ["html", "htm", "xhtml"].contains(url.pathExtension.lowercased()) {
                    pages.append(url)
                } else if let id = await library.importFile(url: url, folderId: folder.isEmpty ? nil : folder, asBook: asBook) {
                    if urls.count == 1 { select?(id) }
                } else {
                    failedImports.append((url, folder, library.importError ?? "Couldn’t read this file."))
                }
            }
            showFailures()
            if !pages.isEmpty { importOptions(folder: folder, pages: pages) }
        }
    }

    private func showFailures() {
        library.importError = failedImports.isEmpty ? nil : failedImports.map { "\($0.url.lastPathComponent) · \($0.reason)" }.joined(separator: "\n")
    }

    func importOptions(folder: String, pages: [URL] = []) {
        let transfer = UUID().uuidString
        let name = library.snapshot.folderMap[folder]?.name ?? "Library"
        var url = URLComponents()
        url.path = "/mac-tools"
        url.queryItems = [.init(name: "show", value: "import"), .init(name: "folder", value: folder),
                          .init(name: "name", value: name), .init(name: "transfer", value: transfer)]
        guard let path = url.string else { return }
        openWeb(path, title: "Import options")
        guard !pages.isEmpty else { return }
        Task {
            // Only deliver user-chosen HTML to this instance of the trusted converter.
            let web = webController.web
            for _ in 0..<120 {
                guard route.webPath == path else { return }
                if let current = web.url, Server.isServer(current), current.path == "/mac-tools",
                   (try? await web.evaluateJavaScript("document.getElementById('pdf-import')?.dataset.transfer") as? String) == transfer { break }
                try? await Task.sleep(for: .milliseconds(100))
            }
            for file in pages {
                guard route.webPath == path, let current = web.url, Server.isServer(current) else { return }
                do {
                    guard (try file.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) <= 100 * 1024 * 1024 else {
                        throw MacChatClient.Failure.server("Choose an HTML file up to 100 MiB.")
                    }
                    let content = try Data(contentsOf: file).base64EncodedString()
                    let delivered = try await web.callAsyncJavaScript("""
                        if (document.getElementById('pdf-import')?.dataset.transfer !== id) return false;
                        const file = new File([Uint8Array.from(atob(bytes), c => c.charCodeAt(0))], name, {type:'text/html'});
                        window.dispatchEvent(new CustomEvent('padsync-import', {detail:{id, file}}));
                        return true;
                        """, arguments: ["id": transfer, "name": file.lastPathComponent, "bytes": content], in: nil, contentWorld: .page)
                    if delivered as? Bool != true { throw MacChatClient.Failure.server("The converter didn’t open. Try again.") }
                } catch { failedImports.append((file, folder, error.localizedDescription)) }
            }
            showFailures()
        }
    }
}
