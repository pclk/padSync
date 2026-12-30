#if DEBUG
import AppKit
import Network
import PadData
import PadModel
import WebKit

/// Debug builds only: a JSON control surface for the Mac app check (scripts/two-device/mac-app.mjs),
/// like the iPad app's (ios/PadSync/Debug/TestControlServer.swift). It starts only when the app is
/// launched with `-testControlPort <port>`, and listens on 127.0.0.1 alone.
///
///   GET  /health
///   GET  /state                  window, page, badge and the notifications asked for
///   POST /action {type, …}       park, present, open {path}, eval {js}, focus {value}, snapshot {path}
@MainActor
final class TestControlServer {
    private static var shared: TestControlServer?

    static func startIfRequested(app: AppDelegate) {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-testControlPort"), i + 1 < args.count,
              let raw = UInt16(args[i + 1]), let port = NWEndpoint.Port(rawValue: raw) else { return }
        shared = TestControlServer(app: app, port: port)
    }

    private weak var app: AppDelegate?
    private var listener: NWListener?

    private init(app: AppDelegate, port: NWEndpoint.Port) {
        self.app = app
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: port)
        params.allowLocalEndpointReuse = true
        guard let listener = try? NWListener(using: params) else {
            NSLog("TestControlServer: couldn't listen on \(port)")
            return
        }
        listener.newConnectionHandler = { [weak self] conn in
            Task { @MainActor in self?.accept(conn) }
        }
        listener.start(queue: .main)
        self.listener = listener
        NSLog("TestControlServer: listening on 127.0.0.1:\(port)")
    }

    private func accept(_ conn: NWConnection) {
        conn.start(queue: .main)
        receive(conn, buffer: Data())
    }

    private func receive(_ conn: NWConnection, buffer: Data) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 1 << 20) { [weak self] data, _, done, error in
            Task { @MainActor in
                guard let self else { return conn.cancel() }
                var buf = buffer
                if let data { buf.append(data) }
                if let request = Self.parse(buf) {
                    let (status, body) = await self.handle(request)
                    self.respond(conn, status: status, body: body)
                } else if done || error != nil {
                    conn.cancel()
                } else {
                    self.receive(conn, buffer: buf)
                }
            }
        }
    }

    private struct Request {
        var method: String
        var path: String
        var body: [String: Any]
    }

    private static func parse(_ data: Data) -> Request? {
        guard let end = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: data[..<end.lowerBound], as: UTF8.self)
        var lines = head.components(separatedBy: "\r\n")
        let start = lines.removeFirst().split(separator: " ")
        guard start.count >= 2 else { return Request(method: "BAD", path: "", body: [:]) }
        var length = 0
        for line in lines {
            let parts = line.split(separator: ":", maxSplits: 1)
            if parts.count == 2, parts[0].lowercased() == "content-length" { length = Int(parts[1].trimmingCharacters(in: .whitespaces)) ?? 0 }
        }
        let bodyStart = end.upperBound
        guard data.count - bodyStart >= length else { return nil }
        let body = (try? JSONSerialization.jsonObject(with: data[bodyStart..<(bodyStart + length)])) as? [String: Any] ?? [:]
        let path = URLComponents(string: String(start[1]))?.path ?? ""
        return Request(method: String(start[0]), path: path, body: body)
    }

    private func respond(_ conn: NWConnection, status: Int, body: Any) {
        let data = (try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys, .fragmentsAllowed])) ?? Data("{}".utf8)
        let head = "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Error")\r\nContent-Type: application/json\r\nContent-Length: \(data.count)\r\nConnection: close\r\n\r\n"
        conn.send(content: Data(head.utf8) + data, completion: .contentProcessed { _ in conn.cancel() })
    }

    private func handle(_ r: Request) async -> (Int, Any) {
        guard let app else { return (503, ["error": "no app"]) }
        switch (r.method, r.path) {
        case ("GET", "/health"):
            return (200, ["ok": true])
        case ("GET", "/state"):
            return (200, state(app))
        case ("POST", "/action"):
            return await act(app, r.body)
        default:
            return (404, ["error": "no route \(r.method) \(r.path)"])
        }
    }

    private func state(_ app: AppDelegate) -> [String: Any] {
        let window = app.window.window
        return [
            "parked": app.window.parked,
            "shellMode": app.window.shellMode.rawValue,
            "webStarted": app.web.hasStarted,
            "nativePath": app.appModel.webPath,
            "workspacePage": app.appModel.sources.workspaceContext.split(separator: "\n").dropFirst().first.map(String.init) ?? "",
            "activitySteps": app.appModel.sources.activitySteps,
            "readingFile": app.appModel.sources.previewReading.str("file"),
            "readingExcerpt": app.appModel.sources.previewReading.rows("excerpts").first?.str("title") ?? "",
            "originalName": app.appModel.sources.selectedSource?.name ?? "",
            "originalPage": app.appModel.sources.previewPage ?? 0,
            "runProgress": app.appModel.sources.activeJob?.activity.any ?? NSNull(),
            "workspaceReady": app.appModel.sources.workspaceReady,
            "sourcesWorkspace": app.appModel.sources.workspaceTab,
            "updatePagesCourse": app.appModel.sources.updatePagesCourse ?? "",
            "hasSheet": window?.attachedSheet != nil,
            "nativeNotebooks": app.appModel.library.snapshot.notebooks.count,
            "nativePendingCards": app.store.pendingCardsCount,
            "nativeSyncStatus": app.store.sync.status.rawValue,
            "key": window?.isKeyWindow ?? false,
            "visible": window?.isVisible ?? false,
            "alpha": window?.alphaValue ?? 0,
            "miniaturized": window?.isMiniaturized ?? false,
            "url": app.web.loadedWebView?.url?.absoluteString ?? NSNull(),
            "title": app.web.loadedWebView?.title ?? "",
            "badge": app.notifier.badge,
            "dockBadge": NSApp.dockTile.badgeLabel ?? NSNull(),
            "occlusionSwitch": app.web.loadedWebView?.responds(to: Occlusion.selector) ?? true,
            "notices": app.notifier.log.map { n -> [String: Any] in ["kind": n.kind, "id": n.id, "title": n.title, "body": n.body, "path": n.path ?? NSNull()] },
        ]
    }

    /// A menu, popover or sheet, which has a window of its own.
    private var openMenu: NSWindow? {
        NSApp.windows.last { $0.isVisible && ($0.isSheet || String(describing: type(of: $0)).contains("Popover")) }
    }

    /// Where the control VoiceOver calls `label` is, from the window's top left.
    private func middle(of label: String, in window: NSWindow) -> NSPoint? {
        guard let content = window.contentView else { return nil }
        // SwiftUI builds what VoiceOver reads only once something asks for it.
        _ = NSApp.perform(NSSelectorFromString("accessibilitySetValue:forAttribute:"), with: true, with: "AXEnhancedUserInterface")
        // SwiftUI's elements answer these without declaring the protocol.
        func value(_ e: NSObject, _ key: String) -> Any? { e.responds(to: NSSelectorFromString(key)) ? e.value(forKey: key) : nil }
        func find(_ e: NSObject, _ depth: Int) -> NSRect? {
            guard depth < 60 else { return nil }
            if ["accessibilityLabel", "accessibilityTitle"].contains(where: { value(e, $0) as? String == label }), let frame = (value(e, "accessibilityFrame") as? NSValue)?.rectValue, !frame.isEmpty { return frame }
            for child in value(e, "accessibilityChildren") as? [NSObject] ?? [] { if let found = find(child, depth + 1) { return found } }
            return nil
        }
        return find(content, 0).map { frame in
            let p = window.convertPoint(fromScreen: NSPoint(x: frame.midX, y: frame.midY))
            return NSPoint(x: p.x, y: content.bounds.height - p.y)
        }
    }

    private func act(_ app: AppDelegate, _ body: [String: Any]) async -> (Int, Any) {
        switch body["type"] as? String {
        case "park":
            app.window.park()
            return (200, state(app))
        case "present":
            app.window.present()
            return (200, state(app))
        case "shell":
            guard let raw = body["mode"] as? String,
                  let mode = MainWindowController.ShellMode(rawValue: raw) else {
                return (400, ["error": "bad shell mode"])
            }
            app.window.setShellMode(mode)
            if mode == .native { app.store.start() }
            return (200, state(app))
        case "open":
            guard let path = Links.safePath(body["path"] as? String) else { return (400, ["error": "bad path"]) }
            app.open(path)
            return (200, state(app))
        case "settingsSection":
            guard app.appModel.route == .settings, let section = body["section"] as? String,
                  ["account", "appearance", "library", "notebook", "writing", "keyboard", "ai", "agents",
                   "performance", "canvas", "advanced"].contains(section) else {
                return (400, ["error": "open Settings and choose a section"])
            }
            app.appModel.settingsSection = section
            return (200, state(app))
        case "notebookLayout":
            guard let window = app.window.window, let content = window.contentView else {
                return (400, ["error": "no window"])
            }
            if let chat = body["chat"] as? Bool { app.appModel.currentNotebook?.showChatPanel = chat }
            if body["pauseFollow"] as? Bool == true, let book = app.appModel.currentNotebook {
                book.followIPad = false
                window.makeFirstResponder(book.column)
            }
            if let width = (body["width"] as? NSNumber)?.doubleValue {
                let height = (body["height"] as? NSNumber)?.doubleValue ?? content.bounds.height
                window.setContentSize(NSSize(width: width, height: height))
            }
            content.layoutSubtreeIfNeeded()
            var result: [String: Any] = ["width": content.bounds.width, "height": content.bounds.height, "sheet": window.attachedSheet != nil]
            if let book = app.appModel.currentNotebook {
                if body["pasteImage"] as? Bool == true {
                    let board = NSPasteboard.withUniqueName()
                    defer { board.releaseGlobally() }
                    let page = QuartzRenderer.PageSpec(width: 240, height: 160, template: "dots", pdf: nil, strokes: [], texts: [], images: [])
                    guard let png = QuartzRenderer.renderPNG(page: page, scale: 1, pdfProvider: { _ in nil }),
                          board.setData(png, forType: .png), book.editor.paste(board) else {
                        return (400, ["error": "could not paste the test image"])
                    }
                }
                result["selectedImage"] = book.editor.selection?.image != nil
                result["following"] = book.remoteFollowTarget != nil
                result["ipadHere"] = app.store.latestRemoteView?.notebookId == book.notebookId
                result["draft"] = book.chat.draft
                result["model"] = book.chat.selectedModel
                result["account"] = book.chat.selectedAccount
                result["thread"] = book.chat.selectedThreadId ?? ""
                result["chatTitle"] = book.chat.selectedThread?.title ?? ""
            }
            let column = app.appModel.currentNotebook?.column
            if let column, let scroll = column.enclosingScrollView {
                if let y = (body["scrollTo"] as? NSNumber)?.doubleValue {
                    scroll.contentView.scroll(to: NSPoint(x: scroll.contentView.bounds.minX, y: y))
                    scroll.reflectScrolledClipView(scroll.contentView)
                }
                let viewport = scroll.contentView.bounds
                result["documentFits"] = viewport.minX <= 1 && viewport.maxX >= column.frame.width - 1
                result["canvasWidth"] = scroll.frame.width
                result["canvasTop"] = scroll.convert(scroll.bounds, to: content).minY
                result["top"] = viewport.minY
            }
            var view: NSView? = column
            while let child = view {
                if let split = child as? NSSplitView {
                    let frame = split.convert(split.bounds, to: content)
                    result["left"] = frame.minX
                    result["right"] = frame.maxX
                    result["panes"] = split.arrangedSubviews.count
                    break
                }
                view = child.superview
            }
            return (200, result)
        case "link":
            guard let raw = body["url"] as? String, let url = URL(string: raw) else { return (400, ["error": "bad url"]) }
            app.application(NSApp, open: [url])
            return (200, state(app))
        case "focus":
            app.web.setFocused(body["value"] as? Bool ?? true)
            return (200, state(app))
        case "bridgeSetUp", "bridgeStatus":
            // The bridge in a repository the check names, never the installed agent's, and without
            // `install` (it would replace this Mac's real launchd agent). The check points the
            // bridge's config elsewhere with PADSYNC_BRIDGE_CONFIG in the app's environment.
            guard let repo = body["repository"] as? String, let location = Bridge.Location.inRepository(repo) else { return (400, ["error": "no bridge in repository"]) }
            if body["type"] as? String == "bridgeSetUp" {
                do {
                    let result = await Bridge.setUp(location, server: Server.baseURL, token: try await app.makeToken(), install: false)
                    if !result.ok { return (200, ["ok": false, "title": result.title, "detail": result.detail]) }
                } catch {
                    return (200, ["ok": false, "title": "token", "detail": error.localizedDescription])
                }
            }
            let (status, raw) = await Bridge.status(location)
            guard let status else { return (200, ["ok": false, "title": "status", "detail": raw.output]) }
            return (200, ["ok": true, "health": "\(status.health)", "summary": status.summary, "authOk": status.auth?.ok ?? false])
        case "recoverPipeline":
            app.appModel.sources.recoveryJob = body["jobId"] as? String
            return (200, state(app))
        case "importCourseFile":
            let model = app.appModel.sources
            guard Server.testBase != nil, let root = ProcessInfo.processInfo.environment["PADSYNC_TEST_HOME"],
                  let id = body["courseId"] as? String, model.liveRun(courseId: id),
                  let code = model.courses.first(where: { $0.id == id })?.courseCode,
                  let name = body["name"] as? String, name == (name as NSString).lastPathComponent
            else { return (400, ["error": "Expected a file and a running test course"]) }
            do {
                let home = URL(fileURLWithPath: root)
                let folder = try MacSourcesModel.courseDirectory(code, home: home)
                let (copied, errors) = MacSourcesModel.importFiles([home.appendingPathComponent(name)], into: folder)
                guard errors.isEmpty else { return (400, ["error": errors.joined()]) }
                let added = try await model.scanFolder(courseId: id, code: code, web: app.web, imported: copied, home: home)
                return (200, ["added": added ?? -1])
            } catch { return (400, ["error": error.localizedDescription]) }
        case "materials":
            // Any request as Native Sources sends it, with its update check.
            guard let request = body["request"] as? [String: Any] else { return (400, ["error": "no request"]) }
            do { return (200, ["json": try await app.web.materials(request)]) }
            catch { return (200, ["error": error.localizedDescription]) }
        case "materialsReview":
            guard let course = body["courseId"] as? String else { return (400, ["error": "no course"]) }
            do {
                var request: [String: Any] = ["courseId": course, "action": "review"]
                if let id = body["reprocess"] as? String {
                    let files = app.appModel.sources.sourcesByCourse[course] ?? []
                    guard let file = files.first(where: { $0.id == id && $0.state == "processed" }) else {
                        return (400, ["error": "no processed file"])
                    }
                    var selection = MacSourceSelection(excluded: Set(files.filter(\.needsProcessing).map(\.id)))
                    selection.set(file, selected: true)
                    request = selection.reviewRequest(course: course, files: files, refreshCatalog: false)
                }
                if let change = body["change"] as? [String: Any] {
                    request["action"] = "configure"
                    request["preset"] = "saver"
                    request["change"] = change
                }
                if let fields = body["courseModels"] as? [String: Any] {
                    let data = try JSONSerialization.data(withJSONObject: fields)
                    let selection = try JSONDecoder().decode(CourseModelReview.Selection.self, from: data)
                    request["action"] = "models"
                    request["modelEdit"] = try selection.edit(saveDefault: body["saveDefault"] as? Bool ?? false)
                }
                if let edit = body["sourcePlan"] as? [String: Any] {
                    request["action"] = "sourcePlan"
                    request["edit"] = edit
                }
                let json = try await app.web.materials(request)
                let review = try JSONDecoder().decode(MaterialsReview.self, from: Data(json.utf8))
                let selected = review.presets.first { $0.id == review.selected }
                let payload: [String: Any] = ["topics": review.topics, "pending": review.pending, "presets": review.presets.count,
                              "includedIds": review.inspection?.rows.filter(\.included).map(\.id) ?? [],
                              "included": review.inspection?.count ?? -1, "scope": review.inspection?.label ?? "",
                              "modelSummary": review.courseModels.summary, "inherited": review.courseModels.inherited,
                              "fallbacks": selected?.fallbacks?.map(\.model) ?? [],
                              "account": selected?.account ?? "", "model": selected?.modelId ?? "",
                              "effort": selected?.effort ?? "", "tokens": selected?.estimate.sourceTokens ?? 0]
                return (200, payload)
            } catch { return (200, ["error": error.localizedDescription]) }
        case "coursePanel":
            guard let panel = body["panel"] as? String,
                  ["Overview", "Pipeline", "Activity", "Review", "Study", "Inspector", "Topics", "Run log", "Settings"].contains(panel),
                  let course = app.appModel.sources.selectedCourse else { return (400, ["error": "unknown course or panel"]) }
            app.appModel.showCourse(course.id, panel: panel)
            return (200, state(app))
        case "library":
            // Puts the native library in a state to check or screenshot: a folder, a view, a selection, a dialog.
            guard let m = app.appModel else { return (503, ["error": "no native shell"]) }
            if let route = body["route"] as? String {
                m.route = route == "books" ? .books : route == "archive" ? .archive : route == "deleted" ? .deleted : .library
            }
            if let folder = body["folder"] as? String { m.currentFolderId = folder; m.route = .library }
            if let view = body["view"] as? String, LibraryPersonalization.layoutsAvailable.contains(view) {
                if m.currentFolderId.isEmpty { UserDefaults.standard.set(view, forKey: "padsync.library.view") }
                else { m.library.presentation.layouts[m.currentFolderId] = view }
            }
            if let ids = body["select"] as? [String] { m.librarySelection = Set(ids) }
            if let dialog = body["dialog"] as? String {
                let ids = body["ids"] as? [String] ?? []
                m.libraryDialog = switch dialog {
                case "newNotebook": .newNotebook(under: m.currentFolderId)
                case "newCourse": .newCourse(under: m.currentFolderId)
                case "newFolder": .folderName(under: m.currentFolderId, group: nil)
                case "move": .move(ids)
                case "rename": ids.first.map { .rename($0) }
                default: nil
                }
            }
            return (200, ["ok": true, "folder": m.currentFolderId, "selected": Array(m.librarySelection), "notebooks": m.library.snapshot.notebooks.count])
        case "importPDF":
            // {path, upload?}: an import as the library makes it, or one kept on this Mac by choice.
            guard let path = body["path"] as? String else { return (400, ["error": "no path"]) }
            let library = app.appModel.library, url = URL(fileURLWithPath: path)
            let made = body["upload"] as? Bool == false ? await library.importFile(url: url, upload: false) : await library.importFile(url: url)
            guard let made, let page = try? await app.store.database.writer.read({ try AppDatabase.liveSections($0, notebookId: made).first }) else {
                return (500, ["error": library.importError ?? "import failed"])
            }
            return (200, ["notebook": made, "document": page.data["pdf"]?.str("documentId") ?? "", "hlc": page.hlc])
        case "sendKeptPDFs":
            // {undecided?}: the pass a connection starts; first as if nothing had been chosen for the
            // PDFs here, as for ones imported before uploading was the default.
            if body["undecided"] as? Bool == true {
                try? await app.store.database.writer.write { try AppDatabase.setMeta($0, MacPDFUploads.placesKey, .object([:])) }
            }
            return (200, ["done": await app.store.pdfUploads.pass(), "waiting": app.store.pdfUploads.waiting])
        case "palette":
            // ⌘K as a person uses it: {open?, floating?, query?, keys?: ["down", "cmd+return"]}. The keys are real key
            // events, so they go through PaletteKeys. Answers with the rows once the lookups are in.
            guard let m = app.appModel, let window = app.window.window else { return (503, ["error": "no native shell"]) }
            if let open = body["open"] as? Bool {
                m.paletteOpen = open
                try? await Task.sleep(for: .milliseconds(150))
            }
            if body["floating"] as? Bool == true {
                GlobalPalette.shared.toggle()
                try? await Task.sleep(for: .milliseconds(150))
            }
            if let query = body["query"] as? String { m.palette.query = query }
            let codes: [String: UInt16] = ["a": 0, "7": 26, "return": 36, "tab": 48, "space": 49, "backspace": 51, "esc": 53, "left": 123, "right": 124, "down": 125, "up": 126]
            for name in body["keys"] as? [String] ?? [] {
                let parts = name.split(separator: "+").map(String.init)
                guard let code = codes[parts.last ?? ""] else { return (400, ["error": "no key \(name)"]) }
                let held: NSEvent.ModifierFlags = parts.contains("cmd") ? .command : parts.contains("opt") ? .option : parts.contains("shift") ? .shift : []
                let text: String = switch code {
                case 0: held.contains(.shift) ? "A" : "a"
                case 26: "7"
                case 36: "\r"
                case 48: "\t"
                case 49: " "
                case 51: "\u{7f}"
                case 53: "\u{1b}"
                default: ""
                }
                for kind in [NSEvent.EventType.keyDown, .keyUp] {
                    if let event = NSEvent.keyEvent(with: kind, location: .zero, modifierFlags: held, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: (GlobalPalette.shared.shown ?? window).windowNumber,
                                                    context: nil, characters: text, charactersIgnoringModifiers: text, isARepeat: false, keyCode: code) { NSApp.postEvent(event, atStart: false) }
                }
                try? await Task.sleep(for: .milliseconds(120))
            }
            for _ in 0..<60 where m.palette.isOpen {
                try? await Task.sleep(for: .milliseconds(50))
                if !m.palette.searching { break }
            }
            let palette = m.palette
            // What a key press would go to, and where its caret is.
            let responder = (GlobalPalette.shared.shown ?? window).firstResponder
            let field = (responder as? NSTextView).map { "\($0.string)|\($0.selectedRange().location),\($0.selectedRange().length)" }
            return (200, [
                "focus": "\(responder.map { String(describing: type(of: $0)) } ?? "none") \(field ?? "")",
                "open": palette.isOpen, "query": palette.query, "steps": palette.levels.map(\.title), "selected": palette.current?.title ?? "", "receipt": m.receipt?.message ?? "",
                "confirm": palette.confirm?.message ?? "", "floating": palette.floating, "done": palette.done, "key": GlobalPalette.shared.shown?.isKeyWindow ?? false,
                "plan": palette.plan.map { ["phase": "\($0.phase)", "steps": $0.steps.map(\.title), "note": $0.note] as [String: Any] } ?? NSNull(),
                "groups": palette.sections.map { section -> [String: Any] in
                    ["title": section.group.title, "rows": section.items.map { ["id": $0.id, "title": $0.title, "subtitle": $0.subtitle ?? "", "line": $0.line ?? ""] }]
                },
            ])
        case "click":
            // {x, y, right?, menu?}: a click in the window, or in the open menu or sheet, from its top left. This Mac's pointer stays put.
            // {label} instead of a point: the middle of the control VoiceOver calls that.
            guard let window = body["menu"] as? Bool == true ? openMenu : app.window.window, let content = window.contentView else { return (400, ["error": "no window"]) }
            var point = (body["x"] as? NSNumber).flatMap { x in (body["y"] as? NSNumber).map { NSPoint(x: x.doubleValue, y: $0.doubleValue) } }
            if let label = body["label"] as? String { point = middle(of: label, in: window) }
            guard let point else { return (404, ["error": "nothing there to click"]) }
            let x = point.x, y = point.y
            let right = body["right"] as? Bool == true
            for kind in right ? [NSEvent.EventType.rightMouseDown, .rightMouseUp] : [.leftMouseDown, .leftMouseUp] {
                if let event = NSEvent.mouseEvent(with: kind, location: NSPoint(x: x, y: content.bounds.height - y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                  windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1) { NSApp.postEvent(event, atStart: false) }
            }
            try? await Task.sleep(for: .milliseconds(150))
            return (200, state(app))
        case "snapshot":
            // The window drawn in-process to a PNG at {path}: screenshots without Screen Recording permission.
            // `menu` draws the open menu or sheet instead.
            guard let path = body["path"] as? String, let content = (body["panel"] as? Bool == true ? GlobalPalette.shared.shown : body["menu"] as? Bool == true ? openMenu : app.window.window)?.contentView else { return (400, ["error": "no path or window"]) }
            let view = content.superview ?? content
            view.layoutSubtreeIfNeeded()
            guard let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { return (500, ["error": "no bitmap"]) }
            view.cacheDisplay(in: view.bounds, to: rep)
            guard let png = rep.representation(using: .png, properties: [:]) else { return (500, ["error": "no png"]) }
            do { try png.write(to: URL(fileURLWithPath: path)) } catch { return (500, ["error": error.localizedDescription]) }
            return (200, ["ok": true, "width": rep.pixelsWide, "height": rep.pixelsHigh])
        case "eval":
            // The body of an async function in the page; its return value comes back as JSON.
            guard let js = body["js"] as? String else { return (400, ["error": "no js"]) }
            do {
                let value = try await app.web.web.callAsyncJavaScript(js, arguments: [:], in: nil, contentWorld: .page)
                return (200, ["value": value ?? NSNull()])
            } catch {
                return (500, ["error": String(describing: error)])
            }
        default:
            return (400, ["error": "unknown action"])
        }
    }
}
#endif
