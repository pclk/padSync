import Foundation
import Testing
@testable import PadModel

struct StudySessionTests {
    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("study-session").cases {
            let input = c.input
            switch input["op"]?.string {
            case "remote":
                let rows = (input["rows"]?.array ?? []).map { StudySession.PresenceRow(id: $0["id"]!.string!, notebookId: $0["notebookId"]?.string ?? "", deleted: $0["deleted"]?.bool ?? false, data: $0["data"]!) }
                let got = StudySession.remoteSession(rows, me: input["me"]!.string!, now: input["now"]!.int!) ?? .null
                let diff = jsonDifference(got, c.output)
                #expect(diff == nil, "\(c.name): \(diff ?? "")")
            case "restore":
                let f = input["facts"]!
                let facts = StudySession.SessionFacts(notebookExists: f["notebook"]!.bool!, sections: (f["sections"]?.array ?? []).compactMap(\.string),
                                               chatExists: f["chat"]!.bool!, lectureReachable: f["lecture"]!.bool!)
                let got = StudySession.restore(input["session"]!, facts: facts)
                let diff = jsonDifference(got, c.output["restore"]!)
                #expect(diff == nil, "\(c.name): \(diff ?? "")")
                #expect(StudySession.restoreNotice(got) == c.output["notice"]?.string, "\(c.name) notice")
            case "attempt":
                let a = input["attempt"]!
                let got = StudySession.applyAttempt(input["check"]!, at: a["at"]!.int!, hintsUsed: Int(a["hintsUsed"]!.int!),
                                             revealedBeforeSubmit: a["revealedBeforeSubmit"]!.bool!, solved: a["solved"]!.bool!, note: a["note"]?.string)
                let out: JSONValue = .object(["check": got.check, "next": got.next ?? .null, "reopen": .bool(got.reopen)])
                let diff = jsonDifference(out, c.output)
                #expect(diff == nil, "\(c.name): \(diff ?? "")")
            default:
                Issue.record("unknown op \(c.name)")
            }
        }
    }
}
