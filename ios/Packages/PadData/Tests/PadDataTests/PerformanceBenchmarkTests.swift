import Foundation
import Testing
import GRDB
import PadModel
@testable import PadData

@Suite("PadData Performance Benchmarks", .enabled(if: ProcessInfo.processInfo.environment["PADSYNC_RUN_BENCHMARKS"] == "1", "Set PADSYNC_RUN_BENCHMARKS=1 to run performance benchmarks"))
struct PerformanceBenchmarkTests {
    private static func makeStroke(id: String, nb: String, sec: String, seed: Int, hlc: String = "") -> Entity {
        var pts: [JSONValue] = []
        pts.reserveCapacity(160)
        for i in 0..<40 {
            pts.append(.double(Double(40 + i * 3 + (seed % 7))))
            pts.append(.double(Double(40 + i * 2 + (seed % 5))))
            pts.append(.double(0.5))
            pts.append(.double(Double(i * 4)))
        }
        return Entity(
            id: id, kind: .stroke, notebookId: nb, parentId: sec,
            data: .object([
                "tool": .string("pen"), "color": .string("#111827"),
                "size": .double(3.2), "pts": .array(pts),
                "t0": .double(1_700_000_000_000), "input": .string("pencil"), "device": .string("ipad"),
            ]),
            hlc: hlc, deleted: false, dirty: true
        )
    }

    private static func measureMs(_ body: () throws -> Void) rethrows -> Double {
        let clock = ContinuousClock()
        let elapsed = try clock.measure { try body() }
        let c = elapsed.components
        return Double(c.seconds) * 1000.0 + Double(c.attoseconds) / 1e15
    }

    @Test func benchmarkPadDataHotPaths() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("paddata-bench-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let dbURL = dir.appendingPathComponent("bench.sqlite")

        // Seed 10,000 entities into a real on-disk SQLite DatabasePool
        do {
            let db = try AppDatabase.open(at: dbURL)
            var seed: [Entity] = []
            seed.reserveCapacity(10_000)
            for i in 0..<10_000 {
                let nb = "nb-\(i % 25)"
                let sec = "sec-\(i % 100)"
                let hlc = String(format: "%013d-0000-seed", 1_700_000_000_000 + i)
                var e = Self.makeStroke(id: "st-\(i)", nb: nb, sec: sec, seed: i, hlc: hlc)
                e.dirty = false
                seed.append(e)
            }
            try db.writer.write { raw in
                for e in seed { try e.save(raw) }
            }
        }

        // 1. Cold DB open + HLC seed (10,000 entities) — median of 5 opens
        var openTimes: [Double] = []
        for _ in 0..<5 {
            openTimes.append(try Self.measureMs {
                _ = try AppDatabase.open(at: dbURL)
            })
        }
        let openMedian = openTimes.sorted()[openTimes.count / 2]

        let db = try AppDatabase.open(at: dbURL)

        // 2. Rewrite 200 existing strokes via db.save (hits keepRevision!)
        let toRewrite = (0..<200).map { i in
            Self.makeStroke(id: "st-\(i)", nb: "nb-\(i % 25)", sec: "sec-\(i % 100)", seed: i + 1,
                            hlc: String(format: "%013d-0000-seed", 1_700_000_000_000 + i))
        }
        let rewriteMs = try Self.measureMs {
            _ = try db.save(toRewrite)
        }

        // 3. SyncEngine.preparePush on 100 dirty strokes (3x)
        let pushMs = try Self.measureMs {
            for _ in 0..<3 {
                _ = try SyncEngine.preparePush(db)
            }
        }

        // 4. applySnapshot (putNewer) on 2,000 incoming entities (update path)
        let incoming = (0..<2_000).map { i in
            Self.makeStroke(id: "st-\(i)", nb: "nb-\(i % 25)", sec: "sec-\(i % 100)", seed: i + 2,
                            hlc: String(format: "%013d-0000-rem", 1_700_000_500_000 + i))
        }
        let snapshotMs = try Self.measureMs {
            _ = try db.applySnapshot(
                incoming, upto: 2000, after: 2000, done: true, fresh: false,
                generation: "gen1", mark: nil
            )
        }

        // 5. localHistory on a section inside a 10,000-entity DB (5x)
        let historyMs = try Self.measureMs {
            for _ in 0..<5 {
                _ = try db.localHistory(notebookId: "nb-0", sectionId: "sec-0")
            }
        }

        print("""
        \n=== PADDATA BENCHMARK (Release) ===
          DB open + HLC seed (10k rows, median):   \(String(format: "%7.2f", openMedian)) ms
          save rewrite 200 strokes (keepRevision): \(String(format: "%7.2f", rewriteMs)) ms
          SyncEngine.preparePush (3x 100 strokes): \(String(format: "%7.2f", pushMs)) ms
          applySnapshot putNewer (2,000 rows):     \(String(format: "%7.2f", snapshotMs)) ms
          localHistory (5x on 10k-row DB):         \(String(format: "%7.2f", historyMs)) ms
        ===================================
        """)
        #expect(openMedian >= 0)
    }
}
