import SwiftUI
import XCTest
@testable import padSync

final class CourseModelTests: XCTestCase {
    typealias Model = MacWorkflowData.Model
    let planner = MacWorkflowData.Role(id: "planner", label: "Orchestrator (concepts and plans)", provider: "codex",
                                       model: "gpt-6.3-astra", name: "GPT-6.3 Astra", effort: "high")
    let work = Model(id: "codex:codex_work:gpt-6.3-astra", label: "GPT-6.3 Astra (Work)", name: "GPT-6.3 Astra",
                     account: "Work", quota: "92% left · Weekly", effortOptions: ["low", "medium", "high", "xhigh", "max", "ultra"])

    func testAutomaticTaskAndExplicitModelDefaultEffort() throws {
        var draft = CourseModelReview.Selection()
        var choice = draft.choice(for: planner)
        XCTAssertEqual(choice.resolved(in: [work], role: planner)?.id, work.id)
        XCTAssertEqual(choice.level(for: planner), "high")
        choice.effort = ""
        draft.set(choice, for: planner)
        draft.set(.init(model: work.id, effort: "medium"), for: nil)
        XCTAssertEqual(draft.choice(for: planner).level(for: planner), "")
        let data = try JSONSerialization.data(withJSONObject: draft.edit()["selection"] as Any)
        let saved = try JSONDecoder().decode(CourseModelReview.Selection.self, from: data)
        XCTAssertEqual(saved.roles[planner.id]?.effort, "")
        XCTAssertEqual(saved.base.effort, "medium")
    }

    func testSelectingFallbackAsDefaultPreservesOtherAccountsAndTaskOverrides() {
        var draft = CourseModelReview.Selection()
        draft.fallbacks = [.init(model: "codex:personal:gpt-6.3-astra"), .init(model: work.id)]
        draft.set(.init(model: "claude:claude:opus", effort: "low"), for: planner)
        draft.set(.init(model: work.id, effort: "high"), for: nil)
        XCTAssertEqual(draft.fallbacks.map(\.model), ["codex:personal:gpt-6.3-astra"])
        XCTAssertEqual(draft.choice(for: planner).model, "claude:claude:opus")
        XCTAssertTrue(work.matches("WORK astra"))
        XCTAssertFalse(work.matches("personal astra"))
    }
}
