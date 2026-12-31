import PadModel
import SwiftUI

/// A run, or one step of it, in the vocabulary's words (L-038, L-269). A step's details keep the raw ones.
enum MacRunWords {
    static func status(_ raw: String) -> String {
        switch raw {
        case "queued": "Waiting"
        case "done": "Finished"
        case "error": "Failed"
        case "cancelled": "Stopped"
        default: raw.capitalized
        }
    }

    /// One line for the steps at hand: their state, then their titles.
    static func summary(_ steps: [JSONValue], live: Bool) -> String {
        guard let first = steps.first else { return live ? "Waiting for the first step" : "Nothing is running" }
        return ([status(first.str("status"))] + steps.map { $0.str("title") }).filter { !$0.isEmpty }.joined(separator: " · ")
    }

    /// A run where you choose one: when it started, how it went, its name. `exact` has the time of day (P-41).
    @MainActor static func title(_ job: JSONValue, now: Date = Date()) -> String {
        [date(job).map { PadDate.short($0, now: now) } ?? "", status(job.str("status")), job.str("title")]
            .filter { !$0.isEmpty }.joined(separator: " · ")
    }
    @MainActor static func exact(_ job: JSONValue) -> String? { date(job).map(PadDate.exact) }

    private static func date(_ job: JSONValue) -> Date? { ISO8601DateFormatter.padChat.date(from: job.str("time")) }
}

/// The sidebar and workspace use the same run snapshot. The item number
/// includes the item being read, while the percentage only counts finished work.
struct MacRunProgress: View {
    let activity: JSONValue
    let compact: Bool

    var body: some View {
        let total = activity.num("total")
        let done = activity.num("done")
        let blocked = activity.yes("blocked")
        let model = activity.str("model")
        let file = activity.str("file")
        let task = activity.str("task")
        let caption = activity.str("caption")
        let failures = activity.num("failed")
        let calls = activity.num("active")
        let message = activity.str("message")
        let accent = blocked ? Color.orange : Pad.brand700
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Text(total > 0 ? activity.str("position") : caption)
                    .font(Pad.smMedium).monospacedDigit().lineLimit(1).layoutPriority(1)
                if !compact && total > 0 && !blocked {
                    Text(caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
                if !compact && !model.isEmpty && !blocked {
                    Label(model, systemImage: "cpu").lineLimit(1).truncationMode(.middle)
                        .foregroundStyle(.secondary).help(model)
                }
                if total > 0 {
                    Text("\(done * 100 / total)%").font(Pad.smMedium).monospacedDigit().foregroundStyle(accent)
                }
            }
            if total > 0 {
                ProgressView(value: Double(done), total: Double(total))
                    .tint(accent).accessibilityLabel(activity.str("stage") == "weeks" ? "Week progress" : "File progress")
                    .accessibilityValue("\(done) of \(total) finished")
            }
            if !file.isEmpty || !task.isEmpty || failures > 0 {
                HStack(spacing: 7) {
                    let detail = file.isEmpty ? task : file
                    Text(detail).lineLimit(1).truncationMode(.middle)
                        .help(task.isEmpty ? detail : task).textSelection(.enabled)
                    Spacer(minLength: 0)
                    if !compact && calls > 1 { Text("\(calls) active calls") }
                    if total > 0 { Text("\(done) finished").monospacedDigit().fixedSize() }
                    if failures > 0 { Text("\(failures) failed").foregroundStyle(.orange).fixedSize() }
                }.font(Pad.xs).foregroundStyle(.secondary)
            }
            if compact && !blocked && (!model.isEmpty || total > 0) {
                Text([total > 0 ? caption : "", model].filter { !$0.isEmpty }.joined(separator: " · "))
                    .font(Pad.xs).foregroundStyle(.secondary).lineLimit(2)
            }
            if !message.isEmpty {
                Text(message + (activity.str("status") == "Limit reached" ? ". Adjust in Direct." : ""))
                    .font(Pad.xs).foregroundStyle(.orange).fixedSize(horizontal: false, vertical: true)
            }
        }.frame(maxWidth: .infinity, alignment: .leading)
    }
}
