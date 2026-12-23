import Foundation
import UIKit
import GRDB
import Testing
@testable import padSync

@MainActor
@Suite("Native iOS App Performance Benchmarks", .enabled(if: ProcessInfo.processInfo.environment["PADSYNC_RUN_BENCHMARKS"] == "1", "Set PADSYNC_RUN_BENCHMARKS=1 to run performance benchmarks"))
struct NativePerformanceTests {
    private static func measureMs(_ body: () throws -> Void) rethrows -> Double {
        let clock = ContinuousClock()
        let elapsed = try clock.measure { try body() }
        let c = elapsed.components
        return Double(c.seconds) * 1000.0 + Double(c.attoseconds) / 1e15
    }

    private static func measureAsyncMs(_ body: () async throws -> Void) async rethrows -> Double {
        let clock = ContinuousClock()
        let elapsed = try await clock.measure { try await body() }
        let c = elapsed.components
        return Double(c.seconds) * 1000.0 + Double(c.attoseconds) / 1e15
    }

    @Test func benchmarkNativeAppHotPaths() async throws {
        // 1. MathSpeech.words on 20 representative formulas x 25 iterations (500 calls)
        let formulas = [
            #"a \sim b \Rightarrow b \sim a"#,
            #"x \in \mathbb{R} \land x \ge 0"#,
            #"\sum_{n=1}^{\infty} \frac{1}{n^2} = \frac{\pi^2}{6}"#,
            #"\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}"#,
            #"\forall \epsilon > 0, \exists \delta > 0 : |x - a| < \delta \Rightarrow |f(x) - L| < \epsilon"#,
            #"\alpha + \beta \le \gamma \cdot \delta \pm \theta"#,
            #"A \subseteq B \cup C \cap \emptyset \neq \mathbb{Z}"#,
            #"\dfrac{1}{2} + \tfrac12 + \pmod{n} + \overset{a}{b} + \underbrace{x+y}_{n} + \boxed{42}"#,
        ]
        let mathSpeechMs = Self.measureMs {
            for _ in 0..<60 {
                for f in formulas { _ = MathSpeech.words(f) }
            }
        }

        // 2. MathTypesetter.normalize (480 calls)
        let mathNormMs = Self.measureMs {
            for _ in 0..<60 {
                for f in formulas { _ = MathTypesetter.normalize(f) }
            }
        }

        // 3. UIColor.hex (5,000 calls, simulating saveInk on dense pages)
        let colors: [UIColor] = [.black, .systemBlue, .systemRed, .systemGreen, .systemYellow, .darkGray]
        let colorHexMs = Self.measureMs {
            for i in 0..<5_000 {
                _ = colors[i % colors.count].hex
            }
        }

        // 4. StrokeCodec.bottom across 500 strokes x 10 relayouts
        let strokeData: [JSONValue] = (0..<500).map { s in
            var pts: [JSONValue] = []
            pts.reserveCapacity(160)
            for i in 0..<40 {
                pts.append(.double(Double(40 + i * 3)))
                pts.append(.double(Double(40 + (s % 40) * 15 + i)))
                pts.append(.double(0.5))
                pts.append(.double(Double(i * 4)))
            }
            return .object(["pts": .array(pts), "size": .double(3.2)])
        }
        let strokeBottomMs = Self.measureMs {
            for _ in 0..<10 {
                var m = 0.0
                for d in strokeData { m = max(m, StrokeCodec.bottom(d)) }
                _ = m
            }
        }

        // 5. LibraryModel + CardsModel + TodayModel on realistic seeded DB
        let db = try AppDatabase.inMemory()
        let now = Int64(Date.now.timeIntervalSince1970 * 1000)
        var rows: [Entity] = []
        for f in 0..<12 {
            rows.append(Entity(id: "f-\(f)", kind: .folder, notebookId: "f-\(f)", parentId: "",
                               data: .object(["name": .string("Course \(f)"), "course": .object(["code": .string("CS\(100 + f)")])]),
                               hlc: "", deleted: false, dirty: true))
        }
        for n in 0..<40 {
            let fid = "f-\(n % 12)"
            rows.append(Entity(id: "nb-\(n)", kind: .notebook, notebookId: "nb-\(n)", parentId: "",
                               data: .object(["title": .string("Lecture \(n)"), "folderId": .string(fid), "createdAt": .int(now - Int64(n * 1000))]),
                               hlc: "", deleted: false, dirty: true))
            for s in 0..<4 {
                rows.append(Entity(id: "sec-\(n)-\(s)", kind: .section, notebookId: "nb-\(n)", parentId: "",
                                   data: .object(["order": .int(Int64(s + 1)), "html": .object(["concept": .string("c-\(n)-\(s)")])]),
                                   hlc: "", deleted: false, dirty: true))
            }
        }
        for c in 0..<200 {
            let nb = "nb-\(c % 20)"
            rows.append(Entity(id: "card-\(c)", kind: .card, notebookId: nb, parentId: "",
                               data: .object(["type": .string("basic"), "front": .string("Question \(c) $x^2$"), "back": .string("Answer \(c)"), "createdAt": .int(now - Int64(c))]),
                               hlc: "", deleted: false, dirty: true))
            rows.append(Entity(id: "cs-\(c)", kind: .cardstate, notebookId: nb, parentId: "card-\(c)",
                               data: .object(["due": .int(now - 60_000), "stability": .double(2.5), "difficulty": .double(5.0), "reps": .int(2), "lapses": .int(0), "state": .int(2)]),
                               hlc: "", deleted: false, dirty: true))
        }
        try db.save(rows)

        // LibraryModel.read + folder counting (simulating 20 SwiftUI body passes)
        let sync = SyncEngine(db: db)
        let libModel = LibraryModel(database: db, sync: sync)
        while !libModel.snapshot.loaded { try await Task.sleep(for: .milliseconds(5)) }
        let libReadMs = Self.measureMs {
            for _ in 0..<20 {
                for f in libModel.snapshot.folders {
                    _ = libModel.notebooks(in: f.id).count + libModel.folders(in: f.id).count
                }
            }
        }

        // CardsModel.read + queue evaluation (simulating 20 SwiftUI body passes)
        let cardsModel = CardsModel(database: db, sync: sync)
        while !cardsModel.snapshot.loaded { try await Task.sleep(for: .milliseconds(5)) }
        let cardsMs = Self.measureMs {
            for _ in 0..<20 {
                _ = cardsModel.queue
                _ = cardsModel.nextDue
            }
        }

        // TodayModel.refresh (5x)
        let today = TodayModel(database: db, sync: sync)
        let todayMs = await Self.measureAsyncMs {
            for _ in 0..<5 {
                await today.refresh(newPerDay: 20)
            }
        }

        print("""
        \n=== NATIVE IOS APP BENCHMARK ===
          MathSpeech.words (480 formulas):        \(String(format: "%7.2f", mathSpeechMs)) ms
          MathTypesetter.normalize (480):         \(String(format: "%7.2f", mathNormMs)) ms
          UIColor.hex (5,000 calls):              \(String(format: "%7.2f", colorHexMs)) ms
          StrokeCodec.bottom (500 strokes x 10):  \(String(format: "%7.2f", strokeBottomMs)) ms
          LibraryModel folder counts (20 passes): \(String(format: "%7.2f", libReadMs)) ms
          CardsModel queue/nextDue (20 passes):   \(String(format: "%7.2f", cardsMs)) ms
          TodayModel.refresh (5x):                \(String(format: "%7.2f", todayMs)) ms
        ================================
        """)
        #expect(mathSpeechMs >= 0)
    }
}
