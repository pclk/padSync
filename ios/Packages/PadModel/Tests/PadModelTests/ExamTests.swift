import Foundation
import Testing
@testable import PadModel

struct ExamTests {
    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("exam").cases {
            let input = c.input
            switch input["op"]?.string {
            case "clock":
                let e = input["exam"]!, now = input["now"]!.int!
                #expect(Exam.remainingMs(e, now: now).map { JSONValue.int($0) } ?? .null == c.output["remaining"], "\(c.name) remaining")
                #expect(Exam.isActiveTimed(e) == c.output["active"]?.bool, "\(c.name) active")
                #expect(Exam.canRevealFeedback(e) == c.output["reveal"]?.bool, "\(c.name) reveal")
            case "summary":
                let grades = (input["grades"]?.array ?? []).map { (sectionId: $0["sectionId"]!.string!, awarded: $0["awarded"]!.double!) }
                let labels = (input["labels"]?.object ?? [:]).compactMapValues(\.string)
                let refs = (input["refs"]?.object ?? [:]).mapValues { (notebookId: $0["notebookId"]!.string!, sectionId: $0["sectionId"]!.string!) }
                let got = Exam.summary(input["exam"]!, grades: grades, labels: labels, misconceived: Set((input["misconceived"]?.array ?? []).compactMap(\.string)), refs: refs)
                let d = jsonDifference(got, c.output)
                #expect(d == nil, "\(c.name): \(d ?? "")")
            default:
                Issue.record("unknown op \(c.name)")
            }
        }
    }

    @Test func thePolicyLocksEverythingWhileATimedPaperRuns() {
        let active: JSONValue = .object(["mode": "timed-mock", "startedAt": 1, "durationMinutes": 60, "courseId": "c", "questions": .array([])])
        for a in Exam.Action.allCases { #expect(Exam.refusal(a, exam: active) != nil, "\(a)") }
        let notSubmitted: JSONValue = .object(["mode": "timed-mock", "courseId": "c", "questions": .array([])])
        #expect(Exam.refusal(.solution, exam: notSubmitted) != nil && Exam.refusal(.prompt, exam: notSubmitted) == nil)
        #expect(Exam.refusal(.solution, exam: nil) == nil)
    }
}
