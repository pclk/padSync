import AVFoundation
import Foundation
import Testing
@testable import padSync

/// FT-009: the native voice recorder and the retell prompt.
@MainActor
struct VoiceRetellTests {
    @Test func retellSendsTheSectionWithItsVoice() {
        let retell = ChatPrompt.reading.first { $0.id == "r-retell" }
        #expect(retell?.context == .section)
        #expect(retell?.voice == true)
    }

    @Test func anInterruptionWithNothingRecordingDoesNothing() {
        let recorder = VoiceRecorder()
        var told = 0
        recorder.onInterrupted = { told += 1 }
        recorder.interrupted(.began)
        recorder.interrupted(.ended)
        recorder.interrupted(nil)
        #expect(told == 0)
        #expect(!recorder.isRecording)
    }

    /// A real recording, interrupted the way a call interrupts it. Needs the microphone granted to
    /// the test host on the simulator (`xcrun simctl privacy <udid> grant microphone <bundle id>`),
    /// else it is skipped.
    @Test(.enabled(if: AVAudioApplication.shared.recordPermission == .granted))
    func anInterruptionStopsARecordingAndReleasesTheMicrophone() async throws {
        let recorder = VoiceRecorder()
        var told = 0
        recorder.onInterrupted = { told += 1 }
        try await recorder.start()
        #expect(recorder.isRecording)
        NotificationCenter.default.post(name: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance(),
                                        userInfo: [AVAudioSessionInterruptionTypeKey: AVAudioSession.InterruptionType.began.rawValue])
        for _ in 0..<50 where told == 0 { try await Task.sleep(for: .milliseconds(20)) }
        #expect(told == 1)
        #expect(!recorder.isRecording)
        #expect(recorder.finish() == nil, "nothing is left to send")
    }
}
