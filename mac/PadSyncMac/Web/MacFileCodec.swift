import Foundation
import JavaScriptCore
import PadData
import PadModel
import WebKit

/// Run the same bounded file formats as the browser. No account, network or store access.
enum MacFileCodec {
    nonisolated static func row(_ entity: Entity) -> JSONValue {
        .object(["id": .string(entity.id), "notebookId": .string(entity.notebookId),
                 "parentId": .string(entity.parentId), "data": entity.data])
    }

    private nonisolated static let script: String? = Bundle.main.url(forResource: "tools", withExtension: "js", subdirectory: "MarkdownReader")
        .flatMap { try? String(contentsOf: $0, encoding: .utf8) }

    /// Single persistent off-main `JSContext` with `tools.js` evaluated once (instead of allocating
    /// a fresh VM and re-parsing 365 KB of JS on every chat bundle, review sheet, or sheet split).
    private actor JSRunner {
        static let shared = JSRunner()
        private var context: JSContext?

        private func ensureContext(script: String) throws -> JSContext {
            if let context { return context }
            guard let js = JSContext() else { throw CocoaError(.executableLoad) }
            // JavaScriptCore does not supply the browser's TextEncoder.
            let bytes: @convention(block) (String) -> [UInt8] = { Array($0.utf8) }
            js.setObject(bytes, forKeyedSubscript: "utf8" as NSString)
            js.evaluateScript("class TextEncoder { encode(s) { return new Uint8Array(utf8(s)) } }\n" + script)
            if let error = js.exception { throw MacChatClient.Failure.server(error.toString()) }
            context = js
            return js
        }

        func run(input: String, script: String) throws -> JSONValue {
            let js = try ensureContext(script: script)
            js.exception = nil
            js.setObject(input, forKeyedSubscript: "input" as NSString)
            let result = js.evaluateScript("JSON.stringify(PadFiles.convert(JSON.parse(input)))")
            js.setObject(nil, forKeyedSubscript: "input" as NSString)
            if let error = js.exception {
                js.exception = nil
                throw MacChatClient.Failure.server(error.toString())
            }
            guard let json = result?.toString() else { throw CocoaError(.fileReadCorruptFile) }
            return try JSONValue.parse(Data(json.utf8))
        }
    }

    /// Reusable hidden `WKWebView` with `tools.js` loaded once for DOMPurify-backed HTML conversion,
    /// replacing the disposable per-call `WKWebView` + 20 ms `isLoading` polling loop.
    @MainActor
    private final class HTMLRunner: NSObject, WKNavigationDelegate {
        static let shared = HTMLRunner()
        private var web: WKWebView?
        private var ready = false
        private var loadWaiters: [CheckedContinuation<Void, Error>] = []

        private func ensureReady(script: String) async throws -> WKWebView {
            if let web, ready { return web }
            if web == nil {
                let config = WKWebViewConfiguration()
                config.websiteDataStore = .nonPersistent()
                // Inject tools.js once at global scope inside `.defaultClient` so every subsequent convert skips parsing 365 KB of JS.
                config.userContentController.addUserScript(WKUserScript(
                    source: script,
                    injectionTime: .atDocumentStart,
                    forMainFrameOnly: true,
                    in: .defaultClient
                ))
                let view = WKWebView(frame: .zero, configuration: config)
                view.navigationDelegate = self
                web = view
                view.loadHTMLString("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'\">", baseURL: nil)
            }
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
                loadWaiters.append(cont)
            }
            guard let web else { throw URLError(.unknown) }
            return web
        }

        func convert(input: String, script: String) async throws -> JSONValue {
            let view = try await ensureReady(script: script)
            let result = try await view.callAsyncJavaScript(
                "return JSON.stringify(PadFiles.convert(JSON.parse(input)))",
                arguments: ["input": input],
                in: nil,
                contentWorld: .defaultClient
            )
            guard let json = result as? String else { throw CocoaError(.fileReadCorruptFile) }
            return try JSONValue.parse(Data(json.utf8))
        }

        private func finishLoad(_ error: Error? = nil) {
            let waiters = loadWaiters
            loadWaiters.removeAll()
            if let error {
                web?.navigationDelegate = nil
                web = nil
                ready = false
                for w in waiters { w.resume(throwing: error) }
            } else {
                ready = true
                for w in waiters { w.resume() }
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            guard webView === web else { return }
            finishLoad()
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            guard webView === web else { return }
            finishLoad(error)
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            guard webView === web else { return }
            finishLoad(error)
        }

        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            guard webView === web else { return }
            finishLoad(CocoaError(.executableLoad))
        }
    }

    static func convert(_ request: JSONValue) async throws -> JSONValue {
        guard let script else { throw CocoaError(.fileReadNoSuchFile) }
        let input = String(decoding: request.serialized(), as: UTF8.self)
        if request.str("op") == "html" {
            return try await HTMLRunner.shared.convert(input: input, script: script)
        }
        return try await Task.detached(priority: .userInitiated) {
            try await JSRunner.shared.run(input: input, script: script)
        }.value
    }
}
