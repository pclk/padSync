import SwiftUI
import WidgetKit

/// Cards waiting for review, from the app's snapshot in the App Group (ReviewSnapshot); a tap opens
/// Cards. With no snapshot (signed out, or never opened) it is a plain way into Cards.
struct ReviewEntry: TimelineEntry {
    let date: Date
    let count: Int?
    let made: Date?
}

struct ReviewProvider: TimelineProvider {
    func placeholder(in context: Context) -> ReviewEntry { ReviewEntry(date: .now, count: 12, made: .now) }

    func getSnapshot(in context: Context, completion: @escaping (ReviewEntry) -> Void) {
        let s = ReviewSnapshot.load()
        completion(ReviewEntry(date: .now, count: s?.count(at: .now), made: s?.made))
    }

    /// One entry per point the app worked out ahead (the count changes as cards fall due).
    func getTimeline(in context: Context, completion: @escaping (Timeline<ReviewEntry>) -> Void) {
        guard let s = ReviewSnapshot.load() else {
            completion(Timeline(entries: [ReviewEntry(date: .now, count: nil, made: nil)], policy: .never))
            return
        }
        let now = Date.now
        var entries = [ReviewEntry(date: now, count: s.count(at: now), made: s.made)]
        entries += s.points.filter { $0.at > now }.map { ReviewEntry(date: $0.at, count: $0.count, made: s.made) }
        completion(Timeline(entries: entries, policy: .after(s.points.last?.at ?? now.addingTimeInterval(3600))))
    }
}

struct ReviewWidgetView: View {
    let entry: ReviewEntry

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Label("Cards", systemImage: "rectangle.on.rectangle.angled").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            Spacer(minLength: 0)
            if let count = entry.count {
                Text("\(count)").font(.system(size: 40, weight: .bold, design: .rounded)).contentTransition(.numericText())
                Text(count == 1 ? "card to review" : count == 0 ? "nothing due" : "cards to review").font(.footnote).foregroundStyle(.secondary)
                if let made = entry.made { Text("as of \(made, style: .time)").font(.caption2).foregroundStyle(.tertiary) }
            } else {
                Text("Review cards").font(.headline)
                Text("Open padSync to see what's due.").font(.caption).foregroundStyle(.secondary)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(URL(string: "padsync://cards"))
        .containerBackground(.fill.tertiary, for: .widget)
    }
}

struct ReviewWidget: Widget {
    static let kind = "ReviewCards"
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: Self.kind, provider: ReviewProvider()) { ReviewWidgetView(entry: $0) }
            .configurationDisplayName("Cards to review")
            .description("How many cards are waiting, and a tap to review them.")
            .supportedFamilies([.systemSmall, .accessoryCircular, .accessoryRectangular])
    }
}
