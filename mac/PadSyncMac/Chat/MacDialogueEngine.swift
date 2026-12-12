import AVFoundation
import Foundation
import Observation

/// Native macOS spoken dialogue engine using `AVAudioEngine` (low-latency PCM capture + RMS VAD)
/// and `AVSpeechSynthesizer` (sentence-by-sentence streaming TTS), eliminating WebKit `MediaRecorder`,
/// `speechSynthesis`, and autoplay/window-parking quirks.
@MainActor @Observable
final class MacDialogueEngine: NSObject, AVSpeechSynthesizerDelegate {
    enum Phase: String, Sendable {
        case idle
        case listening
        case recording
        case thinking
        case speaking
    }

    private(set) var active = false
    private(set) var phase: Phase = .idle
    private(set) var level: Float = 0
    private(set) var lastError: String?

    @ObservationIgnored var onUtteranceRecorded: ((Data) -> Void)?
    @ObservationIgnored private let synthesizer = AVSpeechSynthesizer()
    @ObservationIgnored private var engine: AVAudioEngine?
    @ObservationIgnored private let sampleBuffer = AudioSampleCollector()
    @ObservationIgnored private var spokenSentenceCount = 0
    @ObservationIgnored private var speechStartAt: Date?
    @ObservationIgnored private var lastVoiceAt: Date?
    @ObservationIgnored private var vadTimer: Task<Void, Never>?

    override init() {
        super.init()
        synthesizer.delegate = self
    }

    func toggle() {
        if active { stop() } else { start() }
    }

    func start() {
        guard !active else { return }
        lastError = nil
        active = true
        beginListening()
    }

    func stop() {
        active = false
        vadTimer?.cancel()
        vadTimer = nil
        stopEngine()
        if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
        phase = .idle
        level = 0
        spokenSentenceCount = 0
    }

    /// Streams newly completed sentences from an assistant reply directly to `AVSpeechSynthesizer`.
    func speakIncremental(replyText: String, finished: Bool) {
        guard active else { return }
        let sentences = Self.extractSpeakableSentences(replyText, includeTrailing: finished)
        guard sentences.count > spokenSentenceCount else { return }

        if phase == .listening || phase == .recording || phase == .thinking {
            stopEngine()
            phase = .speaking
        }
        let voice = Self.preferredVoice()
        for sentence in sentences[spokenSentenceCount...] {
            let utt = AVSpeechUtterance(string: sentence)
            utt.voice = voice
            utt.rate = AVSpeechUtteranceDefaultSpeechRate * 1.04
            synthesizer.speak(utt)
        }
        spokenSentenceCount = sentences.count
    }

    func resetTurnSpeech() {
        spokenSentenceCount = 0
        if synthesizer.isSpeaking { synthesizer.stopSpeaking(at: .immediate) }
    }

    // MARK: - AVAudioEngine + VAD

    private func beginListening() {
        guard active else { return }
        stopEngine()
        sampleBuffer.reset()
        speechStartAt = nil
        lastVoiceAt = nil
        phase = .listening

        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            lastError = "No microphone input available."
            active = false
            phase = .idle
            return
        }

        let collector = sampleBuffer
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in
            guard let ch = buffer.floatChannelData?[0] else { return }
            let count = Int(buffer.frameLength)
            var sumSq: Float = 0
            for i in 0..<count { sumSq += ch[i] * ch[i] }
            let rms = sqrt(sumSq / max(1, Float(count)))
            collector.append(samples: ch, count: count, sampleRate: format.sampleRate, rms: rms)
        }

        do {
            try engine.start()
            self.engine = engine
            startVADLoop()
        } catch {
            lastError = error.localizedDescription
            active = false
            phase = .idle
        }
    }

    private func stopEngine() {
        engine?.inputNode.removeTap(onBus: 0)
        engine?.stop()
        engine = nil
        level = 0
    }

    private func startVADLoop() {
        vadTimer?.cancel()
        vadTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(60))
                guard let self, self.active else { break }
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
                    // End utterance after 1.0 s of silence (if at least 0.35 s of speech was captured).
                    if now.timeIntervalSince(last) >= 1.0 {
                        let duration = last.timeIntervalSince(started)
                        self.speechStartAt = nil
                        self.lastVoiceAt = nil
                        if duration >= 0.35, let wav = self.sampleBuffer.finishWAV() {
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

    // MARK: - AVSpeechSynthesizerDelegate

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        Task { @MainActor [weak self] in
            guard let self, self.active else { return }
            if !self.synthesizer.isSpeaking {
                self.beginListening()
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
private final class AudioSampleCollector: @unchecked Sendable {
    private let lock = NSLock()
    private var capturing = false
    private var samples: [Int16] = []
    private var sampleRate: Double = 44100
    private var rms: Float = 0

    func reset() {
        lock.lock()
        capturing = false
        samples.removeAll(keepingCapacity: true)
        rms = 0
        lock.unlock()
    }

    func beginCapture() {
        lock.lock()
        capturing = true
        samples.removeAll(keepingCapacity: true)
        lock.unlock()
    }

    func append(samples ptr: UnsafePointer<Float>, count: Int, sampleRate: Double, rms: Float) {
        lock.lock()
        self.rms = rms
        self.sampleRate = sampleRate
        if capturing && self.samples.count < Int(sampleRate * 60) {
            self.samples.reserveCapacity(self.samples.count + count)
            for i in 0..<count {
                let clamped = max(-1.0, min(1.0, ptr[i]))
                self.samples.append(Int16(clamped * Float(Int16.max)))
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
        // Downsample to 16 kHz mono PCM so uploads are 3x smaller and bridge/transcribe.py
        // reads the WAV directly without spawning an ffmpeg subprocess.
        let targetRate: UInt32 = 16000
        let pcm: [Int16]
        let rate: UInt32
        if rawRate > 16500 {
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
