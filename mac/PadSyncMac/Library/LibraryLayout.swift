import Foundation

enum LibraryGridMetrics {
    static func columns(width: CGFloat, count: Int) -> Int {
        let available = min(1152, max(200, width - 64))
        let limit = count > 0 && count <= 4 && count != 3 ? 2 : 3
        return min(limit, max(1, Int((available + 22) / 306)))
    }

    static func thumbnail(_ width: CGFloat) -> CGFloat {
        min(240, (width * 0.52).rounded())
    }

    static func daysRemaining(deletedAt: Int64, now: Int64) -> Int {
        let day: Int64 = 86_400_000
        return max(0, 30 - Int(max(0, now - deletedAt) / day))
    }
}

/// Cover preferences are local to this Mac. Notebook contents and synced schema stay unchanged.
struct LibraryPersonalization: Codable, Equatable {
    var pins: [String] = []
    var covers: [String: Int] = [:]

    static func read(_ data: Data) -> Self {
        (try? JSONDecoder().decode(Self.self, from: data)) ?? Self()
    }

    mutating func togglePin(_ id: String) {
        if pins.contains(id) { pins.removeAll { $0 == id } }
        else { pins.insert(id, at: 0) }
    }
}
