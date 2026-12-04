import Foundation
import UIKit
import Testing
@testable import padSync

/// FT-007: the workload profiler's aggregation (WorkloadProfiler.swift).
struct ProfileStatsTests {
    @Test func percentilesAreNearestRank() {
        let xs = (1...20).map(Double.init)
        #expect(ProfileStats.percentile(xs, 50) == 10)
        #expect(ProfileStats.percentile(xs, 95) == 19)
        #expect(ProfileStats.percentile(xs, 99) == 20)
        #expect(ProfileStats.percentile([], 50) == nil)
    }

    @Test func framesCountHitchesAgainstTheDisplaysFrameTime() {
        // 120 Hz: 8.33 ms a frame; a hitch is over 1.5 frames (12.5 ms).
        let f = ProfileStats.frames([8.3, 8.4, 8.3, 16.7, 25.0, 8.3], frameMs: 1000 / 120)
        #expect(f["count"] as? Int == 6)
        #expect(f["hitches"] as? Int == 2)
        #expect(f["over16ms"] as? Int == 1)
        #expect(f["p50Ms"] as? Double == 8.3)
        #expect(f["maxMs"] as? Double == 25)
        #expect(ProfileStats.frames([], frameMs: 16.67)["p95Ms"] is NSNull)
    }

    @Test func completenessFailsWhenWorkIsMissing() {
        #expect(ProfileStats.completeness(expected: 50, actual: 50)["ok"] as? Bool == true)
        #expect(ProfileStats.completeness(expected: 50, actual: 49)["ok"] as? Bool == false)
    }

    @Test func aBlankRenderReadsAsBlank() {
        let blank = UIGraphicsImageRenderer(size: CGSize(width: 100, height: 400)).image { ctx in UIColor.white.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 100, height: 400)) }
        let text = UIGraphicsImageRenderer(size: CGSize(width: 100, height: 400)).image { ctx in
            UIColor.white.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 100, height: 400))
            UIColor.black.setFill(); ctx.fill(CGRect(x: 10, y: 10, width: 80, height: 200))
        }
        #expect(WorkloadProfiler.inkedFraction(blank) == 0)
        #expect(WorkloadProfiler.inkedFraction(text) > 0.3)
    }
}
