import AppKit
import AVFoundation
import GRDB
import PadData
import PadModel
import PDFKit
import XCTest
@testable import padSync

@MainActor
final class FullNativeTests: XCTestCase {
    private struct StubSyncTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            (Data("{}".utf8), 200)
        }
    }

    // MARK: - Tier 1: Viewport Windowing, Live-Ink Isolation & Image/Stroke Caching

    func testPageOutlinesKeepTheirAreasAndWriteNothingOnThePage() throws {
        let page = SectionCanvasView(frame: CGRect(x: 0, y: 0, width: 1376, height: 516))
        let crop = CGRect(x: 0, y: 0, width: 1292, height: 516)
        for zoom: CGFloat in [0.25, 0.46, 1, 2] {
            page.updateMarkers(ipad: crop, context: page.bounds, visible: page.bounds, zoom: zoom)
            let marks = page.subviews.compactMap { $0 as? PageMarker }
            let ipad = try XCTUnwrap(marks.first { $0.frame == crop })
            XCTAssertTrue(marks.contains { $0.frame == page.bounds })
            XCTAssertTrue(page.subviews.last === ipad, "shared edges stay the iPad's colour")
            for mark in marks {
                XCTAssertTrue(mark.subviews.isEmpty)
                XCTAssertEqual((mark.layer?.borderWidth ?? 0) * zoom, 1, accuracy: 0.01)
            }

            let sliver = CGRect(x: 75, y: 510, width: 725, height: 6)
            page.updateMarkers(ipad: sliver, context: page.bounds, visible: page.bounds, zoom: zoom)
            XCTAssertEqual(ipad.frame, sliver)
            page.updateMarkers(ipad: nil, context: nil, visible: page.bounds, zoom: zoom)
            XCTAssertTrue(marks.allSatisfy(\.isHidden))
        }
    }

    func testCanvasViewportWindowingAndLiveInkIsolation() {
        let stroke = QuartzRenderer.StrokeSpec(
            tool: "pen", color: "#111827", size: 3.2,
            pts: [40, 60, 0.5, 0, 0, 0, 220, 140, 0.7, 0, 0, 12],
            stride: 6
        )
        let compiled = [stroke].compactMap(QuartzRenderer.compileStroke)
        let sections: [MacNotebookModel.SectionBundle] = (0..<40).map { i in
            let entity = Entity(id: "sec-\(i)", kind: .section, notebookId: "nb-1", parentId: "", data: .object([:]), hlc: "h-\(i)", deleted: false, dirty: false)
            return MacNotebookModel.SectionBundle(
                id: "sec-\(i)",
                index: i,
                entity: entity,
                title: "Page \(i + 1)",
                template: "dots",
                width: 1376,
                height: 1100,
                pdfRef: nil,
                strokes: [stroke],
                compiledStrokes: compiled,
                texts: [],
                images: [],
                hasPrintedContent: false,
                layoutRevision: nil,
                settledKey: "settled-\(i)"
            )
        }

        let column = NotebookColumnView(frame: NSRect(x: 0, y: 0, width: 1440, height: 1200))
        let topViewport = NSRect(x: 0, y: 0, width: 1440, height: 900)
        column.update(sections: sections, pdfDocuments: [:], artifactDocuments: [:], liveStrokesBySection: [:], visibleRect: topViewport)

        // Viewport windowing: out of 40 pages, only pages near the top viewport + buffer are mounted.
        XCTAssertLessThan(column.mountedPageViews.count, 10)
        XCTAssertNotNil(column.mountedPageViews["sec-0"])
        XCTAssertNil(column.mountedPageViews["sec-35"])

        let sec0 = column.mountedPageViews["sec-0"]!
        let sec1 = column.mountedPageViews["sec-1"]!
        XCTAssertEqual(sec0.settledRedrawRequests, 1)
        XCTAssertEqual(sec1.settledRedrawRequests, 1)

        // Simulate 30 Hz live iPad strokes arriving on sec-0 only.
        for frame in 1...10 {
            let live = QuartzRenderer.StrokeSpec(
                tool: "pen", color: "#2563eb", size: 3.0,
                pts: [50, 50, 0.5, 0, 0, 0, Double(60 + frame * 10), 90, 0.6, 0, 0, Double(frame * 8)],
                stride: 6
            )
            column.update(sections: sections, pdfDocuments: [:], artifactDocuments: [:], liveStrokesBySection: ["sec-0": [live]], visibleRect: topViewport)
        }

        // Settled ink on BOTH sec-0 and sec-1 was NEVER invalidated; only sec-0's live overlay updated.
        XCTAssertEqual(sec0.settledRedrawRequests, 1)
        XCTAssertEqual(sec1.settledRedrawRequests, 1)
        XCTAssertEqual(sec0.liveRedrawRequests, 10)
        XCTAssertEqual(sec1.liveRedrawRequests, 0)
    }

    func testDecodedImageCacheHits() throws {
        let png = try XCTUnwrap(QuartzRenderer.renderPNG(
            page: QuartzRenderer.PageSpec(width: 64, height: 64, template: "dots", pdf: nil, strokes: [], texts: [], images: []),
            scale: 1.0,
            pdfProvider: { _ in nil }
        ))
        let uri = "data:image/png;base64,\(png.base64EncodedString())"
        let first = QuartzRenderer.decodeDataURIImage(uri)
        XCTAssertNotNil(first)

        let t0 = ContinuousClock().now
        for _ in 0..<200 {
            XCTAssertNotNil(QuartzRenderer.decodeDataURIImage(uri))
        }
        let elapsedMs = t0.duration(to: .now).asMs
        print(String(format: "FullNativeTests: 200 cached CGImage lookups = %.2f ms", elapsedMs))
        XCTAssertLessThan(elapsedMs, 50)
    }

    func testMixedMathAndWidget() {
        let widget = "```interactive\n<canvas></canvas>\n```"
        XCTAssertEqual(MacChatAnswer.parts("$x$\n" + widget + "\n$y$"), [.text("$x$\n"), .widget(widget), .text("\n$y$")])
        let partial = "$x$\n```interactive\n<script>"
        XCTAssertEqual(MacChatAnswer.parts(partial), [.text(partial)])
    }

    func testMacRichTextMarkdownAndMath() {
        let md = """
        # Spectral Theorem

        For a symmetric matrix [A]{.blue}, we have $A = Q \\Lambda Q^T$.

        $$
        \\frac{1}{n} \\sum_{i=1}^n x_i
        $$

        :::tip Key Insight
        Eigenvectors of distinct eigenvalues are orthogonal.
        :::

        ```interactive
        <div>Widget</div>
        ```
        """
        let blocks = MacMarkdownParser.blocks(md)
        XCTAssertEqual(blocks.count, 5)
        if case .heading(1, "Spectral Theorem") = blocks[0] {} else { XCTFail("Expected heading") }
        if case .math = blocks[2] {} else { XCTFail("Expected display math block") }
        if case .callout("tip", "Key Insight", _) = blocks[3] {} else { XCTFail("Expected callout block") }
        if case .interactiveWidget("", let html) = blocks[4] {
            XCTAssertTrue(html.contains("Widget"))
        } else {
            XCTFail("Expected interactive widget block")
        }

        let inlinePieces = MacInlineText.pieces("Check [this]{.red} and $x^2 + 1$!")
        XCTAssertTrue(inlinePieces.contains(.color("this", .red)))
        XCTAssertTrue(inlinePieces.contains(.math("x^2 + 1")))

        let rendered = MacMathTypesetter.render("\\frac{a}{b} + \\red{c}", fontSize: 15, color: .labelColor, display: false, dark: false)
        XCTAssertNotNil(rendered)
    }

    // MARK: - Tier 2: Native Chat, Dialogue & Settings

    func testNativeChatSendAndDeltaMerge() async throws {
        let fakeClient = MacChatClient { req in
            let path = req.url?.path ?? ""
            let method = req.httpMethod ?? "GET"
            if path == "/api/prefs" { return (Data(#"{"prefs":{}}"#.utf8), 200) }
            if path == "/api/chat/threads" && method == "POST" {
                return (Data(#"{"thread":{"id":"th-1","title":"New chat","agent":"claude","pinned":false,"archived":false,"updatedAt":"2026-12-11T00:00:00Z"}}"#.utf8), 200)
            }
            if path == "/api/chat/threads" && method == "GET" {
                return (Data(#"{"threads":[{"id":"th-1","title":"New chat","agent":"claude","pinned":false,"archived":false,"updatedAt":"2026-12-11T00:00:00Z"}]}"#.utf8), 200)
            }
            if path == "/api/chat/threads/th-1/turns" && method == "POST" {
                return (Data(#"{"turn":{"jobId":"j-1","turn":1,"status":"running","question":"Explain SVD","output":"SVD factors ","outputRev":1,"rev":1,"updatedAt":"2026-12-11T00:00:01Z"}}"#.utf8), 200)
            }
            if path == "/api/chat/threads/th-1" && method == "GET" {
                return (Data(#"{"rev":2,"now":"2026-12-11T00:00:02Z","turns":[{"jobId":"j-1","turn":1,"status":"done","question":"Explain SVD","output":"a matrix.","outputOffset":12,"outputRev":1,"rev":2,"updatedAt":"2026-12-11T00:00:02Z"}]}"#.utf8), 200)
            }
            return (Data("{}".utf8), 200)
        }

        let chat = MacChatModel(scopeId: "nb-1", client: fakeClient)
        chat.draft = "Explain SVD"
        await chat.send()

        XCTAssertEqual(chat.selectedThreadId, "th-1")
        XCTAssertEqual(chat.turns.count, 1)
        XCTAssertEqual(chat.turns.first?["output"]?.string, "SVD factors a matrix.")
        XCTAssertEqual(chat.turns.first?["status"]?.string, "done")
        XCTAssertTrue(chat.exportTranscriptMarkdown().contains("SVD factors a matrix."))
    }

    func testNotebookDraftKeepsTheSavedModelInAnOlderClaudeChat() async throws {
        let chat = MacChatModel(scopeId: "book", client: MacChatClient { req in
            switch req.url?.path {
            case "/api/prefs":
                return (Data(#"{"prefs":{"chat.defaultModel":{"agent":"codex","options":{"model":"gpt-6","account":"codex_work","effort":"high"}}}}"#.utf8), 200)
            case "/api/chat/catalog":
                return (Data(#"{"accounts":[{"agent":"claude","id":"claude","models":[{"id":"opus"}]}]}"#.utf8), 200)
            case "/api/chat/usage":
                XCTFail("A saved model doesn't need a Claude quota lookup")
            case "/api/chat/threads":
                return (Data(#"{"threads":[{"id":"old","agent":"claude","options":{"model":"opus"}}]}"#.utf8), 200)
            case "/api/chat/threads/old/turns":
                let options = try JSONValue.parse(XCTUnwrap(req.httpBody))["options"]
                XCTAssertEqual(options?["pinnedAgent"], .string("codex"))
                XCTAssertEqual(options?["model"], .string("gpt-6"))
                XCTAssertEqual(options?["account"], .string("codex_work"))
                XCTAssertEqual(options?["effort"], .string("high"))
                return (Data(#"{"turn":{"jobId":"j","turn":1,"status":"queued"}}"#.utf8), 201)
            default: break
            }
            return (Data("{}".utf8), 200)
        })
        defer { chat.stop() }
        await chat.selectThread("old")
        chat.beginNotebookDraft()
        chat.draft = "Check my working"
        await chat.send()
        XCTAssertNil(chat.error)
        XCTAssertTrue(chat.isDefaultModel)
        XCTAssertEqual(chat.turns.last?["jobId"], .string("j"))
    }

    func testRoomStreamPreservesMetadataAndRejectsGaps() async {
        let chat = MacChatModel(scopeId: "nb", client: MacChatClient { _ in
            (Data(#"{"turns":[{"turn":1,"jobId":"j","question":"Why?","rev":1,"status":"running","output":"👋","thinking":"A","thinkingRev":1}]}"#.utf8), 200)
        })
        await chat.selectThread("thread")
        func frame(_ rev: Int, offset: Int = 1, thinkingRev: Int = 1, job: String = "j") -> JSONValue {
            JSONValue(any: ["jobId": job, "turn": 1, "rev": rev, "status": "running",
                            "updatedAt": "now", "outputRev": 0, "thinkingRev": thinkingRev,
                            "output": ["offset": offset, "text": "!"], "thinking": ["offset": 1, "text": "B"]])
        }
        XCTAssertTrue(chat.applyStreamDelta(frame(2)))
        XCTAssertTrue(chat.applyStreamDelta(frame(1, offset: 0)))
        XCTAssertFalse(chat.applyStreamDelta(frame(3, offset: 4)))
        XCTAssertFalse(chat.applyStreamDelta(frame(3, thinkingRev: 2)))
        XCTAssertFalse(chat.applyStreamDelta(frame(3, job: "other")))
        XCTAssertEqual(chat.turns.first?["question"]?.string, "Why?")
        XCTAssertEqual(chat.turns.first?["output"]?.string, "👋!")
        XCTAssertEqual(chat.turns.first?["thinking"]?.string, "AB")
    }

    func testDialogueSeparatesSpeechBeforeTheReferenceFinishes() {
        func parts(_ output: String, visual: Bool = true) -> (spoken: String, reference: String?) {
            MacChatModel.dialogueParts(.object(["output": .string(output), "options": .object(["dialogueVisual": .bool(visual)])]))
        }
        let spoken = "Look at step two."
        XCTAssertEqual(parts(spoken + "\n--").spoken, spoken)
        XCTAssertEqual(parts(spoken + "\n---").reference, "")
        let output = spoken + "\n---\n## Step two\n\n$x=2$\n---\nCheck."
        XCTAssertEqual(parts(output).spoken, spoken)
        XCTAssertEqual(parts(output).reference, "## Step two\n\n$x=2$\n---\nCheck.")
        XCTAssertEqual(parts(output, visual: false).spoken, output)
        XCTAssertNil(parts(spoken).reference)
    }

    func testDialogueTapOffMain() async throws {
        let collector = AudioSampleCollector()
        collector.beginCapture()
        // Install on main, deliver on a background queue just like AVAudioEngine.
        let tap = collector.makeTap()
        let wav = try await Task.detached {
            let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1))
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 960))
            buffer.frameLength = 960
            buffer.floatChannelData?[0].initialize(repeating: 0.25, count: 960)
            tap(buffer, AVAudioTime(sampleTime: 0, atRate: 48000))
            XCTAssertEqual(collector.latestRMS(), 0.25, accuracy: 0.001)
            return try XCTUnwrap(collector.finishWAV())
        }.value
        XCTAssertEqual(wav.count, 44 + 320 * 2)
        XCTAssertTrue(wav.starts(with: Data("RIFF".utf8)))
    }

    func testDialogueKeepsSpeechOnsetAndResamplesBluetooth() throws {
        let collector = AudioSampleCollector()
        for _ in 0..<3 {
            collector.append(samples: [0.5, 0.25], count: 2, sampleRate: 8000, rms: 0.4)
        }
        collector.beginCapture()
        collector.append(samples: [0, 0], count: 2, sampleRate: 8000, rms: 0)
        let wav = try XCTUnwrap(collector.finishWAV())
        XCTAssertEqual(wav.count, 44 + 12 * 2)
        XCTAssertEqual(Array(wav[24..<28]), [128, 62, 0, 0])
        XCTAssertNotEqual(wav[44], 0)
    }

    func testLocalSpeechRoundTripAndTranscriptOnlyUpload() async throws {
        guard ProcessInfo.processInfo.environment["PADSYNC_TEST_SPEECH"] == "1" else {
            throw XCTSkip("Requires local MLX speech models")
        }
        let voice = LocalSpeech(.voice)
        defer { voice.stop() }
        let speech = try await voice.synthesize("Can you explain the definition of a limit?")
        let sound = try AVAudioPlayer(data: speech)
        XCTAssertGreaterThan(sound.duration, 1)
        // Kokoro outputs 24 kHz 16-bit mono WAV. Feed the same PCM path used by the mic.
        let collector = AudioSampleCollector()
        let samples: [Float] = speech.dropFirst(44).withUnsafeBytes { bytes in
            bytes.bindMemory(to: Int16.self).map { Float($0) / 32768 }
        }
        collector.beginCapture()
        collector.append(samples: samples, count: samples.count, sampleRate: 24000, rms: 0.1)
        let wav = try XCTUnwrap(collector.finishWAV())

        // With the two-device harness, also validate the payload against the real Worker.
        let local = Server.testBase?.host == "localhost" && Server.testSession != nil
        let client = MacChatClient { req in
            if req.url?.path.hasSuffix("/turns") == true {
                let body = try JSONValue.parse(XCTUnwrap(req.httpBody))
                XCTAssertEqual(body["files"]?.array?.count, 1)
                XCTAssertEqual(body["files"]?.array?.first?["mime"]?.string, "text/markdown")
                XCTAssertTrue(body["question"]?.string?.lowercased().contains("limit") == true)
                XCTAssertEqual(body["context"]?["scope"]?.string, "section")
                XCTAssertEqual(body["options"]?["dialogue"]?.bool, true)
                XCTAssertEqual(body["options"]?["dialogueVisual"]?.bool, true)
            }
            if local {
                let (data, response) = try await URLSession.shared.data(for: req)
                return (data, (response as? HTTPURLResponse)?.statusCode ?? 0)
            }
            if req.url?.path == "/api/prefs" { return (Data(#"{"prefs":{}}"#.utf8), 200) }
            return (Data(#"{"thread":{"id":"th"},"turn":{"turn":1,"jobId":"voice","status":"queued"}}"#.utf8), 200)
        }
        let chat = MacChatModel(scopeId: "test-voice", client: client)
        chat.contextProvider = { _ in
            .init(files: [.object(["path": .string("pages/page-1.md"), "text": .string("Page"),
                                   "mime": .string("text/markdown")])],
                  label: "Page", ids: ["p"], scope: "section")
        }
        defer { chat.dialogue.microphone.stop() }
        await chat.sendVoiceUtterance(wav)
        XCTAssertNil(chat.error)
        XCTAssertNotNil(chat.turns.first?["jobId"]?.string)
        if local, let id = chat.selectedThreadId { try await client.deleteThread(id: id) }
    }

    func testDialogueSentenceExtraction() {
        let s1 = MacDialogueEngine.extractSpeakableSentences("First sentence. Second **bold** sentence! Trailing", includeTrailing: false)
        XCTAssertEqual(s1, ["First sentence.", "Second bold sentence!"])

        let s2 = MacDialogueEngine.extractSpeakableSentences("First sentence. Trailing", includeTrailing: true)
        XCTAssertEqual(s2, ["First sentence.", "Trailing"])
    }

    /// The composer has room for the model's name, not for the login in front of it.
    func testAChosenModelIsNamedApartFromItsLogin() throws {
        let catalog = try JSONValue.parse(Data(#"{"accounts":[{"id":"claude","agent":"claude","label":"Claude · Personal","models":[{"id":"opus","label":"Opus 5.6"}]},{"id":"claude_work","agent":"claude","label":"Claude · Work","models":[{"id":"opus","label":"Opus 5.6"}]},{"id":"codex","agent":"codex","label":"Codex · Personal","models":["gpt"]}]}"#.utf8))
        let choices = MacChatModel.CatalogChoice.choices(catalog, disabled: nil)
        XCTAssertEqual(choices.map(\.label), ["Claude · Personal · Opus 5.6", "Claude · Work · Opus 5.6", "Codex · Personal · gpt"])
        XCTAssertEqual(choices.map(\.name), ["Opus 5.6", "Opus 5.6", "gpt"])
        XCTAssertEqual(choices.map(\.login), ["Personal", "Work", ""])
    }

    func testSharedMacSettings() async throws {
        let store = MacStore(database: try AppDatabase.inMemory(), transport: StubSyncTransport())
        let client = MacChatClient { req in
            switch (req.url?.path, req.httpMethod) {
            case ("/api/chat/catalog", _):
                return (Data(#"{"accounts":[{"id":"codex","agent":"codex","models":[{"id":"m","efforts":["high","low"]}]},{"id":"codex_work","agent":"codex","models":[{"id":"m"}]}]}"#.utf8), 200)
            case ("/api/prefs", "GET"):
                return (Data(#"{"prefs":{"ai.subagents":{"maxRunning":2},"chat.defaultModel":{"agent":"codex","options":{"account":"codex_work","model":"m","effort":"high"}}}}"#.utf8), 200)
            case ("/api/sync-config", "GET"):
                return (Data(#"{"admin":true,"followMs":100}"#.utf8), 200)
            case ("/api/sync-config", "PUT"):
                let body = try JSONValue.parse(XCTUnwrap(req.httpBody))
                XCTAssertEqual(body, .object(["followMs": .int(33)]))
                return (Data(#"{"error":"Rejected"}"#.utf8), 403)
            default: return (Data("{}".utf8), 200)
            }
        }
        let settings = MacSettingsModel(store: store, client: client)
        await settings.refresh()
        XCTAssertEqual(settings.catalog.count, 2)
        let personal = try XCTUnwrap(settings.catalog.first)
        XCTAssertEqual(settings.allowedModels(for: .chat)["codex"]?["m"]?["min"], .string("low"))
        XCTAssertNil(settings.allowedModels(for: .chat)["codex_work"])
        XCTAssertTrue(settings.allowedModels(for: .pipeline).isEmpty)
        await settings.updateSubagents("enabled", .bool(true), for: .pipeline)
        XCTAssertEqual(settings.prefs["ai.pipelineSubagents"], .object(["enabled": .bool(true), "models": .object([:])]))
        await settings.setRange(personal, personal.fullRange, for: .pipeline)
        await settings.setRange(personal, nil, for: .chat)
        XCTAssertTrue(settings.allowedModels(for: .chat).isEmpty)
        XCTAssertEqual(settings.allowedModels(for: .pipeline)["codex"]?["m"], personal.fullRange)
        await settings.updateSubagents("models", nil, for: .pipeline)
        XCTAssertEqual(settings.prefs["ai.pipelineSubagents"]?["models"], .object([:]))
        XCTAssertEqual(settings.prefs["ai.subagents"]?["maxRunning"], .int(2))
        await settings.setEnabled(personal, false)
        XCTAssertEqual(settings.catalog.map(\.account), ["codex_work"])
        let chat = MacChatModel(scopeId: "test", client: client)
        await chat.loadCatalogAndPrefs()
        XCTAssertEqual(chat.catalog.count, 2)
        XCTAssertEqual(chat.selectedOptions["account"], .string("codex_work"))
        XCTAssertEqual(chat.selectedOptions["effort"], .string("high"))
        XCTAssertTrue(chat.isDefaultModel)
        chat.selectedEffort = "low"
        XCTAssertFalse(chat.isDefaultModel)
        chat.startNewThread()
        XCTAssertEqual(chat.selectedEffort, "high")
        let freshSettings = MacSettingsModel(store: store, client: client)
        freshSettings.onChatSettingsChanged = { chat.applySettings(freshSettings) }
        chat.selectedEffort = "low"
        await freshSettings.savePreference("chat.defaultModel", chat.modelChoice)
        XCTAssertTrue(chat.isDefaultModel)
        chat.selectedModel = "other"
        chat.startNewThread()
        XCTAssertEqual(chat.selectedModel, "m")
        XCTAssertEqual(chat.selectedEffort, "low")
        freshSettings.onChatSettingsChanged = nil
        await settings.savePreference("chat.defaultModel", .null)
        chat.applySettings(settings)
        XCTAssertTrue(chat.selectedOptions.isEmpty)
        await settings.saveTiming(["followMs": 33])
        XCTAssertEqual(settings.error, "Rejected")
        XCTAssertEqual(settings.timings["followMs"], .int(100))
        for (_, preset) in MacTimingSettings.presets {
            XCTAssertEqual(preset.count, 5)
            for field in MacTimingSettings.fields where !field.choices.isEmpty {
                XCTAssertTrue(field.choices.contains { $0.0 == preset[field.id] })
            }
        }
    }

    func testNativeSettingsRefreshAndTokens() async throws {
        let db = try AppDatabase.inMemory()
        let store = MacStore(database: db, transport: StubSyncTransport())
        let fakeClient = MacChatClient { req in
            let path = req.url?.path ?? ""
            let method = req.httpMethod ?? "GET"
            if path == "/api/status" {
                return (Data(#"{"authed":true,"login":"weiheng","canvas":{"configured":true}}"#.utf8), 200)
            }
            if path == "/api/tokens" && method == "GET" {
                return (Data(#"{"tokens":[{"id":"tok-1","name":"MacBook","createdAt":"2026-12-01"}]}"#.utf8), 200)
            }
            if path == "/api/tokens" && method == "POST" {
                return (Data(#"{"token":"psd_test_12345"}"#.utf8), 200)
            }
            if path == "/api/tokens/tok-1" && method == "DELETE" {
                return (Data(#"{"ok":true}"#.utf8), 200)
            }
            return (Data("{}".utf8), 200)
        }

        let settings = MacSettingsModel(store: store, client: fakeClient)
        await settings.refresh()
        XCTAssertTrue(settings.serverAuthed)
        XCTAssertEqual(settings.serverLogin, "weiheng")
        XCTAssertEqual(settings.tokens.count, 1)

        await settings.createBridgeToken(name: "Studio")
        XCTAssertEqual(settings.newlyCreatedToken, "psd_test_12345")

        await settings.revokeToken("tok-1")
        XCTAssertTrue(settings.tokens.isEmpty)
    }

    /// The server keeps revoked tokens in its list, and answers 404 to revoking one again.
    func testRevokedBridgeTokensStayGone() async throws {
        final class Fake: @unchecked Sendable {
            private let lock = NSLock()
            private var revoked: Set<String> = ["old"]
            private var offline = false
            func set(revoked id: String) { lock.withLock { _ = revoked.insert(id) } }
            func set(offline value: Bool) { lock.withLock { offline = value } }
            func answer(_ path: String, _ method: String) throws -> (Data, Int) {
                try lock.withLock {
                    if offline { throw URLError(.notConnectedToInternet) }
                    if method == "DELETE", let id = path.split(separator: "/").last.map(String.init) {
                        return revoked.insert(id).inserted ? (Data(), 204) : (Data(#"{"error":"not found or already revoked"}"#.utf8), 404)
                    }
                    guard path == "/api/tokens" else { return (Data("{}".utf8), 200) }
                    let rows = ["old", "here", "elsewhere", "kept"].map { id in
                        let at = revoked.contains(id) ? #""2026-12-02T00:00:00.000Z""# : "null"
                        return #"{"id":"\#(id)","name":"MacBook bridge","createdAt":"2026-12-01","revokedAt":\#(at)}"#
                    }
                    return (Data(#"{"tokens":[\#(rows.joined(separator: ","))]}"#.utf8), 200)
                }
            }
        }
        let server = Fake()
        let client = MacChatClient { try server.answer($0.url?.path ?? "", $0.httpMethod ?? "GET") }
        let settings = MacSettingsModel(store: MacStore(database: try AppDatabase.inMemory(), transport: StubSyncTransport()), client: client)
        await settings.refresh()
        XCTAssertEqual(settings.tokens.map(\.id), ["here", "elsewhere", "kept"])

        await settings.revokeToken("here")
        await settings.refresh()
        XCTAssertEqual(settings.tokens.map(\.id), ["elsewhere", "kept"], "a revoked token doesn't come back")

        server.set(revoked: "elsewhere")
        await settings.revokeToken("elsewhere")
        XCTAssertEqual(settings.tokens.map(\.id), ["kept"], "one revoked from another device goes too")
        XCTAssertNil(settings.error)

        server.set(offline: true)
        await settings.revokeToken("kept")
        XCTAssertEqual(settings.tokens.map(\.id), ["kept"], "a token that wasn't revoked stays listed")
        XCTAssertNotNil(settings.error)
    }

    // MARK: - Tier 3: Native Course Sources & Pipeline

    func testSourceImportNeverOverwrites() throws {
        let home = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: home) }
        XCTAssertThrowsError(try MacSourcesModel.courseDirectory("../escape", home: home))
        let folder = try MacSourcesModel.courseDirectory("CS3230", home: home)
        let source = home.appendingPathComponent("Week 1.txt")
        try Data("original".utf8).write(to: source)
        let first = MacSourcesModel.importFiles([source], into: folder)
        XCTAssertTrue(first.errors.isEmpty)
        XCTAssertEqual(first.copied, [folder.appendingPathComponent("Week 1.txt")])
        try Data("revision".utf8).write(to: source)
        let retry = MacSourcesModel.importFiles([source], into: folder)
        XCTAssertEqual(retry.errors.count, 1)
        XCTAssertTrue(retry.copied.isEmpty)
        XCTAssertEqual(try Data(contentsOf: folder.appendingPathComponent("Week 1.txt")), Data("original".utf8))
        XCTAssertEqual(try Data(contentsOf: source), Data("revision".utf8))
    }

    func testSourceBoardResetsSelectionAndTracksCourseJobs() throws {
        let model = MacSourcesModel(database: try AppDatabase.inMemory())
        model.selectedCourseId = "one"
        model.selectedSourceId = "lecture"
        model.followOriginal = false
        model.previewedTextContext = "old"
        model.stateFilter = "failed"
        model.searchQuery = "lecture"
        model.selectedCourseId = "two"
        XCTAssertNil(model.selectedSourceId)
        XCTAssertTrue(model.followOriginal)
        XCTAssertNil(model.previewedTextContext)
        XCTAssertEqual(model.stateFilter, "all")
        XCTAssertEqual(model.searchQuery, "")
        model.updateJobs([["id": "j", "courseId": "one", "kind": "process", "status": "running", "done": 2, "total": 5]])
        XCTAssertNil(model.runningJob(courseId: "two"))
        XCTAssertEqual(model.runningJob(courseId: "one")?.progressDone, 2)
        model.updateJobs([])
        XCTAssertNil(model.activeJob)
    }

    func testNativeSourcesAndMaterials() async throws {
        let db = try AppDatabase.inMemory()
        let course = Entity(
            id: "course-1",
            kind: .folder,
            notebookId: "",
            parentId: "",
            data: .object([
                "name": .string("Algorithms"),
                "course": .object(["code": .string("CS3230"), "concepts": .array([
                    .object(["id": .string("C1"), "label": .string("Sorting"), "week": .int(1)])
                ])]),
            ]),
            hlc: "",
            deleted: false,
            dirty: false
        )
        let source = Entity(
            id: "src-1",
            kind: .source,
            notebookId: "course-1",
            parentId: "course-1",
            data: .object([
                "name": .string("week1-slides.pdf"),
                "path": .string("Week 1/week1-slides.pdf"),
                "state": .string("new"),
                "class": .string("readable"),
                "size": .int(204800),
            ]),
            hlc: "",
            deleted: false,
            dirty: false
        )
        let folder = Entity(id: "week", kind: .folder, notebookId: "", parentId: "",
                            data: .object(["folderId": .string(course.id)]), hlc: "", deleted: false, dirty: false)
        let page = Entity(id: "overview", kind: .notebook, notebookId: "overview", parentId: "",
                          data: .object(["folderId": .string(folder.id), "doc": .string("cs3230/w01/overview")]),
                          hlc: "", deleted: false, dirty: false)
        let notes = Entity(id: "notes", kind: .notebook, notebookId: "notes", parentId: "",
                           data: .object(["folderId": .string(course.id)]), hlc: "", deleted: false, dirty: false)
        try db.save([course, source, folder, page, notes])

        let (courses, grouped, materials) = try await db.writer.read { try MacSourcesModel.read($0) }
        XCTAssertEqual(courses.count, 1)
        XCTAssertEqual(courses.first?.courseCode, "CS3230")
        XCTAssertEqual(materials[course.id]?.topics.first?.label, "Sorting")
        XCTAssertEqual(materials[course.id]?.notebooks.map(\.id), ["overview"])
        XCTAssertEqual(grouped["course-1"]?.count, 1)
        XCTAssertEqual(grouped["course-1"]?.first?.previewKind, .pdf)

        let url = MacSourcesModel.localFileURL(courseCode: "CS3230", relativePath: "Week 1/week1-slides.pdf", homeDirectory: URL(fileURLWithPath: "/Users/test"))
        XCTAssertEqual(url.path, "/Users/test/padSync/Courses/CS3230/Week 1/week1-slides.pdf")
    }

    // MARK: - PDFKit Preview & Context PNG Functional Verification

    func testPDFDiskPreviewAndContextPNG() throws {
        let sampleStroke = QuartzRenderer.StrokeSpec(
            tool: "pen", color: "#111827", size: 3.2,
            pts: [40, 60, 0.5, 0, 0, 0, 120, 95, 0.7, 0, 0, 8, 210, 130, 0.6, 0, 0, 16, 300, 110, 0.8, 0, 0, 24],
            stride: 6
        )
        let pdfPages = (0..<20).map { i in
            QuartzRenderer.PageSpec(
                width: 1376, height: 1100, template: "dots", pdf: nil,
                strokes: [sampleStroke],
                texts: [QuartzRenderer.TextBoxSpec(x: 60, y: 60, w: 600, text: "Lecture Slide \(i + 1): Linear Algebra & SVD", fontSize: 20, color: "#111827")],
                images: []
            )
        }
        let pdfBytes = try XCTUnwrap(QuartzRenderer.buildVectorPDF(pages: pdfPages, pdfProvider: { _ in nil }))
        let tmpPDF = FileManager.default.temporaryDirectory.appendingPathComponent("test-course-slides-\(UUID().uuidString).pdf")
        try pdfBytes.write(to: tmpPDF)
        defer { try? FileManager.default.removeItem(at: tmpPDF) }

        let pdfDoc = try XCTUnwrap(PDFDocument(url: tmpPDF))
        let page0Text = pdfDoc.page(at: 0)?.string ?? ""
        let cgDoc = try XCTUnwrap(pdfDoc.documentRef)
        let rendered = QuartzRenderer.renderPDFPage(cgDoc, pageNumber: 1, width: 1376, height: 1100, scale: 1.5)
        XCTAssertTrue(page0Text.contains("Lecture Slide 1"))
        XCTAssertNotNil(rendered)

        let ctxPng = QuartzRenderer.renderPNG(page: pdfPages[0], scale: 1.0, pdfProvider: { _ in nil })
        XCTAssertNotNil(ctxPng)
    }

    // MARK: - Release Benchmarks (Actual Before vs After Measurements)

    func testActualTier1To3Benchmarks() throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["PADSYNC_RUN_BENCHMARKS"] == "1", "Set PADSYNC_RUN_BENCHMARKS=1 to run Tier 1-3 benchmarks")
        let sampleStroke = QuartzRenderer.StrokeSpec(
            tool: "pen", color: "#111827", size: 3.2,
            pts: [40, 60, 0.5, 0, 0, 0, 120, 95, 0.7, 0, 0, 8, 210, 130, 0.6, 0, 0, 16, 300, 110, 0.8, 0, 0, 24],
            stride: 6
        )
        let pageStrokes = Array(repeating: sampleStroke, count: 20)
        let png = try XCTUnwrap(QuartzRenderer.renderPNG(
            page: QuartzRenderer.PageSpec(width: 128, height: 128, template: "dots", pdf: nil, strokes: [], texts: [], images: []),
            scale: 1.0,
            pdfProvider: { _ in nil }
        ))
        let imgSpec = QuartzRenderer.ImageSpec(x: 40, y: 40, w: 128, h: 128, src: "data:image/png;base64,\(png.base64EncodedString())")

        let space = CGColorSpace(name: CGColorSpace.sRGB)!
        let ctx = try XCTUnwrap(CGContext(data: nil, width: 1376, height: 1100, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))

        // 1. Live iPad ink frame cost on a 40-page heavy notebook (800 strokes + 40 pasted images)
        let tBeforeInk = ContinuousClock().now
        for _ in 0..<40 {
            let b64 = String(imgSpec.src.dropFirst("data:image/png;base64,".count))
            if let d = Data(base64Encoded: b64), let src = CGImageSourceCreateWithData(d as CFData, nil), let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) {
                ctx.draw(cg, in: CGRect(x: 40, y: 40, width: 128, height: 128))
            }
            QuartzRenderer.drawStrokes(pageStrokes, in: ctx)
        }
        let beforeInkFrameMs = tBeforeInk.duration(to: .now).asMs

        let liveStroke = QuartzRenderer.StrokeSpec(
            tool: "pen", color: "#2563eb", size: 3.2,
            pts: [50, 50, 0.5, 0, 0, 0, 140, 80, 0.6, 0, 0, 8, 230, 120, 0.7, 0, 0, 16],
            stride: 6
        )
        let tAfterInk = ContinuousClock().now
        for _ in 0..<50 {
            QuartzRenderer.drawStrokes([liveStroke], in: ctx)
        }
        let afterInkFrameMs = tAfterInk.duration(to: .now).asMs / 50.0

        // 2. GRDB observation overhead during a 50-stroke sync burst (40 notebooks + 200 cards)
        let db = try AppDatabase.inMemory()
        var seed: [Entity] = []
        for i in 0..<40 {
            seed.append(Entity(id: "nb-\(i)", kind: .notebook, notebookId: "nb-\(i)", parentId: "", data: .object(["title": .string("Notebook \(i)"), "createdAt": .int(1_700_000_000_000)]), hlc: "", deleted: false, dirty: false))
        }
        for i in 0..<200 {
            let status = i < 15 ? "pending" : "approved"
            seed.append(Entity(id: "card-\(i)", kind: .card, notebookId: "nb-0", parentId: "", data: .object(["type": .string("basic"), "front": .string("Q \(i)"), "back": .string("A \(i)"), "status": .string(status), "createdAt": .int(1_700_000_000_000)]), hlc: "", deleted: false, dirty: false))
        }
        try db.save(seed)

        let tBeforeObs = ContinuousClock().now
        try db.writer.read { raw in
            for _ in 0..<50 {
                _ = try MacLibraryModel.read(raw)
                _ = try MacCardsModel.read(raw)
                let rows = try Entity.fetchAll(raw, sql: "SELECT * FROM entity WHERE kind = 'card' AND deleted = 0")
                _ = rows.filter { $0.data["status"]?.string == "pending" }.count
            }
        }
        let beforeObsMs = tBeforeObs.duration(to: .now).asMs

        let tAfterObs = ContinuousClock().now
        try db.writer.read { raw in
            for _ in 0..<50 {
                _ = try Row.fetchOne(raw, sql: "SELECT count(*) AS c, coalesce(max(hlc), '') AS m, coalesce(sum(deleted), 0) AS d FROM entity WHERE kind IN ('folder', 'notebook', 'section')")
                _ = try Row.fetchOne(raw, sql: "SELECT count(*) AS c, coalesce(max(hlc), '') AS m, coalesce(sum(deleted), 0) AS d FROM entity WHERE kind IN ('card', 'cardstate')")
                _ = try Int.fetchOne(raw, sql: "SELECT count(*) FROM entity WHERE kind = 'card' AND deleted = 0 AND json_extract(data, '$.status') = 'pending'")
            }
        }
        let afterObsMs = tAfterObs.duration(to: .now).asMs

        // 3. Native MacRichText + SwiftMath streaming (40 incremental chunks of ~6 KB markdown + math)
        let sampleMd = """
        # Eigenvalues & Spectral Decomposition

        For a real symmetric matrix [A]{.blue}, $A = Q \\Lambda Q^T$ where $Q^T Q = I$.

        $$
        \\lambda_i = \\frac{v_i^T A v_i}{v_i^T v_i}
        $$

        :::tip Key Property
        Distinct eigenvalues always correspond to orthogonal eigenvectors.
        :::

        ```python
        import numpy as np
        vals, vecs = np.linalg.eigh(A)
        ```
        """
        let fullMd = Array(repeating: sampleMd, count: 16).joined(separator: "\n\n")
        let tRich = ContinuousClock().now
        for step in 1...40 {
            let cut = fullMd.index(fullMd.startIndex, offsetBy: (fullMd.count * step) / 40)
            let blocks = MacMarkdownParser.blocks(String(fullMd[..<cut]))
            for b in blocks {
                if case .math(let tex) = b {
                    _ = MacMathTypesetter.render(tex, fontSize: 16, color: .labelColor, display: true, dark: false)
                }
            }
        }
        let richStreamMs = tRich.duration(to: .now).asMs

        // 4. Direct-from-disk PDFKit preview (20-page PDF open + page-1 render + text extract)
        let pdfPages = (0..<20).map { i in
            QuartzRenderer.PageSpec(
                width: 1376, height: 1100, template: "dots", pdf: nil,
                strokes: [sampleStroke],
                texts: [QuartzRenderer.TextBoxSpec(x: 60, y: 60, w: 600, text: "Lecture Slide \(i + 1): Linear Algebra & SVD", fontSize: 20, color: "#111827")],
                images: []
            )
        }
        let pdfBytes = try XCTUnwrap(QuartzRenderer.buildVectorPDF(pages: pdfPages, pdfProvider: { _ in nil }))
        let tmpPDF = FileManager.default.temporaryDirectory.appendingPathComponent("bench-course-slides-\(UUID().uuidString).pdf")
        try pdfBytes.write(to: tmpPDF)
        defer { try? FileManager.default.removeItem(at: tmpPDF) }

        let tPDFPreview = ContinuousClock().now
        let pdfDoc = try XCTUnwrap(PDFDocument(url: tmpPDF))
        let page0Text = pdfDoc.page(at: 0)?.string ?? ""
        let cgDoc = try XCTUnwrap(pdfDoc.documentRef)
        let rendered = QuartzRenderer.renderPDFPage(cgDoc, pageNumber: 1, width: 1376, height: 1100, scale: 1.5)
        let pdfPreviewMs = tPDFPreview.duration(to: .now).asMs
        XCTAssertTrue(page0Text.contains("Lecture Slide 1"))
        XCTAssertNotNil(rendered)

        // 5. Native Chat context PNG capture (1 page @ 1.0x)
        let tCtxPng = ContinuousClock().now
        let ctxPng = QuartzRenderer.renderPNG(page: pdfPages[0], scale: 1.0, pdfProvider: { _ in nil })
        let ctxPngMs = tCtxPng.duration(to: .now).asMs
        XCTAssertNotNil(ctxPng)

        print(String(format: "BENCHMARK_RESULTS|liveInkBeforeMs=%.3f|liveInkAfterMs=%.3f|liveInkMult=%.1f|obsBeforeMs=%.3f|obsAfterMs=%.3f|obsMult=%.1f|richStream40ChunksMs=%.2f|pdfDiskPreviewMs=%.2f|chatCtxPngMs=%.2f",
                     beforeInkFrameMs, afterInkFrameMs, beforeInkFrameMs / max(0.001, afterInkFrameMs),
                     beforeObsMs, afterObsMs, beforeObsMs / max(0.001, afterObsMs),
                     richStreamMs, pdfPreviewMs, ctxPngMs))
    }
}

private extension Duration {
    var asMs: Double {
        Double(components.seconds) * 1000.0 + Double(components.attoseconds) / 1e15
    }
}
