import Foundation
import Testing
@testable import padSync

struct MacChatTests {
    private let minute: Double = 60_000
    private let now: Double = 1_800_000_000_000

    private func focus(_ device: String, at: Double, notebook: String = "n", deleted: Bool = false) -> Entity {
        Entity(id: "chatfocus-\(device)", kind: .presence, notebookId: notebook, parentId: "",
               data: .object(["device": .string(device), "deviceKind": .string("chat"), "chatThreadId": .string("t"), "at": .double(at)]),
               hlc: "", deleted: deleted, dirty: false)
    }

    @Test func aFocusRepublishedWithinTheLastRoundCountsAsOpen() {
        let rows = [focus("mac", at: now - 7 * minute), focus("old", at: now - 11 * minute)]
        #expect(MacChat.openFocus(rows, notebookId: "n", device: "ipad", now: now)?.device == "mac")
    }

    @Test func staleOtherNotebookDeletedOrOwnFocusIsNotOpen() {
        let rows = [focus("old", at: now - 11 * minute), focus("elsewhere", at: now, notebook: "m"),
                    focus("gone", at: now, deleted: true), focus("ipad", at: now)]
        #expect(MacChat.openFocus(rows, notebookId: "n", device: "ipad", now: now) == nil)
    }

    @Test func theFreshestFocusWins() {
        let rows = [focus("a", at: now - 8 * minute), focus("b", at: now - minute)]
        #expect(MacChat.openFocus(rows, notebookId: "n", device: "ipad", now: now)?.device == "b")
    }

    @Test func theReceiptSaysWhereTheReplyIs() {
        #expect(MacChat.receipt("Explain", macOpen: true) == "Sent to your Mac · Explain")
        #expect(MacChat.receipt("Explain", macOpen: false) == "Sent to the notebook’s chat · no Mac has it open")
    }

    @Test func dialogueSaysWhoIsListening() {
        #expect(MacChat.dialogueOn(macOpen: false).contains("no Mac"))
        #expect(MacChat.dialogueWaiting(macOpen: false).hasPrefix("Nothing is listening"))
        #expect(MacChat.phaseLabel("listening", isMac: true) == "The Mac is listening…")
        #expect(MacChat.phaseLabel("hearing", isMac: false) == "Another device is hearing you…")
        #expect(MacChat.phaseLabel("speaking", isMac: true) == "Speaking…")
    }

    /// The karaoke subtitles time words as the web's do (wordStarts in tests/dialogue.test.ts).
    @MainActor @Test func subtitleWordsAreTimedLikeTheWebs() {
        let words = DialogueSubtitleView.wordStarts("Yes, that works. Now  try three.")
        #expect(words.count == 6)
        #expect(words[0].at == 0)
        #expect(abs(words[1].at - 9.0 / 53) < 1e-9)
        #expect(abs(words[3].at - 29.0 / 53) < 1e-9)
        #expect(DialogueSubtitleView.wordStarts("").isEmpty)
    }
}

/// The note after a prompt is sent names the chat it went to (L-044), cut to one short line (L-048).
struct SentReceiptTests {
    @Test func namesTheChat() {
        #expect(MacChat.receipt("Hint", macOpen: true, chat: "Week 5 relations") == "Sent to your Mac · Week 5 relations")
        #expect(MacChat.receipt("Hint", macOpen: true) == "Sent to your Mac · Hint")
        #expect(MacChat.receipt("Hint", macOpen: false, chat: "Week 5") == "Sent to “Week 5” · no Mac has it open")
    }

    @Test func shortensLongNames() {
        let long = "Equivalence relations and partitions, worked examples"
        let s = MacChat.short(long)
        #expect(s.count == 28 && s.hasSuffix("…"))
        #expect(MacChat.short("First line\nsecond") == "First line")
    }
}
