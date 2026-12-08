import Foundation

/// The cards waiting for review, as the app last worked them out, for the Review widget (plan 10.5;
/// App Groups provision on the free team, docs/native-app-plan-baselines.md). Timestamped, so the
/// widget says how fresh it is, and cleared on sign-out. The count for the next hours is worked out
/// ahead, so the widget stays right while the app isn't running (until a review elsewhere, which the
/// app's background refresh picks up).
struct ReviewSnapshot: Codable, Sendable, Equatable {
    struct Point: Codable, Sendable, Equatable { var at: Date; var count: Int }
    /// When the app worked it out.
    var made: Date
    /// The count waiting from each time on, in order; the first is now.
    var points: [Point]

    func count(at date: Date) -> Int { points.last { $0.at <= date }?.count ?? points.first?.count ?? 0 }

    static var file: URL? { AppGroup.folder?.appendingPathComponent("review.json") }

    static func load() -> ReviewSnapshot? {
        guard let url = file, let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(ReviewSnapshot.self, from: data)
    }

    func save() {
        guard let url = Self.file, let data = try? JSONEncoder().encode(self) else { return }
        try? data.write(to: url, options: .atomic)
    }

    static func clear() {
        guard let url = file else { return }
        try? FileManager.default.removeItem(at: url)
    }
}
