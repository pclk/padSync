import Foundation
import GRDB
import PadData
import PadModel
import SwiftUI
import WebKit

/// Only the typed activity data reaches the bundled player. Ordinary HTML tools
/// keep their own unprivileged viewer and never get a progress handler.
struct CodePractice: Identifiable, Sendable, Equatable {
    let id: String
    let payload: String
    let concept: String
    let title: String
    let language: String
    let stepCount: Int
    let week: Int

    init?(_ tool: String, concept: String) {
        let prefix = "<!--padsync-practice-v1:"
        guard tool.hasPrefix(prefix), tool.utf8.count < 120_000, !concept.isEmpty,
              let end = tool.range(of: "-->")?.lowerBound else { return nil }
        let payload = String(tool[tool.index(tool.startIndex, offsetBy: prefix.count)..<end])
        guard let data = Data(base64Encoded: payload), let json = try? JSONValue.parse(data),
              json["concept"]?.string == concept, let id = json["id"]?.string, id.count == 32, id.allSatisfy(\.isHexDigit),
              let title = json["title"]?.string, let week = json["week"]?.int,
              let language = json["language"]?.string, ["python", "matlab", "shell"].contains(language),
              let questions = json["questions"]?.array, !questions.isEmpty, json["sources"]?.array != nil else { return nil }
        self.id = id
        self.payload = payload
        self.concept = concept
        self.title = title
        self.week = Int(week)
        self.language = language
        stepCount = questions.count
    }

    var label: String { "Week \(week) · \(title)" }

    func studyID(course: String) -> String {
        String(("study-" + course + "-" + concept).prefix(100))
    }

    func page(state: String) throws -> String {
        func resource(_ path: String, _ ext: String, _ directory: String? = nil) throws -> Data {
            guard let url = Bundle.main.url(forResource: path, withExtension: ext, subdirectory: directory)
                else { throw CocoaError(.fileNoSuchFile) }
            return try Data(contentsOf: url)
        }
        let template = try resource("player", "html", "code-practice")
        let runner = try resource("runner", "js", "code-practice")
        let python = language == "python"
        let loader = python ? try resource("micropython", "mjs").base64EncodedString() : ""
        let binary = python ? try resource("micropython", "wasm").base64EncodedString() : ""
        return String(decoding: template, as: UTF8.self)
            .replacingOccurrences(of: "__STATE__", with: Data(state.utf8).base64EncodedString())
            .replacingOccurrences(of: "__LESSON__", with: payload)
            .replacingOccurrences(of: "__RUNNER__", with: runner.base64EncodedString())
            .replacingOccurrences(of: "__PYTHON__", with: loader)
            .replacingOccurrences(of: "__WASM__", with: binary)
    }
}

#if os(macOS)
typealias PracticeRepresentable = NSViewRepresentable
#else
typealias PracticeRepresentable = UIViewRepresentable
#endif

struct CodePracticeView: PracticeRepresentable {
    let practice: CodePractice
    let courseId: String
    let database: AppDatabase
    let sync: SyncEngine

    @MainActor final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        let owner: CodePracticeView
        let key: String
        var pending: String?
        var saveTask: Task<Void, Never>?
        weak var view: WKWebView?

        init(_ owner: CodePracticeView) {
            self.owner = owner
            key = owner.practice.studyID(course: owner.courseId)
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void) {
            decisionHandler(action.request.url?.absoluteString == "about:blank" && action.targetFrame?.isMainFrame == true ? .allow : .cancel)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.frameInfo.isMainFrame, let json = message.body as? String, json.utf8.count <= 100_000,
                  let data = try? JSONValue.parse(Data(json.utf8)), data["id"]?.string == owner.practice.id else { return }
            pending = json
            saveTask?.cancel()
            saveTask = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
                self?.flush()
            }
        }

        func record() throws -> Entity? {
            let key = key
            return try owner.database.writer.read { db in try Entity.fetchOne(db, key: key) }
        }

        func flush() {
            guard let json = pending else { return }
            do {
                let concept = owner.practice.concept, key = key
                let old = try record()
                var row = old ?? Entity(id: key, kind: .study, notebookId: owner.courseId, parentId: "",
                    data: .object(["concept": .string(concept), "questions": .array([]), "gaps": .array([]),
                                   "conversations": .array([]), "recorded": .array([])]),
                    hlc: "", deleted: false, dirty: false)
                guard row.kind == .study, row.notebookId == owner.courseId, !row.deleted, row.data["concept"]?.string == concept
                    else { throw CocoaError(.fileWriteUnknown) }
                row.data["updatedAt"] = .int(Int64(Date().timeIntervalSince1970 * 1000))
                row.data["codePractice"] = .string(json)
                try owner.database.save([row]) { db in
                    guard try Entity.fetchOne(db, key: key)?.hlc == old?.hlc else { throw CocoaError(.fileWriteUnknown) }
                }
                pending = nil
                owner.sync.requestSync(reason: "code practice")
            } catch {
                view?.evaluateJavaScript("document.getElementById('saveState').textContent='Couldn’t save this attempt.'")
            }
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    private func make(_ context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(context.coordinator, name: "codeProgress")
        let view = WKWebView(frame: .zero, configuration: config)
        context.coordinator.view = view
        view.navigationDelegate = context.coordinator
        do {
            let saved = try context.coordinator.record()?.data["codePractice"]?.string ?? ""
            view.loadHTMLString(try practice.page(state: saved), baseURL: nil)
        } catch {
            view.loadHTMLString("<p>Couldn’t load the practice files. Close and try again.</p>", baseURL: nil)
        }
        return view
    }

    #if os(macOS)
    func makeNSView(context: Context) -> WKWebView { make(context) }
    func updateNSView(_ view: WKWebView, context: Context) {}
    static func dismantleNSView(_ view: WKWebView, coordinator: Coordinator) { coordinator.flush() }
    #else
    func makeUIView(context: Context) -> WKWebView { make(context) }
    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: Coordinator) { coordinator.flush() }
    #endif
}
