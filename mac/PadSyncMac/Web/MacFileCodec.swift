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

    private static let script = Bundle.main.url(forResource: "tools", withExtension: "js", subdirectory: "MarkdownReader")
        .flatMap { try? String(contentsOf: $0, encoding: .utf8) }

    static func convert(_ request: JSONValue) async throws -> JSONValue {
        guard let script else { throw CocoaError(.fileReadNoSuchFile) }
        let input = String(decoding: request.serialized(), as: UTF8.self)
        if request.str("op") == "html" { return try await html(input, script: script) }
        return try await Task.detached(priority: .userInitiated) {
            guard let js = JSContext() else { throw CocoaError(.executableLoad) }
            // JavaScriptCore does not supply the browser's TextEncoder.
            let bytes: @convention(block) (String) -> [UInt8] = { Array($0.utf8) }
            js.setObject(bytes, forKeyedSubscript: "utf8" as NSString)
            js.evaluateScript("class TextEncoder { encode(s) { return new Uint8Array(utf8(s)) } }\n" + script)
            if let error = js.exception { throw MacChatClient.Failure.server(error.toString()) }
            js.setObject(input, forKeyedSubscript: "input" as NSString)
            let result = js.evaluateScript("JSON.stringify(PadFiles.convert(JSON.parse(input)))")
            if let error = js.exception { throw MacChatClient.Failure.server(error.toString()) }
            guard let json = result?.toString() else { throw CocoaError(.fileReadCorruptFile) }
            return try JSONValue.parse(Data(json.utf8))
        }.value
    }

    /// DOMPurify needs a DOM. This disposable document receives the file as data only.
    @MainActor private static func html(_ input: String, script: String) async throws -> JSONValue {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: .zero, configuration: config)
        view.loadHTMLString("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'\">", baseURL: nil)
        for _ in 0..<150 where view.isLoading { try await Task.sleep(for: .milliseconds(20)) }
        guard !view.isLoading else { throw URLError(.timedOut) }
        let result = try await view.callAsyncJavaScript(script + "\nreturn JSON.stringify(PadFiles.convert(JSON.parse(input)))",
            arguments: ["input": input], in: nil, contentWorld: .defaultClient)
        guard let json = result as? String else { throw CocoaError(.fileReadCorruptFile) }
        return try JSONValue.parse(Data(json.utf8))
    }
}
