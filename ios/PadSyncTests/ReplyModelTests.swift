import Foundation
import Testing
@testable import padSync

/// The reply viewer's streaming (Chat/ReplyViewer.swift, plan 8.2): a full fetch first, then
/// polls from the cursor; deltas extend the answer; a delta that can't apply fetches the whole
/// thread again.
@MainActor
struct ReplyModelTests {
    final class Server: @unchecked Sendable {
        var responses: [JSONValue] = []
        var requests: [String] = []
        func send(_ req: URLRequest) async throws -> (Data, Int) {
            requests.append(req.url?.absoluteString ?? "")
            return (responses.isEmpty ? Data(#"{"turns":[]}"#.utf8) : responses.removeFirst().serialized(), 200)
        }
    }

    private func turn(_ output: String, offset: Int = 0, rev: Int, status: String = "running", outputRev: Int = 0) -> JSONValue {
        .object(["jobId": .string("j"), "turn": .int(2), "question": .string("Hint"), "status": .string(status), "output": .string(output),
                 "outputOffset": .int(Int64(offset)), "rev": .int(Int64(rev)), "outputRev": .int(Int64(outputRev)), "updatedAt": .string("2026-12-07T00:00:0\(rev).000Z")])
    }

    @Test func streamsFromTheCursorAndRefetchesWhatItCantApply() async {
        let server = Server()
        var client = ChatClient()
        client.transport = server.send
        let reply = ReplyModel(threadId: "t1", turn: 2, label: "Hint", client: client)
        server.responses = [.object(["turns": .array([turn("Think 👩‍🔬", rev: 1)]), "rev": .int(1), "bridgeSeenAt": .string(ISO8601DateFormatter().string(from: .now))])]
        await reply.fetch()
        #expect(reply.turn?["output"]?.string == "Think 👩‍🔬" && reply.running && !reply.bridgeAsleep)
        #expect(server.requests.last?.hasSuffix("/api/chat/threads/t1") == true)
        // A delta from the 9 code points this device has (👩‍🔬 is three).
        server.responses = [.object(["turns": .array([turn(" more", offset: 9, rev: 2)]), "rev": .int(2)])]
        await reply.fetch()
        #expect(reply.turn?["output"]?.string == "Think 👩‍🔬 more")
        #expect(server.requests.last?.contains("sinceRev=1") == true && server.requests.last?.contains("from=2:9:0:0:0") == true)
        // Cut from another revision of the answer: the whole thread again.
        server.responses = [.object(["turns": .array([turn("x", offset: 12, rev: 3, outputRev: 1)]), "rev": .int(3)]),
                            .object(["turns": .array([turn("Rewritten.", rev: 3, status: "done", outputRev: 1)]), "rev": .int(3)])]
        await reply.fetch()
        #expect(reply.turn?["output"]?.string == "Rewritten." && reply.status == "done" && reply.summary == "Hint: answer ready")
        #expect(server.requests.last?.hasSuffix("/api/chat/threads/t1") == true)
    }
}

/// A reply's `[cite:id]` tokens become links the citation viewer opens (CitationViewer.linked).
@MainActor
struct CitationLinkTests {
    @Test func tokensWithAnAnchorBecomeLinks() {
        let (text, anchors) = Citations.split("Reflexive [cite:c1], see also [cite:c9].\n```padsync-citations\n{\"c1\":{\"kind\":\"slide\",\"label\":\"Lecture [5], slide 4\",\"slide\":4}}\n```")
        #expect(CitationViewer.linked(text, anchors: anchors) == "Reflexive [Lecture (5), slide 4](padsync-cite:c1), see also [cite:c9].")
        #expect(CitationViewer.linked("No anchors [cite:c1]", anchors: [:]) == "No anchors [cite:c1]")
    }
}
