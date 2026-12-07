import Foundation
import Testing
@testable import PadModel

struct FSRSTests {
    /// Every step of every recorded history: the four previews match the TypeScript's, starting
    /// from the TypeScript's own state each time (so a difference shows at the step it happens).
    @Test func matchesTheTypeScriptStepByStep() throws {
        let golden = try GoldenFamily.load("fsrs")
        var checked = 0
        for c in golden.cases {
            let fsrs = FSRS(retention: try #require(c.input["retention"]?.jsNumber))
            var state: CardSchedule?
            for (i, (step, expected)) in zip(try #require(c.input["steps"]?.array), try #require(c.output.array)).enumerated() {
                let now = try #require(step["now"]?.int)
                let preview = try fsrs.preview(state, now: now)
                for g in Grade.allCases {
                    let want = try #require(expected["\(g.rawValue)"])
                    let got = try #require(preview[g]).json
                    if let d = jsonDifference(got, want) { Issue.record("\(c.name) step \(i) grade \(g): \(d)") }
                    // Due dates are whole milliseconds: exact, not within a tolerance.
                    #expect(got["due"] == want["due"], "\(c.name) step \(i) grade \(g): due")
                    checked += 1
                }
                let rating = step["rating"]?.int ?? 0
                state = CardSchedule(json: try #require(expected["\(rating)"]))
            }
        }
        #expect(checked > 2000)
    }

    /// Whole histories run on the Swift side alone end where the TypeScript's did.
    @Test func matchesTheTypeScriptOverWholeHistories() throws {
        for c in try GoldenFamily.load("fsrs").cases {
            let fsrs = FSRS(retention: try #require(c.input["retention"]?.jsNumber))
            var state: CardSchedule?
            let steps = try #require(c.input["steps"]?.array)
            for step in steps {
                let grade = try #require(Grade(rawValue: Int(step["rating"]?.int ?? 0)))
                state = try fsrs.review(state, grade: grade, now: step["now"]?.int ?? 0)
            }
            let lastRating = steps.last?["rating"]?.int ?? 0
            let last = try #require(c.output.array?.last?["\(lastRating)"])
            #expect(jsonDifference(try #require(state).json, last) == nil, "\(c.name)")
        }
    }

    @Test func jsRoundRoundsHalvesUp() {
        #expect(jsRound(2.5) == 3)
        #expect(jsRound(-2.5) == -2)
        #expect(jsRound(-2.6) == -3)
        #expect(jsRound(0.49999999999999994) == 0)
    }

    @Test func refusesBrokenRows() throws {
        let fsrs = FSRS()
        let learned = CardSchedule(due: 1_000, lastAt: 1_000, firstAt: 1_000, reps: 2, lapses: 0,
                                   fsrs: ["stability": .double(3), "stabilityFast": .int(0), "difficulty": .double(5), "state": .int(2),
                                          "scheduleStatus": .string("review"), "reps": .int(2), "lapses": .int(0), "learningStep": .int(0),
                                          "scheduledDays": .int(3)])
        #expect(throws: FSRSError.self) { try fsrs.review(learned, grade: .good, now: 100_000_000) }
        // Answered before its last review (another device's clock ahead): refused, not mis-scheduled.
        var fine = learned
        fine.fsrs["stabilityFast"] = .double(2)
        #expect(throws: FSRSError.negativeElapsed) { try fsrs.review(fine, grade: .good, now: 10) }
    }
}
