#if DEBUG
import Foundation
import GRDB
import Network
import PencilKit
import SwiftUI
import UIKit
import UserNotifications

/// Debug builds only: a JSON control surface for the three-store harness
/// (scripts/two-device/native-harness.mjs, FT-001–FT-004). It starts only when the app is launched
/// with `-testControlPort <port>`, and listens on 127.0.0.1 alone (the simulator shares the Mac's
/// loopback). Every action goes through the app's own paths: the real store, sync engine, canvases,
/// lasso move and undo manager.
///
///   GET  /health
///   GET  /state?notebookId=…      rows (all kinds) for the notebook, or every row; meta and status
///   GET  /rendered?sectionId=…    what the section's PencilKit canvas holds now
///   POST /action {type, …}        see `act`
@MainActor
final class TestControlServer {
    private static var shared: TestControlServer?

    /// Starts the server when the launch arguments ask for it.
    static func startIfRequested(model: AppModel) {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-testControlPort"), i + 1 < args.count,
              let raw = UInt16(args[i + 1]), let port = NWEndpoint.Port(rawValue: raw) else { return }
        shared = TestControlServer(model: model, port: port)
    }

    private weak var model: AppModel?
    private var listener: NWListener?

    private init(model: AppModel, port: NWEndpoint.Port) {
        self.model = model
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

    // MARK: HTTP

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
        var query: [String: String]
        var body: [String: Any]
    }

    /// A complete request in `data`, or nil while more is to come.
    private static func parse(_ data: Data) -> Request? {
        guard let end = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        let head = String(decoding: data[..<end.lowerBound], as: UTF8.self)
        var lines = head.components(separatedBy: "\r\n")
        let start = lines.removeFirst().split(separator: " ")
        guard start.count >= 2 else { return Request(method: "BAD", path: "", query: [:], body: [:]) }
        var length = 0
        for line in lines {
            let parts = line.split(separator: ":", maxSplits: 1)
            if parts.count == 2, parts[0].lowercased() == "content-length" { length = Int(parts[1].trimmingCharacters(in: .whitespaces)) ?? 0 }
        }
        let bodyStart = end.upperBound
        guard data.count - bodyStart >= length else { return nil }
        let bodyData = data[bodyStart..<(bodyStart + length)]
        let body = (try? JSONSerialization.jsonObject(with: bodyData)) as? [String: Any] ?? [:]
        let target = URLComponents(string: String(start[1])) ?? URLComponents()
        var query: [String: String] = [:]
        for item in target.queryItems ?? [] { query[item.name] = item.value ?? "" }
        return Request(method: String(start[0]), path: target.path, query: query, body: body)
    }

    private func respond(_ conn: NWConnection, status: Int, body: Any) {
        let data = (try? JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])) ?? Data("{}".utf8)
        let head = "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Error")\r\nContent-Type: application/json\r\nContent-Length: \(data.count)\r\nConnection: close\r\n\r\n"
        conn.send(content: Data(head.utf8) + data, completion: .contentProcessed { _ in conn.cancel() })
    }

    private func handle(_ r: Request) async -> (Int, Any) {
        guard let model else { return (503, ["error": "no app model"]) }
        do {
            switch (r.method, r.path) {
            case ("GET", "/health"):
                // Not `active` while a system alert (a permission question) is over the app.
                return (200, ["ok": true, "active": UIApplication.shared.applicationState == .active,
                              "durable": model.isStorageDurable, "storageError": model.storageError.map { $0 as Any } ?? NSNull()])
            case ("GET", "/state"):
                return (200, try state(model, notebookId: r.query["notebookId"]))
            case ("GET", "/apple-state"):
                return (200, await appleState(model))
            case ("GET", "/rendered"):
                return (200, try rendered(sectionId: r.query["sectionId"] ?? ""))
            case ("POST", "/action"):
                return (200, try await act(model, r.body))
            default:
                return (404, ["error": "no route \(r.method) \(r.path)"])
            }
        } catch {
            return (500, ["error": String(describing: error)])
        }
    }

    // MARK: Reads

    private func state(_ model: AppModel, notebookId: String?) throws -> [String: Any] {
        let (rows, cursor, device) = try model.database.writer.read { db -> ([Entity], JSONValue?, String) in
            let rows = try notebookId.map { try Entity.filter(Column("notebookId") == $0).fetchAll(db) } ?? Entity.fetchAll(db)
            return (rows, try AppDatabase.meta(db, "cursor"), model.database.device)
        }
        let receipt = LegacyMigration.lastReceipt(model.database)
        return [
            "rows": rows.map(Self.json),
            "cursor": cursor.map(Self.any) ?? NSNull(),
            "device": device,
            "status": model.sync.status.rawValue,
            "lastSyncedAt": model.sync.lastSyncedAt.map { $0.timeIntervalSince1970 * 1000 } ?? NSNull(),
            "openNotebook": model.openNotebook?.id ?? NSNull(),
            "mounted": NotebookViewController.current.map { Array($0.views.keys) } ?? [],
            "durable": model.isStorageDurable,
            "migrationStatus": [
                "inProgress": LegacyMigration.debugInProgress,
                "completed": LegacyMigration.debugRunCompleted,
                "readerInvoked": LegacyMigration.debugReaderInvoked,
                "receipt": receipt.map(Self.any) ?? NSNull(),
            ] as [String: Any],
        ]
    }

    private func rendered(sectionId: String) throws -> [String: Any] {
        guard let vc = NotebookViewController.current else { throw Failure("no notebook open") }
        guard let v = vc.views[sectionId] else { return ["mounted": false, "strokes": []] }
        let drawing = v.canvas.drawing
        let ids = v.strokeIds(drawing)
        let strokes: [[String: Any]] = zip(ids, drawing.strokes).map { id, stroke in
            let b = stroke.renderBounds
            return [
                "id": id ?? NSNull(),
                "color": stroke.ink.color.hex.lowercased(),
                "inkType": stroke.ink.inkType.rawValue,
                "bounds": [b.minX, b.minY, b.maxX, b.maxY].map { ($0 * 100).rounded() / 100 },
                "points": stroke.path.count,
            ]
        }
        // Handwriting layers drawn under the canvas (FT-037): shown or not, and how faint.
        let under: [String: Any] = [
            "visible": !v.visibleInk.isHidden,
            "faint": !v.faintInk.isHidden,
            "faintAlpha": Double(v.faintInk.alpha),
            "activeLayerId": vc.context.layers.activeLayerId,
        ]
        return ["mounted": true, "strokes": strokes, "layers": under]
    }

    /// FT-008: the share inbox, the widget's recent notebooks, where the app is, and its reminders.
    private func appleState(_ model: AppModel) async -> [String: Any] {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        let pending = await center.pendingNotificationRequests()
        let auth: String = switch settings.authorizationStatus {
        case .authorized: "authorized"
        case .denied: "denied"
        case .notDetermined: "notDetermined"
        case .provisional: "provisional"
        case .ephemeral: "ephemeral"
        @unknown default: "unknown"
        }
        let notebooks = (try? await model.database.writer.read { try Entity.filter(Column("kind") == "notebook" && Column("deleted") == false).fetchAll($0) }) ?? []
        return [
            "inboxFiles": Inbox.entries().map { ["id": $0.id, "name": $0.name, "size": $0.size] },
            "recentNotebooks": RecentNotebook.load().map { ["id": $0.id, "title": $0.title] },
            "activeRoute": model.openNotebook.map { "notebook:\($0.id)" } ?? "shell",
            "notificationAuthStatus": auth,
            "pendingReminders": pending.map(\.identifier).filter { $0.hasPrefix("padsync.cards.") }.sorted(),
            "badgeCount": UIApplication.shared.applicationIconBadgeNumber,
            "notebooks": notebooks.map { ["id": $0.id, "title": $0.data["title"]?.string ?? ""] },
        ]
    }

    // MARK: Actions

    private func act(_ model: AppModel, _ body: [String: Any]) async throws -> [String: Any] {
        let type = body["type"] as? String ?? ""
        switch type {
        case "openNotebook":
            guard let id = body["id"] as? String else { throw Failure("id") }
            var instant = Transaction()
            instant.disablesAnimations = true
            withTransaction(instant) { model.openNotebook = NotebookRoute(id: id) }
            let vc = try await waitFor("the editor for \(id)") { NotebookViewController.current?.context.notebookId == id && !(NotebookViewController.current?.views.isEmpty ?? true) ? NotebookViewController.current : nil }
            return ["mounted": Array(vc.views.keys)]
        case "createNotebook":
            // As a notebook made in the iPad's library lands in the store (StoreBridge): a notebook
            // row and its first section, saved dirty for sync.
            let id = body["id"] as? String ?? newId()
            let now = Int64(Date.now.timeIntervalSince1970 * 1000)
            let notebook = Entity(id: id, kind: .notebook, notebookId: id, parentId: "",
                                  data: .object(["title": .string(body["title"] as? String ?? "Harness"), "createdAt": .int(now)]),
                                  hlc: "", deleted: false, dirty: true)
            var sections: [Entity] = []
            for _ in 0..<max(1, body["sections"] as? Int ?? 1) {
                sections.append(Sections.newSection(notebookId: id, after: sections.last, sorted: sections))
            }
            // Printed content on the first section (`blocks`, `title`), as an import would give it.
            if let blocks = body["blocks"] as? [Any], case .object(var d) = sections[0].data {
                d["blocks"] = JSONValue(any: blocks)
                if let t = body["sectionTitle"] as? String { d["title"] = .string(t) }
                sections[0].data = .object(d)
            }
            let saved = try model.database.save([notebook] + sections)
            model.sync.requestEditSync(reason: "harness notebook")
            let ids = saved.dropFirst().map(\.id)
            return ["id": id, "sectionId": ids[0], "sectionIds": ids]
        case "openWeb":
            // The web screens left the app (plan 12.2): the path goes through the one route instead.
            model.route(body["path"] as? String ?? "/")
            return [:]
        case "openURL":
            // As a tap on the widget or a notification link would (padsync://notebook/<id>).
            guard let raw = body["url"] as? String, let url = URL(string: raw) else { throw Failure("url") }
            await UIApplication.shared.open(url)
            return [:]
        case "seedInbox":
            // As the Share extension leaves files: each { name, base64 } into the app group's inbox.
            guard let files = body["files"] as? [[String: String]], let inbox = AppGroup.inbox else { throw Failure("files / no app group") }
            var names: [String] = []
            for f in files {
                guard let data = Data(base64Encoded: f["base64"] ?? "") else { throw Failure("base64") }
                let name = InboxNames.make(suggestedName: f["name"], fallback: "Shared.pdf", timestampMs: Int64(Date.now.timeIntervalSince1970 * 1000))
                try data.write(to: inbox.appendingPathComponent(name))
                names.append(name)
            }
            return ["names": names]
        case "checkInbox":
            return ["waiting": model.checkInbox()]
        case "scheduleReminders":
            await CardReminders.schedule(database: model.database)
            return [:]
        case "printed":
            // What a section's printed content is drawn from: its canonical artifact or this device's layout.
            guard let sectionId = body["sectionId"] as? String, let v = NotebookViewController.current?.views[sectionId] else { return ["mounted": false] }
            return ["mounted": true, "revision": PrintedContent.revision(v.section, index: v.index),
                    "artifact": v.canonicalArtifact.map { ["revision": $0.revision, "producer": $0.geometry.producer, "contentHeight": $0.geometry.contentHeight,
                                                  "actions": $0.geometry.actions.count, "text": $0.geometry.text.count] as [String: Any] } ?? NSNull(),
                    "ownLayout": v.drawsOwnLayout, "skeleton": v.showsSkeleton, "pending": LayoutArtifacts.pendingRevisions(),
                    "spacing": v.dividers.map { ["y": $0.y, "space": $0.space] },
                    // Its drop-downs as they show, and the ones with writing folded away behind them.
                    "lines": v.lines.map { ["n": $0.n, "title": $0.title, "open": $0.open, "x": $0.x, "y": $0.y, "w": $0.w, "h": $0.h, "top": $0.top, "height": $0.height,
                                            "hides": v.hiding.contains($0.n)] as [String: Any] },
                    "height": v.height, "ink": v.canvas.drawing.strokes.map { [$0.renderBounds.midX, $0.renderBounds.midY] },
                    "sheetLinks": v.sheetLinkFrames.map { [$0.minX, $0.minY, $0.width, $0.height] },
                    "problems": v.artifact?.geometry.actions.filter { $0.kind == "problem" }.map { [$0.x, $0.y, $0.w, $0.h] } ?? []]
        case "tapPage":
            // A finger tap at a point of the page (section units), as actionTap would handle it.
            guard let sectionId = body["sectionId"] as? String, let v = NotebookViewController.current?.views[sectionId],
                  let x = (body["x"] as? NSNumber)?.doubleValue, let y = (body["y"] as? NSNumber)?.doubleValue else { throw Failure("sectionId, x, y") }
            guard let action = v.action(at: CGPoint(x: x, y: y)) else { return ["action": NSNull()] }
            let done = v.perform(action)
            if action.kind == "link" {
                try? await Task.sleep(for: .milliseconds(100))
            } else if action.kind == "fold" {
                if let reply = v.line(of: action), reply.previewsReply {
                    let deadline = Date.now.addingTimeInterval(8)
                    while let card = NotebookViewController.current?.previewing, !card.ready, Date.now < deadline {
                        try? await Task.sleep(for: .milliseconds(30))
                    }
                    let card = NotebookViewController.current?.previewing
                    return ["action": action.kind, "performed": done, "title": reply.title, "open": false,
                            "preview": card?.section == sectionId && card?.n == reply.n, "ready": card?.ready == true]
                }
                // Opened once it's drawn.
                let title = action.data["text"]?.string, was = v.line(of: action)?.open
                let deadline = Date.now.addingTimeInterval(8)
                var line: PageOpening.Line? { v.lines.first { $0.title == title && $0.open != was } }
                while line == nil, Date.now < deadline { try? await Task.sleep(for: .milliseconds(30)) }
                return ["action": action.kind, "performed": done, "title": title ?? "", "open": line?.open ?? was ?? false, "top": line?.top ?? 0, "height": line?.height ?? 0]
            } else {
                let deadline = Date.now.addingTimeInterval(0.6)
                while v.lastPresentedAction == nil, Date.now < deadline {
                    try? await Task.sleep(for: .milliseconds(15))
                }
            }
            return ["action": action.kind, "performed": done, "shown": v.lastPresentedAction ?? NSNull()]
        case "dismissPresented":
            // Only the topmost card: dismissing from the root would take the notebook with it.
            var top = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow?.rootViewController }.first
            while let next = top?.presentedViewController { top = next }
            if top?.presentingViewController != nil, top is UIHostingController<PageActionCard> { top?.dismiss(animated: false) }
            return [:]
        case "closeNotebook":
            model.openNotebook = nil
            return [:]
        case "mounted":
            return ["mounted": NotebookViewController.current.map { Array($0.views.keys) } ?? []]
        case "scrollToSection":
            guard let id = body["sectionId"] as? String, let vc = NotebookViewController.current else { throw Failure("sectionId / no notebook open") }
            // `offset`: how far down the page, in section units.
            if let offset = (body["offset"] as? NSNumber)?.doubleValue { vc.jump(toSection: id, offset: offset) } else { vc.jump(toSection: id) }
            let unmountId = body["unmountSectionId"] as? String
            let deadline = Date.now.addingTimeInterval(0.3)
            while (vc.views[id] == nil || (unmountId != nil && vc.views[unmountId!] != nil)), Date.now < deadline {
                try await Task.sleep(for: .milliseconds(15))
            }
            return ["mounted": Array(vc.views.keys)]
        case "drawStroke":
            return try await drawStroke(body)
        case "drawStrokes":
            return try await drawStrokes(body)
        case "resetStore":
            let session: String? = body.keys.contains("session") ? (body["session"] as? String) : Server.testSession
            let reset = try await model.testResetStore(session: session, base: body["base"] as? String)
            return ["reset": reset, "needsRelaunch": !reset, "device": model.database.device]
        case "openPages":
            // Pages of one section's ink mounted afresh, `together` at a time as when a notebook opens, with
            // blank ones between (`blankSectionId`), and how many show a tile without its ink once settled
            // (InkTiles). `inkMs`: how long each took to have its ink on the page. `zoomAfter`: ms until the
            // pages are zoomed in, whether or not PencilKit has finished. The notebook stays as it was.
            guard let vc = NotebookViewController.current, let sid = body["sectionId"] as? String, let section = vc.views[sid]?.section else { throw Failure("sectionId / not mounted") }
            let blankSection = (body["blankSectionId"] as? String).flatMap { vc.views[$0]?.section }
            var opened = 0, blank = 0, mended = 0
            var inkMs: [Int] = []
            for _ in 0..<(body["rounds"] as? Int ?? 5) {
                let host = UIView(frame: CGRect(x: 0, y: 0, width: SectionView.pageWidth, height: 1810))
                host.transform = CGAffineTransform(scaleX: 0.75, y: 0.75)
                host.frame.origin = .zero
                vc.view.addSubview(host)
                var pages: [SectionView] = [], blanks: [SectionView] = []
                let start = CACurrentMediaTime()
                for _ in 0..<(body["together"] as? Int ?? 6) {
                    pages.append(SectionView(section: section, index: 0, context: vc.context))
                    if let blankSection { blanks.append(SectionView(section: blankSection, index: 1, context: vc.context)) }
                }
                for v in zip(pages, blanks).flatMap({ [$0, $1] }) + (blanks.isEmpty ? pages : []) {
                    host.addSubview(v)
                    v.showCanvas(top: 0, bottom: 1810, pixelsPerUnit: 1.5)
                }
                var waiting = pages
                var zoom = (body["zoomAfter"] as? NSNumber)?.doubleValue
                let settleSec = (body["settle"] as? Double ?? 1500) / 1000
                let earlyGrace: Double = zoom != nil ? 0.2 : 0.15
                var allReadyAt: Double?
                while CACurrentMediaTime() - start < settleSec {
                    let now = CACurrentMediaTime()
                    waiting.removeAll { v in
                        guard v.canvas.superview != nil, InkTiles.layers(in: v.canvas).contains(where: { $0.contents != nil }) else { return false }
                        inkMs.append(Int((now - start) * 1000))
                        return true
                    }
                    if let at = zoom, (now - start) * 1000 > at {
                        zoom = nil
                        allReadyAt = nil
                        for v in pages { v.showCanvas(top: 0, bottom: 905, pixelsPerUnit: 3) }
                    }
                    // Exit early once zoom (if any) ran, every page rendered non-nil tiles with no
                    // lost tiles, and a short post-render/post-zoom grace window elapsed.
                    if waiting.isEmpty && zoom == nil {
                        let allClean = pages.allSatisfy { v in
                            let layers = InkTiles.layers(in: v.canvas)
                            return !layers.isEmpty && InkTiles.lost(InkTiles.empty(in: v.canvas), drawing: v.canvas.drawing).isEmpty
                        }
                        if allClean {
                            if let readyAt = allReadyAt {
                                if now - readyAt >= earlyGrace { break }
                            } else {
                                allReadyAt = now
                            }
                        } else {
                            allReadyAt = nil
                        }
                    }
                    try await Task.sleep(for: .milliseconds(5))
                }
                for v in pages {
                    opened += 1
                    if v.canvas.drawing.strokes.isEmpty { throw Failure("a page opened without its ink") }
                    if InkTiles.layers(in: v.canvas).isEmpty { throw Failure("PencilKit no longer draws in \(InkTiles.side) pt tiles: this check sees nothing") }
                    if !InkTiles.lost(InkTiles.empty(in: v.canvas), drawing: v.canvas.drawing).isEmpty { blank += 1 }
                    mended += v.mended
                }
                for v in pages + blanks { v.teardown() }
                host.removeFromSuperview()
            }
            return ["opened": opened, "blank": blank, "mended": mended, "inkMs": inkMs.sorted()]
        case "eraseStroke":
            // As the eraser does: the stroke leaves the canvas and the section saves the erase.
            guard let vc = NotebookViewController.current, let sid = body["sectionId"] as? String, let id = body["id"] as? String else { throw Failure("sectionId / id") }
            guard let v = vc.views[sid] else { throw Failure("section \(sid) isn't mounted") }
            let drawing = v.canvas.drawing
            let keep = zip(v.strokeIds(drawing), drawing.strokes).filter { $0.0 != id }.map(\.1)
            guard keep.count < drawing.strokes.count else { throw Failure("stroke \(id) isn't on section \(sid)") }
            v.canvas.drawing = PKDrawing(strokes: keep)
            return ["saved": v.saveInk(), "unsaved": v.unsavedInk]
        case "eraserPass":
            // The eraser along `points` over a mounted section, as the Pencil drives it: the strokes it
            // crosses are saved erased at once; at the lift the canvas decides. `canvasKeeps`: PencilKit
            // erased nothing (a near miss, or a cancelled touch), so they must come back (PS-052).
            guard let vc = NotebookViewController.current, let sid = body["sectionId"] as? String, let v = vc.views[sid],
                  let raw = body["points"] as? [[Double]] else { throw Failure("sectionId / points / not mounted") }
            let was = vc.context.tool.kind
            vc.context.tool.kind = .eraser
            v.canvasViewDidBeginUsingTool(v.canvas)
            v.eraserMoved(raw.map { CGPoint(x: $0[0], y: $0[1]) })
            let provisional = (try await model.database.writer.read { try Entity.filter(Column("parentId") == sid && Column("deleted") == true).fetchAll($0) }).map(\.id)
            if body["canvasKeeps"] as? Bool == false {
                v.canvas.drawing = PKDrawing(strokes: [])
                v.canvasViewDrawingDidChange(v.canvas)
            }
            v.eraserMoved(nil)
            v.canvasViewDidEndUsingTool(v.canvas)
            try await Task.sleep(for: .milliseconds(400))
            vc.context.tool.kind = was
            return ["provisionallyErased": provisional]
        case "lassoMove":
            return try lassoMove(body)
        case "addLayer":
            // FT-037: as the page menu's New attempt / Corrections.
            guard let vc = NotebookViewController.current else { throw Failure("no notebook open") }
            vc.addLayer(kind: body["kind"] as? String ?? "attempt")
            let nb = try await model.database.writer.read { try Entity.fetchOne($0, key: vc.context.notebookId) }
            return ["activeLayerId": vc.context.layers.activeLayerId, "layers": nb?.data["layers"]?.any ?? []]
        case "setLayerView":
            guard let vc = NotebookViewController.current else { throw Failure("no notebook open") }
            vc.setLayerView(InkLayers.View(activeLayerId: body["activeLayerId"] as? String ?? InkLayers.defaultLayer,
                                           hiddenLayerIds: body["hiddenLayerIds"] as? [String] ?? [],
                                           overlayLayerIds: body["overlayLayerIds"] as? [String] ?? [],
                                           overlayOpacity: body["overlayOpacity"] as? Double ?? InkLayers.defaultOpacity))
            try await Task.sleep(for: .milliseconds(300))
            return ["activeLayerId": vc.context.layers.activeLayerId]
        case "restoreFromHistory":
            // FT-014: as Page history's Restore selected: `id` brought back as it was just before it was
            // last deleted or changed, from this iPad's history and the room's.
            guard let vc = NotebookViewController.current, let sid = body["sectionId"] as? String, let id = body["id"] as? String else { throw Failure("sectionId / id") }
            let local = try model.database.localHistory(notebookId: vc.context.notebookId, sectionId: sid)
            let remote = await RemoteHistory.fetch(notebookId: vc.context.notebookId, sectionId: sid, transport: HTTPTransport()) ?? []
            let history = PageHistory(sectionId: sid, versions: local + remote)
            let mine = history.versions.filter { $0.id == id }
            guard let last = mine.last, let then = mine.dropLast().last(where: { !$0.deleted }) else { throw Failure("no earlier version of \(id)") }
            let at = then.wall < last.wall ? then.wall : last.wall - 1
            guard let item = history.restorable(at: at).first(where: { $0.id == id }) else { throw Failure("\(id) is the same now as then") }
            let n = vc.restoreHistory([item.version])
            return ["restored": n, "remoteVersions": remote.count]
        case "undo":
            guard let vc = NotebookViewController.current else { throw Failure("no notebook open") }
            let could = vc.view.window?.undoManager?.canUndo ?? false
            vc.undoTap()
            return ["undid": could]
        case "syncNow":
            let ok = try await model.sync.syncOnce()
            return ["more": ok, "status": model.sync.status.rawValue]
        case "background":
            model.scenePhaseChanged(.background)
            return [:]
        case "foreground":
            model.scenePhaseChanged(.active)
            return [:]
        case "setSession":
            // nil signs out; a value signs in, through the same change the web view's cookie makes.
            model.testSetSession(body["session"] as? String)
            return [:]
        case "setSectionSpan":
            guard let raw = body["value"] as? String, let span = SectionSpan(rawValue: raw) else { throw Failure("value") }
            DeviceSettingsStore.shared.setSectionSpan(span)
            return ["pending": Array(DeviceSettingsStore.shared.pending.keys)]
        case "settings":
            let s = DeviceSettingsStore.shared
            return ["sectionSpan": s.settings.sectionSpan.rawValue, "pending": Array(s.pending.keys)]
        case "flushSettings":
            await DeviceSettingsStore.shared.flush()
            return ["pending": Array(DeviceSettingsStore.shared.pending.keys)]
        case "fault":
            TestFaults.failSaves = body["failSaves"] as? Int ?? 0
            return ["failSaves": TestFaults.failSaves]
        case "retryUnsaved":
            guard let vc = NotebookViewController.current else { throw Failure("no notebook open") }
            var retried = 0
            for v in vc.views.values where v.unsavedInk { v.retryUnsaved(); retried += 1 }
            return ["retried": retried, "unsaved": vc.views.values.filter(\.unsavedInk).map(\.section.id)]
        case "unsaved":
            guard let vc = NotebookViewController.current else { throw Failure("no notebook open") }
            return ["unsaved": vc.views.values.filter(\.unsavedInk).map(\.section.id)]
        default:
            throw Failure("unknown action \(type)")
        }
    }

    /// A pen stroke through `points` (section units) on a mounted section, saved by the section
    /// as a drawn one is (canvasViewDrawingDidChange → saveInk). Returns its id.
    private func drawStroke(_ body: [String: Any]) async throws -> [String: Any] {
        guard let vc = NotebookViewController.current, let sid = body["sectionId"] as? String else { throw Failure("no notebook open / sectionId") }
        guard let v = vc.views[sid] else { throw Failure("section \(sid) isn't mounted") }
        guard let raw = body["points"] as? [[Double]], raw.count >= 2 else { throw Failure("points") }
        let width = body["width"] as? Double ?? 3
        let color = UIColor(hex: body["color"] as? String ?? "#111827") ?? .black
        let points = raw.enumerated().map { i, p in
            PKStrokePoint(location: CGPoint(x: p[0], y: p[1]), timeOffset: Double(i) * 0.008, size: CGSize(width: width, height: width),
                          opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
        }
        let stroke = PKStroke(ink: PKInk(.pen, color: color), path: PKStrokePath(controlPoints: points, creationDate: .now))
        let before = Set(v.strokeIds(v.canvas.drawing).compactMap { $0 })
        let pencil = body["pencil"] as? Bool == true
        if pencil { v.canvasViewDidBeginUsingTool(v.canvas) }
        v.canvas.drawing = PKDrawing(strokes: v.canvas.drawing.strokes + [stroke])
        if pencil {
            v.canvasViewDrawingDidChange(v.canvas)
            v.canvasViewDidEndUsingTool(v.canvas)
            v.finishWriting()
        }
        // The canvas's change already went through canvasViewDrawingDidChange → saveInk, as a
        // drawn stroke's does; save again only if that didn't run (it would retry a failure).
        var id = v.strokeIds(v.canvas.drawing).compactMap { $0 }.first { !before.contains($0) }
        if id == nil, !v.unsavedInk {
            _ = v.saveInk()
            id = v.strokeIds(v.canvas.drawing).compactMap { $0 }.first { !before.contains($0) }
        }
        return ["id": id ?? NSNull(), "saved": id != nil && !v.unsavedInk, "unsaved": v.unsavedInk]
    }

    /// Appends a batch of pen strokes on a mounted section through the same canvas/drawing + saveInk
    /// path in a single HTTP call.
    private func drawStrokes(_ body: [String: Any]) async throws -> [String: Any] {
        guard let vc = NotebookViewController.current, let sid = body["sectionId"] as? String else { throw Failure("no notebook open / sectionId") }
        guard let v = vc.views[sid] else { throw Failure("section \(sid) isn't mounted") }
        guard let specs = body["strokes"] as? [[String: Any]], !specs.isEmpty else { throw Failure("strokes") }
        var added: [PKStroke] = []
        added.reserveCapacity(specs.count)
        for spec in specs {
            guard let raw = spec["points"] as? [[Double]], raw.count >= 2 else { throw Failure("points") }
            let width = spec["width"] as? Double ?? 3
            let color = UIColor(hex: spec["color"] as? String ?? "#111827") ?? .black
            let points = raw.enumerated().map { i, p in
                PKStrokePoint(location: CGPoint(x: p[0], y: p[1]), timeOffset: Double(i) * 0.008, size: CGSize(width: width, height: width),
                              opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2)
            }
            added.append(PKStroke(ink: PKInk(.pen, color: color), path: PKStrokePath(controlPoints: points, creationDate: .now)))
        }
        let before = Set(v.strokeIds(v.canvas.drawing).compactMap { $0 })
        v.canvas.drawing = PKDrawing(strokes: v.canvas.drawing.strokes + added)
        var newIds = v.strokeIds(v.canvas.drawing).compactMap { $0 }.filter { !before.contains($0) }
        if newIds.count < added.count, !v.unsavedInk {
            _ = v.saveInk()
            newIds = v.strokeIds(v.canvas.drawing).compactMap { $0 }.filter { !before.contains($0) }
        }
        return ["ids": newIds, "saved": newIds.count == added.count && !v.unsavedInk, "unsaved": v.unsavedInk]
    }

    /// The lasso's move: strokes `ids` (in one mounted section) shifted by dx, dy into
    /// `toSectionId` (mounted too), as one undo step — NotebookViewController.moveStrokes.
    private func lassoMove(_ body: [String: Any]) throws -> [String: Any] {
        guard let vc = NotebookViewController.current else { throw Failure("no notebook open") }
        guard let ids = body["strokeIds"] as? [String], let from = body["sectionId"] as? String else { throw Failure("strokeIds / sectionId") }
        let to = body["toSectionId"] as? String ?? from
        guard let v = vc.views[from], let target = vc.views[to] else { throw Failure("both sections must be mounted") }
        let start = v.canvas.drawing
        let keys = Set(zip(v.strokeIds(start), start.strokes).compactMap { id, s in id.map { ids.contains($0) } == true ? StrokeCodec.key(s) : nil })
        guard !keys.isEmpty else { throw Failure("none of \(ids) on section \(from)") }
        let shift = CGAffineTransform(translationX: body["dx"] as? Double ?? 0, y: body["dy"] as? Double ?? 0)
        vc.moveStrokes(keys, from: v, start: start, to: target, shift: shift)
        return ["moved": keys.count]
    }

    private func waitFor<T>(_ what: String, seconds: Double = 10, _ check: () -> T?) async throws -> T {
        let deadline = Date.now.addingTimeInterval(seconds)
        while Date.now < deadline {
            if let v = check() { return v }
            try await Task.sleep(for: .milliseconds(100))
        }
        throw Failure("timed out waiting for \(what)")
    }

    private struct Failure: Error, CustomStringConvertible {
        let description: String
        init(_ d: String) { description = d }
    }

    private static func json(_ e: Entity) -> [String: Any] {
        [
            "id": e.id, "kind": e.kind.rawValue, "notebookId": e.notebookId, "parentId": e.parentId,
            "data": any(e.data), "hlc": e.hlc, "deleted": e.deleted, "dirty": e.dirty,
        ]
    }

    private static func any(_ v: JSONValue) -> Any {
        (try? JSONSerialization.jsonObject(with: v.serialized(), options: [.fragmentsAllowed])) ?? NSNull()
    }
}

/// The store's injected failures (PadData StoreFaults), under the name the harness code uses.
typealias TestFaults = StoreFaults
#endif
