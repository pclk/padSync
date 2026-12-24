import AVFoundation
import GRDB
import UIKit

/// How much a section prompt covers: the section, it and a neighbour, or what the screen shows
/// (`SectionSpan` in src/lib/section-span.ts, the "padsync.sectionSpan" device setting).
enum SectionSpan: String, CaseIterable, Sendable {
    case section, above, below, viewport

    var label: String {
        switch self {
        case .section: "Section"
        case .above: "+ Above"
        case .below: "+ Below"
        case .viewport: "Screen"
        }
    }
}

/// What the screen shows (`ScreenView` in src/lib/section-span.ts): each section's visible part
/// in section-local page units, with its whole height, and the visible width of the page.
struct ScreenView: Sendable {
    struct Slice: Sendable {
        var sectionId: String
        var y0: CGFloat
        var y1: CGFloat
        var h: CGFloat
    }

    var slices: [Slice]
    var x0: CGFloat
    var x1: CGFloat

    var json: JSONValue {
        .object([
            "slices": .array(slices.map {
                .object(["sectionId": .string($0.sectionId), "y0": .int(Int64($0.y0.rounded())), "y1": .int(Int64($0.y1.rounded())), "h": .int(Int64($0.h.rounded()))])
            }),
            "x0": .int(Int64(x0.rounded())), "x1": .int(Int64(x1.rounded())),
        ])
    }

    /// `spanSectionIds`: the sections a span covers around `focused`, in notebook order.
    static func ids(_ sections: [Entity], focused: String, span: SectionSpan, view: ScreenView?) -> [String] {
        if span == .viewport, let view {
            let on = Set(view.slices.map(\.sectionId))
            let ids = sections.map(\.id).filter(on.contains)
            if !ids.isEmpty { return ids }
        }
        guard let i = sections.firstIndex(where: { $0.id == focused }) else { return focused.isEmpty ? [] : [focused] }
        switch span {
        case .above: return sections[max(0, i - 1)...i].map(\.id)
        case .below: return sections[i..<min(sections.count, i + 2)].map(\.id)
        default: return [focused]
        }
    }
}

/// Sends a chat prompt from the notebook the way the web's composer does (`sendPrompt` in
/// Composer.tsx): the bundle for the prompt's context, built by `AskBundles` (context.ts ported), as
/// a new turn in the chat the Mac has open on this notebook, so the reply shows in the Mac's side
/// panel as it streams. With no chat open there, the notebook's latest chat, else a new one.
@MainActor
struct PromptSender {
    let notebookId: String
    let title: String
    /// The notebook's live sections, in order.
    let sections: [Entity]
    /// The section the screen is on.
    let currentSectionId: String?
    let database: AppDatabase
    /// A section's image at a scale: the mounted view's, or one made off screen.
    let render: (Entity, Int, CGFloat) async -> (png: Data, width: Int, height: Int)?
    /// The words in the ink the scope covers, read on the iPad (HandwritingReader.file), or nil.
    var handwriting: (ChatPrompt.Context) async -> JSONValue? = { _ in nil }
    /// How much a section prompt covers, and what the screen shows for `.viewport`.
    var span: SectionSpan = .section
    var view: ScreenView?
    /// The notebook's `reading`: in reading mode the bundle stops at the furthest place read, and a
    /// whole-book prompt renders only the pages with ink (src/lib/reading.ts).
    var reading: JSONValue?
    var client = ChatClient()

    struct Selection {
        var sectionId: String
        var png: Data
        var width: Int
        var height: Int
    }

    enum Failure: LocalizedError {
        case nothingSelected
        case bundle(String)
        case tooLong

        var errorDescription: String? {
            switch self {
            case .nothingSelected: "Nothing is selected. Lasso some ink first."
            case .bundle(let m): m
            case .tooLong: "The voice message is too long to send. Keep it under about four minutes."
            }
        }
    }

    /// `MAX_BUNDLE_BYTES` in src/lib/context.ts.
    static let maxBytes = 3_200_000

    /// Where a sent prompt's reply is: its thread and turn (nil when it waits in the outbox).
    struct Sent {
        var note: String
        var threadId: String?
        var turn: Int?
        /// The chat it went to, by name, for the note (L-044).
        var chat: String?
    }

    /// Builds and sends the turn; returns a short note of what was sent and where the reply is.
    func send(_ prompt: ChatPrompt, text: String? = nil, selection: Selection? = nil, audio: Data? = nil) async throws -> Sent {
        // Hint (FT-031): always the whole section (the lassoed one, else the one on screen), never
        // just what the screen shows; a lasso only adds a focus picture.
        let hint = prompt.id == "hint"
        let scope: ChatPrompt.Context = hint ? .section : prompt.context == .chat ? (selection != nil ? .selection : .section) : prompt.context
        if scope == .selection && selection == nil { throw Failure.nothingSelected }
        var (files, context) = try await (hint ? hintBundle(selection: selection) : bundle(scope: scope, selection: selection))
        if let study = await studyFile(context) { files.append(study) }
        if scope != .none, let note = await handwriting(scope) { files.append(note) }
        if let audio {
            let b64 = audio.base64EncodedString()
            let size = files.reduce(0) { $0 + (($1["text"]?.string ?? $1["base64"]?.string ?? "").utf8.count) }
            guard b64.utf8.count <= 1_500_000, size + b64.utf8.count <= Self.maxBytes else { throw Failure.tooLong }
            files.append(.object(["path": .string("voice-message.m4a"), "mime": .string("audio/mp4"), "base64": .string(b64)]))
        }
        // One key for this turn, on the first attempt too, so a retry from the outbox can't ask twice (FT-032).
        let clientRequestId = "ask-\(newId())"
        let question = (text ?? prompt.text).trimmingCharacters(in: .whitespacesAndNewlines)
        let sectionId = context["sectionIds"]?.array?.first?.string
        // Offline: kept as asked and sent when the connection comes back (AskOutbox).
        func queue(threadId: String?, options: [String: JSONValue]) async throws -> String {
            let model = await client.defaultModel()
            var made = model.options.mapValues(JSONValue.string)
            made["webSearch"] = .bool(true)
            made["allowCode"] = .bool(true)
            let body: JSONValue = .object([
                "question": .string(question), "files": .array(files), "uploads": .array([]), "context": context,
                "options": .object(options.isEmpty ? made.merging(["allowEdits": .bool(true)]) { a, _ in a } : options),
                "clientRequestId": .string(clientRequestId),
            ])
            try AskOutbox.enqueue(.init(clientRequestId: clientRequestId, notebookId: notebookId, sectionId: sectionId, threadId: threadId, body: body,
                                        newThread: .object(["title": .string(""), "agent": .string(model.agent), "options": .object(made)])), in: database)
            return "Offline: \(prompt.label) will be asked when you're back online"
        }
        let thread: JSONValue
        do {
            thread = try await targetThread()
        } catch where AskOutbox.isOffline(error) {
            return Sent(note: try await queue(threadId: nil, options: [:]))
        }
        var options: [String: JSONValue] = if case .object(let o)? = thread["options"] { o } else { [:] }
        // toolsOf: web search and code are on unless turned off; edits come with the bundle.
        options["webSearch"] = .bool(options["webSearch"]?.bool != false)
        options["allowCode"] = .bool(options["allowCode"]?.bool != false)
        options["allowEdits"] = .bool(true)
        let body: JSONValue = .object([
            "clientRequestId": .string(clientRequestId),
            "question": .string(question),
            "files": .array(files),
            "uploads": .array([]),
            "context": context,
            "options": .object(options),
            "trace": .object(["client.pressed": .int(Int64(Date.now.timeIntervalSince1970 * 1000)), "client.sent": .int(Int64(Date.now.timeIntervalSince1970 * 1000))]),
        ])
        guard let id = thread["id"]?.string else { throw ChatClient.Failure.server("No chat to send to.") }
        let made: JSONValue
        do {
            made = try await client.json("/api/chat/threads/\(id)/turns", method: "POST", body: body)
        } catch where AskOutbox.isOffline(error) {
            return Sent(note: try await queue(threadId: id, options: options), threadId: id)
        }
        // Tells a computer showing this notebook's chat to open this one (src/lib/chat-handoff.ts).
        let device = database.device
        _ = try? database.save([Entity(id: "chatping-\(device)", kind: .presence, notebookId: notebookId, parentId: "",
                                       data: .object(["device": .string(device), "deviceKind": .string("chat"), "chatThreadId": .string(id),
                                                      "at": .int(Int64(Date.now.timeIntervalSince1970 * 1000))]),
                                       hlc: "", deleted: false, dirty: true)])
        return Sent(note: audio != nil ? "Sent: \(prompt.label)" : "Asked: \(prompt.label)", threadId: id,
                    turn: made["turn"]?["turn"]?.jsNumber.map { Int($0) }, chat: thread["title"]?.string)
    }

    // MARK: Bundle

    /// The tallest part of a hint's render (MAX_RENDER_PART in src/lib/hints.ts), and the overlap.
    static let maxPart = 1800, partOverlap = 80

    /// A tall render in overlapping parts, top to bottom (renderParts in src/lib/hints.ts).
    static func parts(_ r: (png: Data, width: Int, height: Int)) -> [(png: Data, width: Int, height: Int)] {
        guard r.height > maxPart, let image = UIImage(data: r.png)?.cgImage else { return [r] }
        var out: [(png: Data, width: Int, height: Int)] = []
        var y = 0
        while true {
            let h = min(maxPart, r.height - y)
            guard let cut = image.cropping(to: CGRect(x: 0, y: y, width: r.width, height: h)), let png = UIImage(cgImage: cut).pngData() else { return [r] }
            out.append((png, r.width, h))
            if y + h >= r.height { return out }
            y += maxPart - partOverlap
        }
    }

    /// A hint's bundle: the one section whole, its render in parts when tall, plus `hint.md` and
    /// the lasso as `focus.png`, built by AskBundles (the web's context.ts and hints.ts, ported).
    private func hintBundle(selection: Selection?) async throws -> (files: [JSONValue], context: JSONValue) {
        let target = selection?.sectionId ?? currentSectionId ?? sections.first?.id ?? ""
        var inputs = try await gather()
        if let i = sections.firstIndex(where: { $0.id == target }) {
            if let r = await render(sections[i], i, 2) {
                let parts = Self.parts(r)
                if parts.count > 1 { inputs[i]["renderParts"] = .array(parts.map { raster($0) }) } else { inputs[i]["render"] = raster(r) }
            } else {
                inputs[i]["renderNote"] = .string("could not render")
            }
        }
        var input: [String: JSONValue] = ["title": .string(title), "sections": .array(inputs)]
        if let reading { input["reading"] = reading }
        let span: JSONValue = .object([
            "sectionIds": .array([.string(target)]), "view": .null, "hint": .bool(true),
            "focus": selection.map { raster(($0.png, $0.width, $0.height)) } ?? .null,
        ])
        let b = AskBundles.padsyncBundle(.object(input), scope: "section", sectionId: target, span: span, now: Int64(Date.now.timeIntervalSince1970 * 1000))
        if let error = b["error"]?.string { throw Failure.bundle(error) }
        let tokens = b["tokens"]?.int ?? 0
        let label = "Hint · \(sectionTitle(target)), whole section · ~\(tokens.formatted(.number.locale(Locale(identifier: "en_US")))) tokens"
        let context: JSONValue = .object([
            "scope": .string("section"), "sectionIds": b["sectionIds"] ?? .array([]), "label": .string(label),
            "bytes": .int(b["bytes"]?.int ?? 0), "tokens": .int(tokens),
        ])
        return (b["files"]?.array ?? [], context)
    }

    private func bundle(scope: ChatPrompt.Context, selection: Selection?) async throws -> (files: [JSONValue], context: JSONValue) {
        if scope == .none {
            return ([], .object(["scope": .string("none"), "sectionIds": .array([]), "label": .string("No context"), "bytes": .int(0), "tokens": .int(0)]))
        }
        let current = currentSectionId ?? sections.first?.id ?? ""
        var inputs = try await gather()
        let spanIds = ScreenView.ids(sections, focused: current, span: span, view: view)
        let shown = span == .viewport ? view.map { v in ScreenView(slices: v.slices.filter { spanIds.contains($0.sectionId) }, x0: v.x0, x1: v.x1) } : nil
        switch scope {
        case .section:
            for id in spanIds {
                guard let i = sections.firstIndex(where: { $0.id == id }) else { continue }
                // On the screen, only the part showing, at full detail.
                let slice = shown?.slices.first { $0.sectionId == id }
                guard let r = await render(sections[i], i, spanIds.count == 1 || slice != nil ? 2 : 1) else {
                    inputs[i]["renderNote"] = .string("could not render")
                    continue
                }
                inputs[i]["render"] = raster(slice.flatMap { Self.crop(r, y0: $0.y0, y1: $0.y1, x0: shown!.x0, x1: shown!.x1) } ?? r)
            }
        case .notebook:
            var used = 0
            let companion = reading?["companion"]?.bool == true
            let reached = max(Int(reading?["reached"]?.int ?? 0), sections.firstIndex { $0.id == current } ?? 0)
            for (i, s) in sections.enumerated() {
                // The rest is the book's own text, or past the spoiler line (not sent at all).
                if companion && (i > reached || inputs[i]["inked"]?.bool == false) { continue }
                if used >= Self.maxBytes {
                    inputs[i]["renderNote"] = .string("size limit")
                    continue
                }
                guard let r = await render(s, i, 1) else {
                    inputs[i]["renderNote"] = .string("could not render")
                    continue
                }
                inputs[i]["render"] = raster(r)
                used += r.png.count * 4 / 3
            }
        default:
            break
        }
        var input: [String: JSONValue] = ["title": .string(title), "sections": .array(inputs)]
        if let reading { input["reading"] = reading }
        if let selection {
            input["selection"] = .object(["sectionId": .string(selection.sectionId),
                                          "crop": raster((selection.png, selection.width, selection.height))])
        }
        let target = scope == .selection ? (selection?.sectionId ?? current) : current
        let extra: JSONValue? = scope == .section
            ? .object(["sectionIds": .array(spanIds.map(JSONValue.string)), "view": shown?.json ?? .null])
            : nil
        let b = AskBundles.padsyncBundle(.object(input), scope: scope.rawValue, sectionId: target, span: extra, now: Int64(Date.now.timeIntervalSince1970 * 1000))
        if let error = b["error"]?.string { throw Failure.bundle(error) }
        let ids = b["sectionIds"]?.array ?? []
        let tokens = b["tokens"]?.int ?? 0
        let tokenText = "~\(tokens.formatted(.number.locale(Locale(identifier: "en_US")))) tokens"
        let label: String = if scope == .section && ids.count == 1 {
            "\(sectionTitle(ids.first?.string ?? target)) · \(tokenText)"
        } else {
            "\(ids.count) section\(ids.count == 1 ? "" : "s") · \(tokenText)"
        }
        let context: JSONValue = .object([
            "scope": .string(scope.rawValue), "sectionIds": .array(ids), "label": .string(label),
            "bytes": .int(b["bytes"]?.int ?? 0), "tokens": .int(tokens),
        ])
        return (b["files"]?.array ?? [], context)
    }

    /// `study.md` for a prompt about one course concept's section, as the web's chat adds it
    /// (ContextPicker.tsx, src/lib/study-file.ts): the phase's way of talking, the student's standing
    /// (the course's study rows and card recall, for the Concept Context) and the concept's record,
    /// from this store. Nil for any other section.
    private func studyFile(_ context: JSONValue) async -> JSONValue? {
        guard let scope = context["scope"]?.string, scope == "section" || scope == "selection",
              let ids = context["sectionIds"]?.array, ids.count == 1, let sectionId = ids.first?.string,
              let section = sections.first(where: { $0.id == sectionId }),
              let concept = ConceptContext.conceptOf(section.data) else { return nil }
        let notebookId = notebookId
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        let rows = try? await database.writer.read { db -> (notebook: Entity, course: Entity, record: Entity?, studies: [JSONValue], recall: JSONValue)? in
            guard let notebook = try Entity.fetchOne(db, key: notebookId) else { return nil }
            // The course is the nearest folder up the tree with a `course` (courseOf in src/lib/study.ts).
            var folderId = notebook.data["folderId"]?.string
            var seen = Set<String>()
            while let id = folderId, !seen.contains(id) {
                seen.insert(id)
                guard let folder = try Entity.fetchOne(db, key: id), !folder.deleted, folder.kind == .folder else { return nil }
                if case .object? = folder.data["course"] {
                    let record = try Entity.fetchOne(db, key: String("study-\(folder.id)-\(concept)".prefix(100)))
                    let studies = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'study' AND deleted = 0 AND notebookId = ? ORDER BY id", arguments: [folder.id]).map(\.data)
                    return (notebook, folder, record?.deleted == false ? record : nil, studies, try Self.courseRecall(db, course: folder, now: now))
                }
                folderId = folder.data["folderId"]?.string
            }
            return nil
        }
        guard let rows = rows ?? nil else { return nil }
        let input: JSONValue = .object([
            "notebook": .object(["data": rows.notebook.data]),
            "section": .object(["data": section.data]),
            "course": .object(["data": rows.course.data]),
            "record": rows.record?.data ?? .null,
            "studies": .array(rows.studies),
            "recall": rows.recall,
        ])
        let file = AskBundles.padsyncStudy(input)
        guard file["path"]?.string == "study.md" else { return nil }
        return file
    }

    /// The course's card recall by concept now (Priority.cardMastery): its notebooks' cards, at any depth.
    nonisolated private static func courseRecall(_ db: Database, course: Entity, now: Int64) throws -> JSONValue {
        let concepts = course.data["course"]?["concepts"]?.array ?? []
        guard !concepts.isEmpty else { return .object([:]) }
        var parent: [String: String] = [:]
        for row in try Row.fetchAll(db, sql: "SELECT id, json_extract(data, '$.folderId') AS folderId FROM entity WHERE kind IN ('folder', 'notebook') AND deleted = 0") {
            if let f = row["folderId"] as String? { parent[row["id"]] = f }
        }
        func inCourse(_ id: String) -> Bool {
            var at: String? = id
            var seen = Set<String>()
            while let x = at, !seen.contains(x) {
                if x == course.id { return true }
                seen.insert(x)
                at = parent[x]
            }
            return false
        }
        let cards = try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'card' AND deleted = 0 ORDER BY id")
            .filter { inCourse($0.notebookId) }
            .map { ReviewCard(id: $0.id, notebookId: $0.notebookId, sectionId: $0.parentId, data: $0.data) }
        guard !cards.isEmpty else { return .object([:]) }
        let ids = Set(cards.map(\.id))
        var states: [String: CardSchedule] = [:]
        for e in try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'cardstate' AND deleted = 0") where ids.contains(e.parentId) {
            if let st = CardSchedule(json: e.data) { states[e.id] = st }
        }
        return Priority.recall(concepts: concepts, cards: cards, states: states, now: now)
    }

    /// A render cut down to a part of its section, in page units.
    private static func crop(_ r: (png: Data, width: Int, height: Int), y0: CGFloat, y1: CGFloat, x0: CGFloat, x1: CGFloat) -> (png: Data, width: Int, height: Int)? {
        guard let image = UIImage(data: r.png)?.cgImage else { return nil }
        let scale = CGFloat(image.width) / SectionView.pageWidth
        let rect = CGRect(x: x0 * scale, y: y0 * scale, width: (x1 - x0) * scale, height: (y1 - y0) * scale).integral
            .intersection(CGRect(x: 0, y: 0, width: image.width, height: image.height))
        guard !rect.isEmpty, let cut = image.cropping(to: rect), let png = UIImage(cgImage: cut).pngData() else { return nil }
        return (png, cut.width, cut.height)
    }

    private func raster(_ r: (png: Data, width: Int, height: Int)) -> JSONValue {
        .object(["base64": .string(r.png.base64EncodedString()), "width": .int(Int64(r.width)), "height": .int(Int64(r.height))])
    }

    /// The chat panel's title for a section: its title, or "Section N".
    private func sectionTitle(_ id: String) -> String {
        guard let i = sections.firstIndex(where: { $0.id == id }) else { return "Section" }
        let t = sections[i].data["title"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return t.isEmpty ? "Section \(i + 1)" : t
    }

    /// `gatherSections`: each section's data, typed notes top to bottom, and last activity.
    private func gather() async throws -> [JSONValue] {
        let ids = sections.map(\.id)
        // What's on a page, and on what its lines opened (a `fold` row's).
        let (children, folds) = try await database.writer.read { db in
            let folds = try Entity.filter(sql: "kind = 'fold'").filter(ids.contains(Column("parentId"))).fetchAll(db)
            return (try Entity.filter(sql: "kind IN ('stroke', 'textbox')").filter((ids + folds.map(\.id)).contains(Column("parentId"))).fetchAll(db), folds)
        }
        let page = Dictionary(folds.map { ($0.id, $0.parentId) }, uniquingKeysWith: { a, _ in a })
        let byParent = Dictionary(grouping: children) { page[$0.parentId] ?? $0.parentId }
        return sections.map { s in
            let kids = byParent[s.id] ?? []
            let latest = kids.map(\.hlc).max() ?? ""
            let notes = kids.filter { $0.kind == .textbox && !$0.deleted }
                .sorted { ($0.data["y"]?.double ?? 0) < ($1.data["y"]?.double ?? 0) }
                .map { JSONValue.string($0.data["text"]?.string ?? "") }
            let last = max(HLC.wall(s.hlc) ?? 0, HLC.wall(latest) ?? 0)
            let inked = kids.contains { $0.kind == .stroke && !$0.deleted }
            return .object(["id": .string(s.id), "data": s.data, "notes": .array(notes), "lastActivity": .int(last), "inked": .bool(inked)])
        }
    }

    // MARK: Which chat

    /// The chat the Mac has open on this notebook (its `chatfocus-` row, written by the web's chat
    /// panel), else the notebook's most recent chat, else a new one on the default model.
    private func targetThread() async throws -> JSONValue {
        let notebookId = notebookId
        let focus = try? await database.writer.read { db in
            try Entity.filter(sql: "kind = 'presence' AND notebookId = ? AND id LIKE 'chatfocus-%' AND deleted = 0", arguments: [notebookId]).fetchAll(db)
        }
        let recent = (focus ?? [])
            .filter { Date.now.timeIntervalSince1970 * 1000 - Double($0.data["at"]?.int ?? 0) < 12 * 3600 * 1000 }
            .max { ($0.data["at"]?.int ?? 0) < ($1.data["at"]?.int ?? 0) }
        let list = try await client.json("/api/chat/threads?notebookId=\(notebookId)&archived=0")["threads"]?.array ?? []
        if let id = recent?.data["chatThreadId"]?.string, !id.isEmpty {
            if let t = list.first(where: { $0["id"]?.string == id }) { return t }
            if let t = try? await client.json("/api/chat/threads/\(id)")["thread"] { return t }
        }
        if let latest = list.filter({ $0["notebookId"]?.string == notebookId }).max(by: { ($0["updatedAt"]?.string ?? "") < ($1["updatedAt"]?.string ?? "") }) {
            return latest
        }
        let model = await client.defaultModel()
        var options = model.options.mapValues(JSONValue.string)
        options["webSearch"] = .bool(true)
        options["allowCode"] = .bool(true)
        let made = try await client.json("/api/chat/threads", method: "POST", body: .object([
            "notebookId": .string(notebookId), "title": .string(""), "agent": .string(model.agent), "options": .object(options),
        ]))
        guard let t = made["thread"] else { throw ChatClient.Failure.server("Couldn't start a chat.") }
        return t
    }
}

/// Records a voice message for a voice prompt: AAC in an .m4a, small enough to ride in the turn.
@MainActor
final class VoiceRecorder: NSObject {
    private var recorder: AVAudioRecorder?
    private let url = FileManager.default.temporaryDirectory.appendingPathComponent("voice-message.m4a")
    var duration: TimeInterval { recorder?.currentTime ?? 0 }
    var isRecording: Bool { recorder != nil }
    /// The input level now, 0 (silence, -50 dB and below) to 1 (full scale), for a meter.
    var level: Float {
        guard let recorder else { return 0 }
        recorder.updateMeters()
        return max(0, min(1, (recorder.averagePower(forChannel: 0) + 50) / 50))
    }
    /// A call, Siri or another app took the microphone mid-recording: the recording is dropped
    /// (the microphone released), and this says so (FT-009).
    var onInterrupted: () -> Void = {}
    private var observer: NSObjectProtocol?

    override init() {
        super.init()
        observer = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
            let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            MainActor.assumeIsolated { self?.interrupted(raw.flatMap(AVAudioSession.InterruptionType.init(rawValue:))) }
        }
    }

    /// An interruption's start ends a recording in progress; its end changes nothing.
    func interrupted(_ type: AVAudioSession.InterruptionType?) {
        guard type == .began, recorder != nil else { return }
        cancel()
        onInterrupted()
    }

    func start() async throws {
        guard await AVAudioApplication.requestRecordPermission() else {
            throw ChatClient.Failure.server("padSync needs the microphone for voice messages. Turn it on in Settings → padSync.")
        }
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker])
        try session.setActive(true)
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatMPEG4AAC, AVSampleRateKey: 22_050, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32_000,
        ]
        let r = try AVAudioRecorder(url: url, settings: settings)
        r.isMeteringEnabled = true
        guard r.record() else { throw ChatClient.Failure.server("Couldn't start recording.") }
        recorder = r
    }

    /// Stops and returns the recording.
    func finish() -> Data? {
        recorder?.stop()
        recorder = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        defer { try? FileManager.default.removeItem(at: url) }
        return try? Data(contentsOf: url)
    }

    func cancel() {
        recorder?.stop()
        recorder?.deleteRecording()
        recorder = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// The bar shown while a voice prompt records (PromptRecorder.tsx): time, Cancel and Send.
@MainActor
final class RecorderBar: UIView {
    var onSend: () -> Void = {}
    var onCancel: () -> Void = {}
    private let label = UILabel()
    private var timer: Timer?
    private let started = Date.now

    init(title: String) {
        super.init(frame: CGRect(x: 0, y: 0, width: 360, height: 56))
        overrideUserInterfaceStyle = .light
        backgroundColor = .white
        layer.cornerRadius = 28
        layer.shadowColor = UIColor.black.cgColor
        layer.shadowOpacity = 0.2
        layer.shadowRadius = 14
        layer.shadowOffset = CGSize(width: 0, height: 4)
        let dot = UIView(frame: CGRect(x: 20, y: 22, width: 12, height: 12))
        dot.backgroundColor = .systemRed
        dot.layer.cornerRadius = 6
        addSubview(dot)
        UIView.animate(withDuration: 0.6, delay: 0, options: [.autoreverse, .repeat]) { dot.alpha = 0.3 }
        label.frame = CGRect(x: 42, y: 0, width: 150, height: 56)
        label.font = .monospacedDigitSystemFont(ofSize: 15, weight: .semibold)
        label.textColor = UIColor(hex: "#0f172a")
        addSubview(label)
        let cancel = UIButton(configuration: .plain())
        cancel.configuration?.title = "Cancel"
        cancel.frame = CGRect(x: 180, y: 8, width: 80, height: 40)
        cancel.addAction(UIAction { [weak self] _ in self?.onCancel() }, for: .primaryActionTriggered)
        addSubview(cancel)
        var send = UIButton.Configuration.filled()
        send.title = "Send"
        send.cornerStyle = .capsule
        let sendButton = UIButton(configuration: send)
        sendButton.frame = CGRect(x: 266, y: 8, width: 80, height: 40)
        sendButton.addAction(UIAction { [weak self] _ in self?.onSend() }, for: .primaryActionTriggered)
        addSubview(sendButton)
        label.text = "\(title) 0:00"
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                let s = Int(Date.now.timeIntervalSince(self.started))
                self.label.text = "\(title) \(s / 60):\(String(format: "%02d", s % 60))"
            }
        }
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func removeFromSuperview() {
        timer?.invalidate()
        super.removeFromSuperview()
    }
}
