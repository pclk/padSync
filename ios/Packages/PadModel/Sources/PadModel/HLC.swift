import Foundation
import Synchronization

/// Hybrid logical clock, the same encoding as src/lib/hlc.ts:
/// `<13-digit wall ms>-<4-digit counter>-<device id>`. Comparing strings compares clocks.
public final class HLC: Sendable {
    public let device: String
    private let state = Mutex<(wall: Int64, counter: Int)>((0, 0))
    private let clock: @Sendable () -> Int64

    private static let maxCounter = 9999 // four digits; a fifth would break string order

    public init(device: String, clock: @escaping @Sendable () -> Int64 = { Int64(Date.now.timeIntervalSince1970 * 1000) }) {
        self.device = device
        self.clock = clock
    }

    public func now() -> String {
        let now = clock()
        let (wall, counter) = state.withLock { s in
            if now > s.wall {
                s = (now, 0)
            } else if s.counter < Self.maxCounter {
                s.counter += 1
            } else {
                // Over 10k stamps in one millisecond (a bulk write): borrow the next millisecond.
                s = (s.wall + 1, 0)
            }
            return s
        }
        return Self.encode(wall: wall, counter: counter, device: device)
    }

    /// Reserves `count` monotonic stamps under a single lock + clock read (for bulk saves).
    public func nowBatch(count: Int) -> [String] {
        guard count > 0 else { return [] }
        if count == 1 { return [now()] }
        let now = clock()
        var pairs: [(Int64, Int)] = []
        pairs.reserveCapacity(count)
        state.withLock { s in
            for _ in 0..<count {
                if now > s.wall {
                    s = (now, 0)
                } else if s.counter < Self.maxCounter {
                    s.counter += 1
                } else {
                    s = (s.wall + 1, 0)
                }
                pairs.append((s.wall, s.counter))
            }
        }
        return pairs.map { Self.encode(wall: $0.0, counter: $0.1, device: device) }
    }

    /// Advances the clock past a remote stamp so the next local write sorts after it.
    public func observe(_ remote: String) {
        guard let (wall, counter) = Self.decode(remote) else { return }
        state.withLock { s in
            if wall > s.wall || (wall == s.wall && counter > s.counter) { s = (wall, counter) }
        }
    }

    public static func encode(wall: Int64, counter: Int, device: String) -> String {
        // Fast fixed-layout ASCII formatting: 13 digits + '-' + 4 digits + '-' + device.
        let devBytes = device.utf8
        let total = 19 + devBytes.count
        var buf: [UInt8] = Array(repeating: 0x30, count: total)
        var w = wall
        var i = 12
        while i >= 0 && w > 0 {
            buf[i] = UInt8(0x30 &+ (w % 10))
            w /= 10
            i -= 1
        }
        buf[13] = 0x2d // '-'
        var c = counter
        var j = 17
        while j >= 14 && c > 0 {
            buf[j] = UInt8(0x30 &+ (c % 10))
            c /= 10
            j -= 1
        }
        buf[18] = 0x2d // '-'
        var k = 19
        for b in devBytes {
            buf[k] = b
            k += 1
        }
        return String(decoding: buf, as: UTF8.self)
    }

    public static func decode(_ hlc: String) -> (wall: Int64, counter: Int)? {
        let utf8 = hlc.utf8
        // Minimum: 13 digits + '-' + 4 digits + '-' + 1+ writer char = 20 bytes.
        guard utf8.count >= 20 else { return nil }
        var idx = utf8.startIndex
        var wall: Int64 = 0
        for _ in 0..<13 {
            let b = utf8[idx]
            guard b >= 48 && b <= 57 else { return nil }
            wall = wall * 10 + Int64(b - 48)
            utf8.formIndex(after: &idx)
        }
        guard utf8[idx] == 45 else { return nil } // '-'
        utf8.formIndex(after: &idx)
        var counter = 0
        for _ in 0..<4 {
            let b = utf8[idx]
            guard b >= 48 && b <= 57 else { return nil }
            counter = counter * 10 + Int(b - 48)
            utf8.formIndex(after: &idx)
        }
        guard utf8[idx] == 45 else { return nil } // '-'
        return (wall, counter)
    }

    /// Wall-clock ms of a stamp, or nil for a malformed one.
    public static func wall(_ hlc: String) -> Int64? { decode(hlc)?.wall }

    /// The device that wrote a stamp.
    public static func device(_ hlc: String) -> String {
        hlc.split(separator: "-", maxSplits: 2).dropFirst(2).first.map(String.init) ?? ""
    }

    /// A stamp as every client writes it (worker/src/core.ts HLC_RE): 13 digits, 4 digits, and a
    /// writer id of letters, digits and `._:-`, at most 80 long.
    public static func isValid(_ hlc: String) -> Bool {
        let utf8 = hlc.utf8
        let len = utf8.count
        guard len >= 20 && len <= 99 else { return false }
        var idx = utf8.startIndex
        for _ in 0..<13 {
            let b = utf8[idx]
            guard b >= 48 && b <= 57 else { return false }
            utf8.formIndex(after: &idx)
        }
        guard utf8[idx] == 45 else { return false }
        utf8.formIndex(after: &idx)
        for _ in 0..<4 {
            let b = utf8[idx]
            guard b >= 48 && b <= 57 else { return false }
            utf8.formIndex(after: &idx)
        }
        guard utf8[idx] == 45 else { return false }
        utf8.formIndex(after: &idx)
        while idx < utf8.endIndex {
            let b = utf8[idx]
            if !((b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b == 46 || b == 95 || b == 58 || b == 45) {
                return false
            }
            utf8.formIndex(after: &idx)
        }
        return true
    }

    /// Whether `incoming` replaces `stored`: newer, or valid over a malformed historic stamp, which
    /// would otherwise sort above every real clock and strand the entity.
    public static func supersedes(_ incoming: String, _ stored: String) -> Bool {
        isValid(incoming) && (!isValid(stored) || isNewer(incoming, than: stored))
    }

    /// Byte order, like the server's `collate "C"` (and JS string comparison for these ASCII stamps).
    public static func isNewer(_ a: String, than b: String) -> Bool {
        b.utf8.lexicographicallyPrecedes(a.utf8)
    }
}
