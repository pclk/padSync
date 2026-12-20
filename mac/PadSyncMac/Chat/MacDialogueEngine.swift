import AVFoundation
import Foundation
import Observation

/// Native audio capture with local Parakeet transcription and Kokoro playback.
@MainActor @Observable
final class MacDialogueEngine {
    enum Phase: String, Sendable {
        case idle
        case listening
        case recording
        case thinking
        case speaking
    }

    private(set) var active = false
    private(set) var phase: Phase = .idle
    private(set) var caption = ""
    @ObservationIgnored var microphoneAccess: () async -> Bool = {
        await AVCaptureDevice.requestAccess(for: .audio)
    }
    @ObservationIgnored private var session = UUID()
    private(set) var level: Float = 0
    private(set) var lastError: String?

    #if DEBUG
    // Supply PCM at the same tap boundary as AVAudioEngine. A benchmark must
    // never open the physical microphone or play a reply through the speakers.
    @ObservationIgnored var benchmarkInput: ((@escaping AudioSampleCollector.Tap) -> Void)?
    @ObservationIgnored var benchmarkMark: ((String) -> Void)?
    var benchmarkVoiceComputeMs: Double? { voice.lastComputeMs }
    var benchmarkPlaybackTime: TimeInterval { player?.currentTime ?? 0 }
    #endif

    @ObservationIgnored var onUtteranceRecorded: ((Data) -> Void)?
    @ObservationIgnored let microphone = LocalSpeech(.microphone)
    @ObservationIgnored private let voice = LocalSpeech(.voice)
    @ObservationIgnored private var player: AVAudioPlayer?
    @ObservationIgnored private var playback: Task<Void, Never>?
    @ObservationIgnored private var sentences: [String] = []
    @ObservationIgnored private var replyFinished = false
    @ObservationIgnored private var systemVoice = false
    @ObservationIgnored private let synthesizer = AVSpeechSynthesizer()
    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private let sampleBuffer = AudioSampleCollector()
    @ObservationIgnored private var spokenSentenceCount = 0
    @ObservationIgnored private var speechStartAt: Date?
    @ObservationIgnored private var lastVoiceAt: Date?
    @ObservationIgnored private var vadTimer: Task<Void, Never>?

    func toggle() {
        if active { stop() } else { start() }
    }

    func start() {
        guard !active else { return }
        lastError = nil
        active = true
        session = UUID()
        let current = session
        Task { [weak self] in
            let allowed = await self?.microphoneAccess() == true
            guard let self, self.active, current == self.session else { return }
            guard allowed else {
                self.lastError = "Allow microphone access for padSync in System Settings → Privacy & Security → Microphone."
                self.stop()
                return
            }
            do { try self.microphone.start() }
            catch {
                self.lastError = error.localizedDescription
                self.stop()
                return
            }
            self.voice.onUnavailable = { [weak self] in self?.systemVoice = true }
            self.systemVoice = (try? self.voice.start()) == nil
            self.beginListening()
        }
    }

    func stop() {
        active = false
        caption = ""
        stopEngine()
        resetTurnSpeech()
        microphone.stop()
        voice.stop()
        phase = .idle
        level = 0
    }

    func speakIncremental(replyText: String, finished: Bool) {
        guard active else { return }
        replyFinished = finished
        let parts = Self.extractSpeakableSentences(replyText, includeTrailing: finished)
        if parts.count > spokenSentenceCount {
            stopEngine()
            phase = .speaking
            sentences.append(contentsOf: parts.dropFirst(spokenSentenceCount))
            spokenSentenceCount = parts.count
        }
        guard playback == nil, phase == .speaking else { return }
        playback = Task { [weak self] in await self?.playSentences() }
    }

    /// Synthesize one sentence ahead, in order. Only reopen the mic when both
    /// the stream and playback are finished, including gaps between deltas.
    private func playSentences() async {
        while !Task.isCancelled {
            // A new delta can arrive during playback. Start preparing it immediately.
            guard !sentences.isEmpty else {
                if !isPlaying { break }
                try? await Task.sleep(for: .milliseconds(15))
                continue
            }
            let text = sentences.removeFirst()
            #if DEBUG
            benchmarkMark?("synthesis")
            #endif
            let data = systemVoice ? nil : try? await voice.synthesize(text)
            await waitForSilence()
            guard !Task.isCancelled else { return }
            caption = text
            let audio = data.flatMap { try? AVAudioPlayer(data: $0) }
            #if DEBUG
            if benchmarkInput != nil { audio?.volume = 0 }
            #endif
            if let audio, audio.play() {
                player = audio
            } else {
                #if DEBUG
                if benchmarkInput != nil {
                    lastError = "Kokoro playback failed"
                    stop()
                    return
                }
                #endif
                systemVoice = true
                let utterance = AVSpeechUtterance(string: text)
                utterance.voice = Self.preferredVoice()
                synthesizer.speak(utterance)
            }
        }
        guard !Task.isCancelled else { return }
        playback = nil
        player = nil
        caption = ""
        if active && replyFinished { beginListening() }
    }

    private var isPlaying: Bool { player?.isPlaying == true || synthesizer.isSpeaking }

    private func waitForSilence() async {
        while !Task.isCancelled && isPlaying {
            try? await Task.sleep(for: .milliseconds(15))
        }
    }

    func resumeListening() {
        guard active, phase != .idle else { return }
        resetTurnSpeech()
        beginListening()
    }

    func resetTurnSpeech() {
        playback?.cancel()
        playback = nil
        player?.stop()
        player = nil
        sentences.removeAll()
        replyFinished = false
        spokenSentenceCount = 0
        if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
    }

    // MARK: - AVAudioEngine + VAD

    private func beginListening() {
        guard active else { return }
        stopEngine()
        caption = ""
        sampleBuffer.reset()
        speechStartAt = nil
        lastVoiceAt = nil
        phase = .listening

        #if DEBUG
        if let benchmarkInput {
            benchmarkInput(sampleBuffer.makeTap())
            startVADLoop()
            return
        }
        #endif
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            lastError = "No microphone input available."
            stop()
            return
        }

        input.installTap(onBus: 0, bufferSize: 1024, format: format, block: sampleBuffer.makeTap())

        do {
            try engine.start()
            self.engine = engine
            startVADLoop()
        } catch {
            lastError = error.localizedDescription
            stop()
        }
    }

    private func stopEngine() {
        vadTimer?.cancel()
        vadTimer = nil
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
        level = 0
    }

    private func startVADLoop() {
        vadTimer?.cancel()
        vadTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(25))
                guard !Task.isCancelled, let self, self.active else { break }
                let rms = self.sampleBuffer.latestRMS()
                let nextLevel = min(1, rms * 14)
                if abs(nextLevel - self.level) > 0.015 || (nextLevel == 0 && self.level != 0) {
                    self.level = nextLevel
                }

                let voiceThreshold: Float = 0.018
                let now = Date.now
                if rms > voiceThreshold {
                    if self.speechStartAt == nil {
                        self.speechStartAt = now
                        self.phase = .recording
                        self.sampleBuffer.beginCapture()
                    }
                    self.lastVoiceAt = now
                } else if let started = self.speechStartAt, let last = self.lastVoiceAt {
                    // Tighter 450 ms trailing silence cuts ~215 ms off every spoken turn while keeping natural pauses.
                    if now.timeIntervalSince(last) >= 0.45 {
                        let duration = last.timeIntervalSince(started)
                        self.speechStartAt = nil
                        self.lastVoiceAt = nil
                        if duration >= 0.18, let wav = self.sampleBuffer.finishWAV() {
                            self.stopEngine()
                            self.phase = .thinking
                            self.spokenSentenceCount = 0
                            self.onUtteranceRecorded?(wav)
                            break
                        } else {
                            self.sampleBuffer.reset()
                            self.phase = .listening
                        }
                    }
                }
            }
        }
    }

    // MARK: - Helpers

    private static var cachedPreferredVoice: AVSpeechSynthesisVoice?
    private static var didResolveVoice = false

    private static func preferredVoice() -> AVSpeechSynthesisVoice? {
        if didResolveVoice { return cachedPreferredVoice }
        didResolveVoice = true
        let voices = AVSpeechSynthesisVoice.speechVoices().filter { $0.language.lowercased().hasPrefix("en") }
        cachedPreferredVoice = voices.first { $0.quality == .premium }
            ?? voices.first { $0.quality == .enhanced }
            ?? AVSpeechSynthesisVoice(language: "en-US")
        return cachedPreferredVoice
    }

    /// Splits streamed markdown into clean speakable sentences (stripping code fences & markdown syntax).
    nonisolated static func extractSpeakableSentences(_ raw: String, includeTrailing: Bool) -> [String] {
        var cleaned = raw
        // Strip fenced code blocks.
        while let start = cleaned.range(of: "```"),
              let end = cleaned.range(of: "```", range: start.upperBound..<cleaned.endIndex) {
            cleaned.replaceSubrange(start.lowerBound..<end.upperBound, with: " ")
        }
        cleaned = cleaned
            .replacingOccurrences(of: "**", with: "")
            .replacingOccurrences(of: "__", with: "")
            .replacingOccurrences(of: "`", with: "")
            .replacingOccurrences(of: "#", with: "")
            .replacingOccurrences(of: "\n", with: " ")

        var sentences: [String] = []
        var buf = ""
        for ch in cleaned {
            buf.append(ch)
            if ch == "." || ch == "!" || ch == "?" {
                let s = buf.trimmingCharacters(in: .whitespacesAndNewlines)
                if s.count >= 4 { sentences.append(s) }
                buf = ""
            }
        }
        if includeTrailing {
            let tail = buf.trimmingCharacters(in: .whitespacesAndNewlines)
            if tail.count >= 2 { sentences.append(tail) }
        }
        return sentences
    }
}

/// Thread-safe PCM sample collector that outputs a standard 16-bit mono WAV blob for bridge ASR.
final class AudioSampleCollector: @unchecked Sendable {
    typealias Tap = @Sendable (AVAudioPCMBuffer, AVAudioTime) -> Void
    private let lock = NSLock()
    private var capturing = false
    private var samples: [Int16] = []
    // Keep the last two tap buffers so level polling cannot clip the first syllable.
    private var previous: [Int16] = []
    private var recent: [Int16] = []
    private var sampleRate: Double = 44100
    private var rms: Float = 0

    // AVAudioEngine invokes the tap on its audio queue. Construct it outside the
    // main actor so Swift never inserts an executor check on the audio thread.
    func makeTap() -> Tap {
        { @Sendable [self] buffer, _ in
            guard let ch = buffer.floatChannelData?[0] else { return }
            let count = Int(buffer.frameLength)
            var sumSq: Float = 0
            for i in 0..<count { sumSq += ch[i] * ch[i] }
            append(samples: ch, count: count, sampleRate: buffer.format.sampleRate,
                   rms: sqrt(sumSq / max(1, Float(count))))
        }
    }

    func reset() {
        lock.lock()
        capturing = false
        previous.removeAll(keepingCapacity: true)
        recent.removeAll(keepingCapacity: true)
        samples.removeAll(keepingCapacity: true)
        rms = 0
        lock.unlock()
    }

    func beginCapture() {
        lock.lock()
        capturing = true
        samples = previous + recent
        lock.unlock()
    }

    func append(samples ptr: UnsafePointer<Float>, count: Int, sampleRate: Double, rms: Float) {
        lock.lock()
        self.rms = rms
        self.sampleRate = sampleRate
        if !capturing {
            swap(&previous, &recent)
            recent.removeAll(keepingCapacity: true)
        }
        if !capturing || samples.count < Int(sampleRate * 60) {
            for i in 0..<count {
                let value = Int16(max(-1, min(1, ptr[i])) * Float(Int16.max))
                if capturing { samples.append(value) } else { recent.append(value) }
            }
        }
        lock.unlock()
    }

    func latestRMS() -> Float {
        lock.lock()
        defer { lock.unlock() }
        return rms
    }

    func finishWAV() -> Data? {
        lock.lock()
        let rawPcm = samples
        let rawRate = max(8000.0, sampleRate)
        capturing = false
        samples.removeAll(keepingCapacity: false)
        lock.unlock()

        guard !rawPcm.isEmpty else { return nil }
        // The local worker accepts 16 kHz mono PCM, including from Bluetooth mics.
        let targetRate: UInt32 = 16000
        let pcm: [Int16]
        let rate: UInt32
        if rawRate != Double(targetRate) {
            let ratio = rawRate / Double(targetRate)
            let outCount = max(1, Int(Double(rawPcm.count) / ratio))
            var resampled: [Int16] = []
            resampled.reserveCapacity(outCount)
            for i in 0..<outCount {
                let start = Int(Double(i) * ratio)
                let end = min(rawPcm.count, max(start + 1, Int(Double(i + 1) * ratio)))
                var sum = 0
                for j in start..<end { sum += Int(rawPcm[j]) }
                resampled.append(Int16(clamping: sum / (end - start)))
            }
            pcm = resampled
            rate = targetRate
        } else {
            pcm = rawPcm
            rate = UInt32(rawRate.rounded())
        }
        let dataBytes = UInt32(pcm.count * 2)
        var out = Data(capacity: 44 + Int(dataBytes))
        func put(_ s: String) { out.append(Data(s.utf8)) }
        func put32(_ v: UInt32) { var le = v.littleEndian; out.append(Data(bytes: &le, count: 4)) }
        func put16(_ v: UInt16) { var le = v.littleEndian; out.append(Data(bytes: &le, count: 2)) }

        put("RIFF"); put32(36 + dataBytes); put("WAVE")
        put("fmt "); put32(16); put16(1); put16(1); put32(rate); put32(rate * 2); put16(2); put16(16)
        put("data"); put32(dataBytes)
        pcm.withUnsafeBytes { out.append(contentsOf: $0) }
        return out
    }
}
