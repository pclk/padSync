#if DEBUG
import AVFoundation
import PadData
import PadModel
import XCTest
@testable import padSync

/// Run with npm run bench:dialogue. Only the microphone source, speaker volume
/// and the model answering the question are substituted.
@MainActor
final class DialogueBenchmarkTests: XCTestCase {
    private struct Fixture: Codable {
        let file: String
        let question: String
        let answer: String
        let keyword: String
    }

    private nonisolated static func now() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }

    private func waitFor(_ step: String, _ condition: () -> Bool) async throws {
        let deadline = Self.now() + 30_000
        while !condition() {
            guard Self.now() < deadline else { throw MacChatClient.Failure.server("Timed out waiting for \(step)") }
            try await Task.sleep(for: .milliseconds(5))
        }
    }

    /// Use the real tap on a background thread at its normal cadence. The
    /// final silent buffer leaves the level at zero for the real VAD timer.
    private nonisolated static func feed(_ file: URL, tap: AudioSampleCollector.Tap) async throws -> Double {
        dispatchPrecondition(condition: .notOnQueue(.main))
        let audio = try AVAudioFile(forReading: file)
        let format = audio.processingFormat
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1024))
        let start = now()
        var end: Double?
        while audio.framePosition < audio.length {
            try audio.read(into: buffer, frameCount: 1024)
            let samples = try XCTUnwrap(buffer.floatChannelData?[0])
            let count = Int(buffer.frameLength)
            let energy = (0..<count).reduce(Float.zero) { $0 + samples[$1] * samples[$1] }
            let due = start + Double(audio.framePosition) * 1000 / format.sampleRate
            try await Task.sleep(for: .milliseconds(max(0, due - now())))
            tap(buffer, AVAudioTime(sampleTime: audio.framePosition, atRate: format.sampleRate))
            if energy > Float(count) * 0.018 * 0.018 { end = now() }
        }
        buffer.frameLength = 1024
        buffer.floatChannelData?[0].update(repeating: 0, count: 1024)
        tap(buffer, AVAudioTime(sampleTime: audio.length, atRate: format.sampleRate))
        return try XCTUnwrap(end)
    }

    private func bridge(_ route: String, token: String, _ body: [String: Any]) async throws -> JSONValue {
        var request = URLRequest(url: Server.url("/api/bridge/" + route))
        request.httpMethod = "POST"
        request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw MacChatClient.Failure.server(String(decoding: data, as: UTF8.self))
        }
        return try JSONValue.parse(data)
    }

    func testDialogueBenchmark() async throws {
        guard let path = ProcessInfo.processInfo.environment["PADSYNC_DIALOGUE_BENCH"],
              Server.testBase?.host == "localhost", Server.testSession != nil else {
            throw XCTSkip("Run npm run bench:dialogue against a private Worker")
        }
        let dir = URL(fileURLWithPath: path)
        let fixtures = try JSONDecoder().decode([Fixture].self, from: Data(contentsOf: dir.appendingPathComponent("fixtures.json")))
        let tokenResponse = try await MacChatClient().json("/api/tokens", method: "POST",
            body: .object(["name": .string("Dialogue benchmark")]))
        let token = try XCTUnwrap(tokenResponse["token"]?.string)
        let mac = MacStore(database: try .inMemory())
        let peer = MacStore(database: try .inMemory())
        let library = MacLibraryModel(database: peer.database, sync: peer.sync)
        let id = try library.createNotebook(title: "Dialogue benchmark")
        let notebook = MacNotebookModel(notebookId: id, store: mac, artifactMaker: ArtifactMaker())
        let remote = MacNotebookModel(notebookId: id, store: peer, artifactMaker: ArtifactMaker())
        let chat = notebook.chat
        let engine = chat.dialogue
        var tap: AudioSampleCollector.Tap?
        engine.microphoneAccess = { true }
        engine.benchmarkInput = { tap = $0 }
        var marks: [String: Double] = [:]
        engine.benchmarkMark = { key in if marks[key] == nil { marks[key] = Self.now() } }
        mac.onChatOrJobHint = { chat.handleRoomHint($0) }
        var captions: [String] = []
        peer.socket.onDialogue = { message in
            if message["notebookId"] as? String == id, let caption = message["caption"] as? String, !caption.isEmpty {
                captions.append(caption)
            }
        }
        let controls = Task { await notebook.observeDialogue() }
        mac.start()
        peer.start()
        chat.start()
        defer { controls.cancel(); chat.stop(); mac.stop(); peer.stop() }
        try await waitFor("both sockets and the synced notebook") {
            mac.socket.isLive && peer.socket.isLive && !notebook.sections.isEmpty && !remote.sections.isEmpty
        }
        let page = try XCTUnwrap(remote.sections.first?.id)
        XCTAssertTrue(peer.socket.sendFrame(["t": "view", "deviceKind": "ipad", "device": peer.database.device,
            "notebookId": id, "sectionId": page, "offsetY": 40, "at": Int64(Date.now.timeIntervalSince1970 * 1000),
            "view": ["x0": 50, "x1": 950, "slices": [["sectionId": page, "y0": 40, "y1": 500, "h": 1100]]]]))
        try await waitFor("iPad viewport") { notebook.remoteFollowTarget?.screen[page]?.width == 900 }
        notebook.publishFocus()
        let start = Self.now()
        remote.setDialogue(true)
        try await waitFor("remote start") { engine.phase == .listening && tap != nil }
        let startMs = Self.now() - start
        var rows: [[String: Any]] = []
        for (index, fixture) in fixtures.enumerated() {
            marks = [:]
            captions = []
            let input = try XCTUnwrap(tap)
            tap = nil
            let end = try await Self.feed(dir.appendingPathComponent(fixture.file), tap: input)
            try await waitFor("turn \(index + 1) or transcription error") {
                chat.turns.count > index || chat.error != nil || engine.lastError != nil
            }
            guard chat.turns.count == index + 1, let turn = chat.turns.last else {
                throw MacChatClient.Failure.server(chat.error ?? engine.lastError ?? "Missing turn")
            }
            let jobID = try XCTUnwrap(turn["jobId"]?.string)
            let claimed = try await bridge("claim", token: token, ["agents": ["claude", "codex", "antigravity"],
                "features": ["chat"], "notebookId": id])
            let job = try XCTUnwrap(claimed["job"]?.object)
            XCTAssertEqual(job["id"]?.string, jobID)
            XCTAssertEqual(job["options"]?["dialogue"]?.bool, true)
            let files = try XCTUnwrap(job["files"]?.array)
            XCTAssertTrue(files.contains { $0["mime"]?.string == "image/png" })
            XCTAssertFalse(files.contains { $0["mime"]?.string?.hasPrefix("audio/") == true })
            let heard = try XCTUnwrap(job["question"]?.string)
            XCTAssertTrue(heard.lowercased().contains(fixture.keyword), "Unexpected transcript: \(heard)")
            let claimedAt = Self.now()
            _ = try await bridge("jobs/" + jobID, token: token, ["output": fixture.answer])
            try await waitFor("muted Kokoro playback") { engine.benchmarkPlaybackTime > 0 || engine.lastError != nil }
            let playing = Self.now()
            XCTAssertNil(engine.lastError)
            XCTAssertEqual(engine.caption, fixture.answer)
            notebook.publishStatus()
            _ = try await bridge("jobs/" + jobID, token: token, ["status": "done", "output": fixture.answer])
            try await waitFor("caption on peer") { captions.contains(fixture.answer) }
            try await waitFor("microphone rearmed") { engine.phase == .listening && tap != nil }
            let vad = try XCTUnwrap(marks["transcribing"])
            let text = try XCTUnwrap(marks["transcribed"])
            let synthesis = try XCTUnwrap(marks["synthesis"])
            let sttCompute = try XCTUnwrap(engine.microphone.lastComputeMs)
            let ttsCompute = try XCTUnwrap(engine.benchmarkVoiceComputeMs)
            let row: [String: Any] = [
                "parakeetComputeMs": sttCompute, "kokoroComputeMs": ttsCompute,
                "question": fixture.question, "transcript": heard, "reply": fixture.answer,
                "endpointMs": vad - end, "transcriptionMs": text - vad, "submissionMs": claimedAt - text,
                "replyDeliveryMs": synthesis - claimedAt, "voiceStartMs": playing - synthesis,
                "responseMs": playing - end, "listeningAgainMs": Self.now() - end
            ]
            rows.append(row)
            print("Dialogue turn \(index + 1): \(Int(playing - end)) ms to playback")
        }
        remote.setDialogue(false)
        try await waitFor("remote stop") { !engine.active && engine.phase == .idle }
        let result = try JSONSerialization.data(withJSONObject: ["remoteStartMs": startMs, "turns": rows])
        try result.write(to: dir.appendingPathComponent("timings.json"), options: .atomic)
    }
}
#endif
