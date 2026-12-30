import Foundation
import PadModel

/// Private pipes to the bundled speech worker. Separate queues let the mic start
/// immediately while Kokoro warms up, and let interruptions bypass synthesis.
@MainActor
final class LocalSpeech {
    enum Role: String { case microphone = "native", voice = "native-tts" }
    enum Failure: LocalizedError {
        case unavailable, empty
        var errorDescription: String? {
            switch self {
            case .unavailable: "Local speech is unavailable. Check uv and the cached speech models on this Mac."
            case .empty: "I didn’t catch that. Please try again."
            }
        }
    }

    #if DEBUG
    private(set) var lastComputeMs: Double?
    #endif
    private let role: Role
    private var process: Process?
    private var input: FileHandle?
    private let writer = DispatchQueue(label: "padsync.speech.input")
    private var pending: [String: CheckedContinuation<JSONValue, Error>] = [:]
    private(set) var isReady = false
    private(set) var failed = false
    var onUnavailable: (() -> Void)?

    init(_ role: Role) { self.role = role }

    func start() throws {
        guard process == nil else { return }
        failed = false
        isReady = false
        let home = FileManager.default.homeDirectoryForCurrentUser.path
        guard let uv = ["/opt/homebrew/bin/uv", "/usr/local/bin/uv", home + "/.local/bin/uv"]
            .first(where: FileManager.default.isExecutableFile(atPath:)),
              let script = Bundle.main.path(forResource: "transcribe", ofType: "py") else {
            failed = true
            onUnavailable?()
            throw Failure.unavailable
        }
        let child = Process()
        child.executableURL = URL(fileURLWithPath: uv)
        // Match bridge/speech.ts. Pin Misaki's English model too so it never
        // invokes the spaCy installer in the middle of a spoken reply.
        var packages = ["parakeet-mlx==0.7.0", "mlx-whisper==0.4.3", "mlx-audio==0.6.9", "misaki[en]==0.9.4", "torch==2.15.0"]
        if role == .voice {
            packages.append("https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl")
        }
        child.arguments = ["run", "--offline", "--no-project", "--quiet", "--python", "3.12"]
            + packages.flatMap { ["--with", $0] } + ["python", "-I", script]
        var env = ProcessInfo.processInfo.environment
        env["PADSYNC_SPEECH_ROLE"] = role.rawValue
        env["PADSYNC_SPEECH_MODEL"] = "mlx-community/parakeet-tdt-0.6b-v3"
        env["HF_HUB_OFFLINE"] = "1"
        env["PATH"] = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        child.environment = env
        let stdin = Pipe(), stdout = Pipe()
        child.standardInput = stdin
        child.standardOutput = stdout
        child.standardError = FileHandle.nullDevice
        try child.run()
        process = child
        input = stdin.fileHandleForWriting
        let reader = stdout.fileHandleForReading
        Task.detached { [weak self] in
            var buffer = Data()
            while true {
                let chunk = reader.availableData
                if chunk.isEmpty { break }
                buffer.append(chunk)
                while let end = buffer.firstIndex(of: 10) {
                    let line = Data(buffer[..<end])
                    buffer.removeSubrange(...end)
                    guard let reply = try? JSONValue.parse(line) else { continue }
                    if reply["ready"]?.bool == true {
                        await self?.markReady(ifCurrent: child)
                        continue
                    }
                    guard let id = reply["id"]?.string else { continue }
                    await self?.receive(id, reply)
                }
            }
            await self?.handleExit(ifCurrent: child)
        }
    }

    private func markReady(ifCurrent child: Process) {
        guard process === child else { return }
        isReady = true
    }

    private func handleExit(ifCurrent child: Process) {
        guard process === child else { return }
        let diedBeforeReady = !isReady
        stop(ifCurrent: child)
        if diedBeforeReady {
            failed = true
            onUnavailable?()
        }
    }

    private func receive(_ id: String, _ reply: JSONValue) {
        #if DEBUG
        lastComputeMs = reply["ms"]?.double
        #endif
        pending.removeValue(forKey: id)?.resume(returning: reply)
    }

    func stop(ifCurrent child: Process? = nil) {
        if let child, process !== child { return }
        try? input?.close()
        input = nil
        if let process, process.isRunning { process.terminate() }
        process = nil
        isReady = false
        for request in pending.values { request.resume(throwing: Failure.unavailable) }
        pending.removeAll()
    }

    private func request(_ key: String, _ value: String) async throws -> JSONValue {
        try Task.checkCancellation()
        if failed { throw Failure.unavailable }
        try start()
        guard let input else { throw Failure.unavailable }
        let id = UUID().uuidString
        let timeout = Task {
            try await Task.sleep(for: .seconds(25))
            if pending[id] != nil { stop() }
        }
        defer { timeout.cancel() }
        return try await withCheckedThrowingContinuation { continuation in
            pending[id] = continuation
            writer.async { [weak self] in
                var line = JSONValue.object(["id": .string(id), key: .string(value)]).serialized()
                line.append(10)
                do { try input.write(contentsOf: line) }
                catch { Task { @MainActor in self?.receive(id, .null) } }
            }
        }
    }

    func transcribe(_ wav: Data) async throws -> String {
        let reply = try await request("wav", wav.base64EncodedString())
        guard let text = reply["text"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines) else { throw Failure.unavailable }
        guard !text.isEmpty else { throw Failure.empty }
        return text
    }

    func synthesize(_ text: String) async throws -> Data {
        let reply = try await request("speak", text)
        guard let audio = reply["audio"]?.string, let wav = Data(base64Encoded: audio),
              wav.count > 44 else { throw Failure.unavailable }
        return wav
    }
}
