import SwiftUI

/// The two planning actions use different sources. Neither submits a page-writing job.
struct MacTopicActions: View {
    let data: MaterialsReview
    let week: Int?
    let send: (String, [String: Any]) -> Void
    @State private var choice: Choice?
    @State private var pickedWeek: Int?

    private enum Choice: String, Identifiable {
        case week, course
        var id: String { rawValue }
    }

    private var weeks: [Int] { (data.topicWeeks ?? data.weeks).filter { $0 > 0 } }
    private var courseTitle: String { data.topics == 0 ? "Propose concepts" : "Look for new concepts" }
    private func weekTitle(_ n: Int) -> String {
        "Work out Week \(n) topics" + (data.weeks.contains(n) ? " again" : "")
    }
    private func estimate(_ n: Int?) -> MaterialsReview.TopicEstimate? {
        guard let n else { return data.courseProposal }
        return data.weekProposals?.first { $0.week == n }
    }

    private func price(_ n: Int?) -> MacWeekPrice {
        let input = estimate(n)
        if input?.eligible == 0 {
            return .init(label: "No eligible files", detail: n == nil
                ? "Scan a syllabus, slides or problem sheets first." : "Assign slides or notes to this week first.")
        }
        let reason = n == nil
            ? "Usage depends on the syllabus and samples from course files."
            : "Usage depends on slide text. Gaps in coverage can trigger a second AI check."
        if let used = input?.previous {
            return .init(label: "Est. \(used.total) tokens",
                         detail: "Last matching proposal · \(used.breakdown). \(reason)")
        }
        return .init(label: "Tokens vary by file", detail: "No matching usage report yet. \(reason)")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            if week == nil {
                Text("Topics and concepts").font(Pad.font(17, .semibold))
                Text("\(plural(data.topics, "approved topic")) in this course").font(Pad.sm).foregroundStyle(Pad.textMuted)
            }
            if let week, data.orchestration?.pending == nil {
                MacWeekAction(title: weekTitle(week), icon: "list.number",
                              summary: "Use Week \(week) files to plan the topics in teaching order. Review slide coverage before approving.",
                              price: price(week)) { pickedWeek = week; choice = .week }
                Divider().padding(.leading, 34)
            }
            MacWeekAction(title: courseTitle, icon: "point.3.connected.trianglepath.dotted",
                          summary: data.topics == 0
                            ? "Use the syllabus and course files to suggest a first set of topics."
                            : "Find gaps across the whole course. Pick what to add and keep your approved topics.",
                          price: price(nil)) { choice = .course }
            if week == nil && !weeks.isEmpty && data.orchestration?.pending == nil {
                Button("Work out a week’s topics…") {
                    pickedWeek = weeks.first { estimate($0)?.eligible != 0 } ?? weeks.first
                    choice = .week
                }.buttonStyle(PadRowStyle(link: true))
            }
        }
        .padSheet(item: $choice) { item in
            let n = item == .week ? pickedWeek : nil
            let input = estimate(n)
            let cost = price(n)
            VStack(alignment: .leading, spacing: 16) {
                Text(n.map(weekTitle) ?? courseTitle).font(Pad.font(20, .semibold))
                if item == .week && week == nil {
                    PadSelect(selection: $pickedWeek, options: weeks.map { (Optional($0), "Week \($0)") }, expands: true)
                }
                Text(n == nil
                     ? "AI reads the syllabus and samples course files across all weeks, regardless of the files selected here. You choose which suggestions to add."
                     : "AI samples the start of each slide in the week’s assigned files, including files you haven’t selected. You can review how the new topics replace the old ones.")
                    .foregroundStyle(Pad.textBody)
                if let input {
                    Label(plural(input.eligible, "eligible file"), systemImage: "doc.on.doc").font(Pad.smMedium)
                }
                MacPriceNote(price: cost)
                Text("Nothing changes until you approve. Writing pages is a separate step.")
                    .foregroundStyle(Pad.textMuted)
                HStack {
                    Button("Cancel") { choice = nil }.keyboardShortcut(.cancelAction)
                    Spacer()
                    Button(n == nil ? "Propose concepts" : "Propose topics") {
                        choice = nil
                        if let n { send("weekTopics", ["week": n]) }
                        else { send("concepts", [:]) }
                    }.buttonStyle(.padPrimary).disabled(input?.eligible == 0 || (item == .week && n == nil))
                }
            }.font(Pad.sm).padding(24).frame(width: 455)
        }
    }
}

struct MacPriceNote: View {
    let price: MacWeekPrice
    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(price.label, systemImage: "cpu").font(Pad.baseMedium).foregroundStyle(Pad.brand700)
            Text(price.detail).font(Pad.sm).foregroundStyle(Pad.textBody).fixedSize(horizontal: false, vertical: true)
        }.frame(maxWidth: .infinity, alignment: .leading)
            .padding(14).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 10))
    }
}

extension MaterialsReview.Proposal {
    /// Approving a new child requires its parent. Keep the displayed selection and submitted IDs aligned.
    func selection(_ keep: Set<String>, setting id: String, on: Bool) -> Set<String> {
        var result = keep
        if on {
            var next: String? = id
            while let current = next, added.contains(current), result.insert(current).inserted {
                next = concepts.first { $0.id == current }?.parent
            }
        } else {
            var remove = [id]
            while let current = remove.popLast(), result.remove(current) != nil {
                remove += concepts.filter { $0.parent == current && result.contains($0.id) }.map(\.id)
            }
        }
        return result
    }
}

/// Review an AI proposal in the same panel that requested it. The job ID guards every decision.
struct MacTopicReview: View {
    let proposal: MaterialsReview.Proposal
    let send: (String, [String: Any]) -> Void
    @State private var keep = Set<String>()
    @State private var note = ""
    @State private var writing = false
    @State private var discarding = false

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(proposal.week.map { "Review Week \($0) topics" } ?? "Review new concepts").font(Pad.font(17, .semibold))
            if let usage = proposal.usage {
                Label("\(usage.total) tokens used", systemImage: "cpu").font(Pad.xs).foregroundStyle(Pad.textMuted)
                    .help(usage.breakdown)
            }
            if let week = proposal.week { weekReview(week) }
            else { courseReview }
            Divider()
            DisclosureGroup("Request changes") {
                PadTextArea(placeholder: "What should change?", text: $note, minHeight: 68)
                Text("Replaces this proposal using your feedback. Token usage depends on your request and the files.")
                    .font(Pad.xs).foregroundStyle(Pad.textMuted)
                Button("Ask again with AI") {
                    send("concepts", ["note": note, "jobId": proposal.id])
                }.disabled(note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            Button("Dismiss proposal…") { discarding = true }.buttonStyle(PadRowStyle(link: true))
        }.font(Pad.sm)
        .onChange(of: proposal.id, initial: true) { _, _ in keep = Set(proposal.added) }
        .padDialog("Dismiss this proposal?", isPresented: $discarding, message: "Your approved topics and pages will stay as they are.",
                   action: "Dismiss", cancel: "Keep", destructive: true) {
            send("dismiss", ["jobId": proposal.id])
        }
    }

    private func weekReview(_ week: Int) -> some View {
        let topics = proposal.weekTopics ?? []
        let cost = MacWeekPrice(label: "Tokens vary by week",
                                detail: "Reading files, writing pages and checking textbook excerpts can all use AI. The total depends on the new topics and how much saved work can be reused.")
        return VStack(alignment: .leading, spacing: 10) {
            Text("\(plural(topics.count, "topic")) in teaching order").foregroundStyle(Pad.textMuted)
            if let missing = proposal.missing, !missing.isEmpty {
                Label("Uncovered slides · " + missing.joined(separator: ", "), systemImage: "exclamationmark.triangle")
                    .foregroundStyle(Pad.amber700)
            }
            ForEach(Array(topics.enumerated()), id: \.element.id) { i, topic in
                HStack(alignment: .top, spacing: 10) {
                    Text("\(i + 1)").font(Pad.smMedium).foregroundStyle(Pad.brand700).frame(minWidth: 19)
                    VStack(alignment: .leading, spacing: 3) {
                        Text(topic.label).font(Pad.smMedium)
                        if let covers = topic.covers { Text(covers).font(Pad.xs).foregroundStyle(Pad.textBody) }
                        if !topic.from.isEmpty {
                            Text("Takes over " + topic.from.joined(separator: ", ")).font(Pad.xs).foregroundStyle(Pad.textMuted)
                        }
                    }
                }
            }
            Divider()
            Text("Approval moves linked cards, conversations and notes to their new topics.").foregroundStyle(Pad.textBody)
            MacWeekAction(title: "Approve and rewrite Week \(week)", icon: "doc.text",
                          summary: "Save the topics and start processing this week’s files to write its pages.",
                          price: cost) { writing = true }
            Button("Approve only · 0 AI tokens") { send("approve", ["jobId": proposal.id]) }
                .buttonStyle(.padSecondary)
            Text("Save the topics now and process the week’s files later.").font(Pad.xs).foregroundStyle(Pad.textMuted)
        }
        .padSheet(isPresented: $writing) {
            VStack(alignment: .leading, spacing: 16) {
                Text("Approve and rewrite Week \(week)").font(Pad.font(20, .semibold))
                Text("This saves the topics and moves linked work immediately. The new topics stay approved even if processing stops. New pages follow your course’s publishing settings.")
                    .font(Pad.sm).foregroundStyle(Pad.textBody)
                MacPriceNote(price: cost)
                HStack {
                    Button("Cancel") { writing = false }.keyboardShortcut(.cancelAction)
                    Spacer()
                    Button("Approve and start processing") {
                        writing = false
                        send("approve", ["jobId": proposal.id, "rewrite": true])
                    }.buttonStyle(.padPrimary)
                }
            }.padding(24).frame(width: 455)
        }
    }

    private var courseReview: some View {
        let added = Set(proposal.added)
        let existing = proposal.concepts.filter { !added.contains($0.id) }
        return VStack(alignment: .leading, spacing: 10) {
            if added.isEmpty {
                Text("No new concepts found.").foregroundStyle(Pad.textMuted)
            } else {
                HStack {
                    Text("\(keep.count) of \(added.count) selected").font(Pad.smMedium)
                    Spacer()
                    Button(keep == added ? "Clear all" : "Select all") { keep = keep == added ? [] : added }
                        .buttonStyle(PadRowStyle(link: true))
                }
                Text("Selecting a subtopic includes its parent.").font(Pad.xs).foregroundStyle(Pad.textMuted)
                ForEach(proposal.concepts.filter { added.contains($0.id) }) { concept in
                    Toggle(isOn: Binding(get: { keep.contains(concept.id) }, set: {
                        keep = proposal.selection(keep, setting: concept.id, on: $0)
                    })) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(concept.label).font(Pad.smMedium).multilineTextAlignment(.leading)
                            Text(concept.id + (concept.week.map { " · Week \($0)" } ?? "")).font(Pad.xs).foregroundStyle(Pad.textMuted)
                        }
                    }
                }
            }
            if !existing.isEmpty {
                DisclosureGroup("Already approved (\(existing.count))") {
                    ForEach(existing) { concept in
                        Text("\(concept.id) · \(concept.label)").foregroundStyle(Pad.textMuted)
                    }
                }
            }
            Button {
                send("approve", ["jobId": proposal.id, "keep": Array(keep)])
            } label: {
                Text(added.isEmpty ? "Approve course plan" : "Approve \(plural(keep.count, "concept"))")
                    .frame(maxWidth: .infinity)
            }.buttonStyle(.padPrimary).disabled(!added.isEmpty && keep.isEmpty)
            Text("0 AI tokens · Keeps approved topics. Process files separately to write pages.")
                .font(Pad.xs).foregroundStyle(Pad.textMuted)
        }
    }
}
