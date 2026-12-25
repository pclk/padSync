import GRDB
import SwiftUI

/// A problem page's controls over its top right (FT-035, FT-027, `SolutionReveal` and `PageChecks`
/// in src/components): Reveal solution (gated by the exam policy, and on a "try it first" page
/// until something is written), Compare with an earlier correction, and on a delayed check's page,
/// recording how the attempt went. Cards float over the page; nothing here moves it or its ink,
/// and revealing is never saved.
struct SolutionOverlay: View {
    let section: Entity
    /// Whether anything is written on the page yet (ink or a note).
    let attempted: () -> Bool
    /// Why an action isn't allowed now (the exam policy), or nil.
    let refusal: (Exam.Action) -> String?
    let database: AppDatabase
    var onSize: (CGSize) -> Void = { _ in }

    @State private var open: Card?
    @State private var confirm = false
    @State private var peeked = false
    @State private var refused = ""

    enum Card { case solution, prior }

    var body: some View {
        let d = section.data
        let solution = d["solution"]?.string
        let prior = d["priorCorrection"].flatMap { $0 == .null ? nil : $0 }
        VStack(alignment: .trailing, spacing: 8) {
            HStack(spacing: 6) {
                if let prior, prior["cropSrc"]?.string != nil || prior["note"]?.string != nil {
                    pill(open == .prior ? "Hide earlier correction" : "Compare with earlier correction") { ask(.prior) }
                        .accessibilityIdentifier("section-prior-reveal")
                }
                if let solution {
                    if solution.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        Text("No solution paired").font(.caption).foregroundStyle(.secondary)
                            .padding(.horizontal, 10).padding(.vertical, 5).background(.background.opacity(0.9), in: .rect(cornerRadius: 8))
                    } else {
                        pill(open == .solution ? "Hide solution" : "Reveal solution") { ask(.solution) }
                            .accessibilityIdentifier("section-solution-reveal")
                    }
                }
            }
            if !refused.isEmpty {
                Text(refused).font(.caption).padding(8).background(.background.opacity(0.95), in: .rect(cornerRadius: 8)).shadow(radius: 2)
            }
            if confirm {
                HStack(spacing: 6) {
                    Text("Try it first: write your attempt on the page.").font(.caption)
                    Button("OK") { confirm = false }.font(.caption.weight(.medium))
                    Button("Reveal anyway") { confirm = false; open = .solution; peeked = true }.font(.caption.weight(.medium))
                }
                .padding(8).background(.background.opacity(0.95), in: .rect(cornerRadius: 8)).shadow(radius: 2)
                .accessibilityIdentifier("section-reveal-gate")
            }
            if open == .solution, let solution {
                ScrollView { RichText(markdown: solution, fontSize: 15).padding(12) }
                    .frame(width: 380).frame(maxHeight: 480).fixedSize(horizontal: false, vertical: true)
                    .background(.background.opacity(0.96), in: .rect(cornerRadius: 12))
                    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.secondary.opacity(0.25)))
                    .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
                    .accessibilityIdentifier("section-solution")
            }
            if open == .prior, let prior {
                VStack(alignment: .leading, spacing: 8) {
                    if let crop = prior["cropSrc"]?.string, let image = DataURL.image(crop) {
                        Image(uiImage: image).resizable().scaledToFit().clipShape(.rect(cornerRadius: 6)).accessibilityLabel("Your earlier working")
                    }
                    if let note = prior["note"]?.string { Text(note).font(.callout) }
                    if let ref = prior["sectionRef"], let nb = ref["notebookId"]?.string, let s = ref["sectionId"]?.string {
                        Button("Open the page it came from") { CitationViewer.openPage(nb, s) }.font(.caption)
                    }
                }
                .padding(12).frame(width: 420)
                .background(.background.opacity(0.96), in: .rect(cornerRadius: 12))
                .shadow(color: .black.opacity(0.12), radius: 10, y: 4)
            }
            if let followUp = d["followUp"], followUp != .null {
                FollowUpRecord(followUp: followUp, revealedBeforeSubmit: peeked, database: database)
            }
        }
        .environment(\.colorScheme, .light)
        .fixedSize()
        .onGeometryChange(for: CGSize.self) { $0.size } action: { onSize($0) }
    }

    private func pill(_ title: String, action: @escaping () -> Void) -> some View {
        Button(title, action: action)
            .font(.caption.weight(.medium))
            .foregroundStyle(Color(red: 0.57, green: 0.25, blue: 0.05))
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background(Color(red: 1, green: 0.98, blue: 0.92).opacity(0.95), in: .rect(cornerRadius: 8))
            .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.orange.opacity(0.35)))
    }

    private func ask(_ what: Card) {
        refused = ""
        if open == what { open = nil; return }
        if what == .solution, let why = refusal(.solution) { refused = why; return }
        let gated = section.data["revealAfterAttempt"]?.bool == true
        if what == .solution && gated && !attempted() && !confirm { confirm = true; return }
        confirm = false
        open = what
        if what == .solution { peeked = true }
    }
}

/// On a delayed check's page (FT-027): how the attempt went, recorded on the concept's study row
/// as recordFollowUpAttempt does.
struct FollowUpRecord: View {
    let followUp: JSONValue
    let revealedBeforeSubmit: Bool
    let database: AppDatabase
    @State private var hint = false
    @State private var done = ""

    var body: some View {
        if !done.isEmpty {
            Text(done).font(.caption).padding(8).background(.background.opacity(0.95), in: .rect(cornerRadius: 8)).shadow(radius: 2)
                .accessibilityIdentifier("follow-up-recorded")
        } else {
            VStack(alignment: .leading, spacing: 6) {
                Toggle("I used a hint", isOn: $hint).font(.caption).toggleStyle(.switch).fixedSize()
                HStack {
                    Button("I solved it") { record(true) }.buttonStyle(.bordered)
                    Button("I didn’t") { record(false) }
                }
                .font(.caption)
            }
            .padding(8).background(.background.opacity(0.95), in: .rect(cornerRadius: 8)).shadow(radius: 2)
        }
    }

    private func record(_ solved: Bool) {
        let outcome = FollowUps.record(database: database, courseId: followUp["courseId"]?.string ?? "", concept: followUp["concept"]?.string ?? "",
                                       checkId: followUp["checkId"]?.string ?? "", solved: solved, hintsUsed: hint ? 1 : 0, revealedBeforeSubmit: revealedBeforeSubmit)
        done = switch outcome {
        case nil: "This check is already over: nothing was recorded."
        case "passed"?: "Solved on your own: one more check in two weeks."
        case "assisted"?: "Solved with help: another fresh problem in three days."
        default: "Not yet: the misconception is open again on your study record."
        }
    }
}

/// `recordFollowUpAttempt` (src/lib/follow-ups.ts) with `saveStudy`'s reconcile for a reopened gap.
enum FollowUps {
    /// `studyId`: cut to 100 UTF-16 units, as `.slice(0, 100)`.
    static func studyId(_ courseId: String, _ concept: String) -> String { String(decoding: Array("study-\(courseId)-\(concept)".utf16.prefix(100)), as: UTF16.self) }

    /// Whether a check still waits for its attempt: a recorded or dismissed one is over.
    static func isActive(_ check: JSONValue?) -> Bool { ["scheduled", "ready"].contains(check?["status"]?.string ?? "") }

    /// Returns the check's outcome (passed, assisted, failed), or nil when the check is over (its page
    /// opened again after it was recorded) or gone.
    @discardableResult
    static func record(database: AppDatabase, courseId: String, concept: String, checkId: String, solved: Bool, hintsUsed: Int, revealedBeforeSubmit: Bool,
                       now: Int64 = Int64(Date.now.timeIntervalSince1970 * 1000)) -> String? {
        guard var row = try? database.writer.read({ try Entity.filter(key: studyId(courseId, concept)).fetchOne($0) }), !row.deleted,
              case .object(var d) = row.data else { return nil }
        var checks = d["followUps"]?.array ?? []
        guard let i = checks.firstIndex(where: { $0["id"]?.string == checkId }) else { return nil }
        let c = checks[i]
        guard isActive(c) else { return nil }
        let r = StudySession.applyAttempt(c, at: now, hintsUsed: hintsUsed, revealedBeforeSubmit: revealedBeforeSubmit, solved: solved, note: nil)
        checks[i] = r.check
        if let next = r.next { checks.append(next) }
        if r.reopen, let gapId = c["gapId"]?.string {
            d["gaps"] = .array((d["gaps"]?.array ?? []).map { g in
                guard g["id"]?.string == gapId, case .object(var o) = g else { return g }
                let wasClosed = o["closedAt"] != nil && o["closedAt"] != .null
                o["closedAt"] = nil
                // reconcileFollowUps: a misconception reopened has its active checks dismissed.
                if wasClosed, o["misconception"]?.bool == true {
                    checks = checks.map { x in
                        guard x["gapId"]?.string == gapId, isActive(x) else { return x }
                        var x = x
                        x["status"] = .string("dismissed")
                        return x
                    }
                }
                return .object(o)
            })
        }
        d["followUps"] = .array(Array(checks.suffix(40)))
        d["updatedAt"] = .int(now)
        row.data = .object(d)
        guard (try? database.save([row])) != nil else { return nil }
        let last = r.check["attempts"]?.array?.last
        try? database.log(PadEvent(id: newId(), notebookId: courseId, sectionId: nil, type: "follow_up_attempt", t: now, device: database.device,
                                   data: .object(["concept": .string(concept), "check": .string(checkId), "outcome": r.check["status"] ?? .null,
                                                  "independent": last?["independent"] ?? .bool(false)]), synced: false))
        return r.check["status"]?.string
    }
}
