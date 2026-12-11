import Foundation
import Testing
@testable import PadModel

struct TodayTests {
    private let zone = TimeZone(identifier: "Asia/Singapore")!

    @Test func matchesTheTypeScript() throws {
        for c in try GoldenFamily.load("today").cases {
            let input = c.input
            switch input["op"]?.string {
            case "plan":
                let now = input["now"]!.int!
                let courses = (input["courses"]?.array ?? []).map { DailyInputs.Course(id: $0["id"]!.string!, deleted: $0["deleted"]?.bool ?? false, data: $0["data"]!) }
                let notebooks = (input["notebooks"]?.object ?? [:]).mapValues { ($0.array ?? []).compactMap { $0["id"]?.string } }
                let study = (input["study"]?.object ?? [:]).mapValues { ($0.array ?? []).map { DailyInputs.Study(id: $0["id"]!.string!, deleted: $0["deleted"]?.bool ?? false, data: $0["data"]!) } }
                let sections = (input["conceptSections"]?.object ?? [:]).mapValues { ($0.array ?? []).map { (id: $0["id"]!.string!, concept: $0["concept"]!.string!) } }
                let cards = (input["cards"]?.array ?? []).filter { $0["deleted"]?.bool != true }
                    .map { ReviewCard(id: $0["id"]!.string!, notebookId: $0["notebookId"]!.string!, sectionId: "", data: $0["data"]!) }
                let states = (input["states"]?.object ?? [:]).compactMapValues(CardSchedule.init(json:))
                let recall = (input["recall"]?.object ?? [:]).mapValues { ($0.object ?? [:]).compactMapValues(\.jsNumber) }
                let got = Today.plan(DailyInputs(courses: courses, notebooks: notebooks, study: study, conceptSections: sections, cards: cards, states: states, recall: recall),
                                     now: now, newPerDay: Int(input["newPerDay"]!.int!), zone: zone)
                let diff = jsonDifference(.array(got.map(\.json)), c.output["activities"]!)
                #expect(diff == nil, "\(c.name): \(diff ?? "")")
                // The tutoring fixture's schedules, (kind, concept) in order, exactly as the web's.
                if let schedule = c.output["schedule"] {
                    let mine: JSONValue = .array(got.map { .array([$0.json["kind"] ?? .null, $0.json["conceptId"] ?? .null]) })
                    #expect(mine.serialized() == schedule.serialized(), "\(c.name) schedule")
                }
                let saved = input["saved"].flatMap { $0 == .null ? nil : $0 }
                let plan = Today.merge(got, saved: saved, now: now, zone: zone)
                let planDiff = jsonDifference(plan, c.output["plan"]!)
                #expect(planDiff == nil, "\(c.name) plan: \(planDiff ?? "")")
            case "dateKey":
                #expect(Today.dateKey(input["now"]!.int!, zone: zone) == c.output.string, "\(c.name)")
            case "remote":
                let rows = (input["rows"]?.array ?? []).map { Today.PresenceRow(id: $0["id"]!.string!, notebookId: $0["notebookId"]?.string ?? "", deleted: $0["deleted"]?.bool ?? false, data: $0["data"]!) }
                let got = Today.remoteSession(rows, me: input["me"]!.string!, now: input["now"]!.int!) ?? .null
                let diff = jsonDifference(got, c.output)
                #expect(diff == nil, "\(c.name): \(diff ?? "")")
            case "restore":
                let f = input["facts"]!
                let facts = Today.SessionFacts(notebookExists: f["notebook"]!.bool!, sections: (f["sections"]?.array ?? []).compactMap(\.string),
                                               chatExists: f["chat"]!.bool!, lectureReachable: f["lecture"]!.bool!)
                let got = Today.restore(input["session"]!, facts: facts)
                let diff = jsonDifference(got, c.output["restore"]!)
                #expect(diff == nil, "\(c.name): \(diff ?? "")")
                #expect(Today.restoreNotice(got) == c.output["notice"]?.string, "\(c.name) notice")
            case "attempt":
                let a = input["attempt"]!
                let got = Today.applyAttempt(input["check"]!, at: a["at"]!.int!, hintsUsed: Int(a["hintsUsed"]!.int!),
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
