import SwiftUI

// A week at a time (src/lib/week-topics.ts): its topics worked out again from what its files teach,
// and its files read and written again.

/// The weeks that have topics, and what can be done again for each.
struct MacWeekList: View {
    let weeks: [MaterialsReview.WeekTopics]
    let disabled: Bool
    let send: (String, [String: Any]) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(weeks) { week in
                VStack(alignment: .leading, spacing: 6) {
                    DisclosureGroup("Week \(week.week) · \(week.topics.count) \(week.topics.count == 1 ? "topic" : "topics")") {
                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(week.topics) { Text($0.label).font(Pad.sm).foregroundStyle(Pad.textMuted) }
                        }.frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4)
                    }
                    HStack {
                        Button("Work out topics again") { send("weekTopics", ["week": week.week]) }
                            .help("The Mac reads how every slide of this week begins and proposes its topics again. You review them first.")
                        Button("Read files again") { send("rereadWeek", ["week": week.week]) }
                            .help("Reads this week's files again and writes its Overview and Lesson again")
                    }.disabled(disabled)
                }
            }
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading).padCard()
    }
}

/// A week's proposed topics in teaching order. Nothing changes until you approve.
struct MacWeekProposal: View {
    let proposal: MaterialsReview.Proposal
    let week: Int
    @Binding var note: String
    let send: (String, [String: Any]) -> Void

    var body: some View {
        let topics = proposal.weekTopics ?? []
        Text("Week \(week) as \(topics.count) \(topics.count == 1 ? "topic" : "topics")").font(Pad.smMedium)
        Text("Your cards, dialogues and notes move to the topic that takes theirs over.").font(Pad.xs).foregroundStyle(Pad.textMuted)
        LazyVStack(alignment: .leading, spacing: 10) {
            ForEach(topics) { topic in
                VStack(alignment: .leading, spacing: 2) {
                    Text(topic.label)
                    if let covers = topic.covers { Text(covers).font(Pad.xs).foregroundStyle(Pad.textMuted) }
                    if !topic.from.isEmpty {
                        Text("Takes over " + topic.from.joined(separator: ", ")).font(Pad.xs).foregroundStyle(Pad.textMuted)
                    }
                }
            }
        }.padding(16).frame(maxWidth: .infinity, alignment: .leading).padCard()
        if let missing = proposal.missing, !missing.isEmpty {
            Text("In none of these topics: \(missing.joined(separator: "; ")). Ask for them below if they teach something.")
                .font(Pad.xs).foregroundStyle(.orange)
        }
        PadField(placeholder: "What should change?", text: $note)
        VStack(alignment: .leading, spacing: 8) {
            Button("Ask again") { send("concepts", ["note": note, "jobId": proposal.id]) }
                .disabled(note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            HStack {
                Button("Dismiss") { send("dismiss", ["jobId": proposal.id]) }
                Button("Approve only") { send("approve", ["jobId": proposal.id]) }
                Button("Approve and rewrite Week \(week)") { send("approve", ["jobId": proposal.id, "rewrite": true]) }
                    .buttonStyle(.pad(.primary, small: true))
            }
        }
    }
}
