import Foundation
import QuartzCore

/// Launch time to the library (plan 13.2: under 1 s on the iPad Pro M4). Only when launched with
/// `-measureLaunch`, in any build configuration, so a Release build can be timed: from the process's
/// start (the kernel's own clock, so dyld and static set-up count) to the first frame drawn after the
/// library's first read of the store. Written to Documents/launch.json; `scripts/measure-launch.mjs`
/// launches the app, pulls the file and reports.
@MainActor
enum LaunchTimer {
    static let enabled = ProcessInfo.processInfo.arguments.contains("-measureLaunch")
    private static var appInit: Double?
    private static var done = false
    private static var link: CADisplayLink?
    private static var notebooks = 0

    /// Milliseconds since the process started.
    static func sinceStart() -> Double {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&mib, 4, &info, &size, nil, 0) == 0 else { return -1 }
        let start = info.kp_proc.p_un.__p_starttime
        let started = Double(start.tv_sec) + Double(start.tv_usec) / 1_000_000
        return (Date().timeIntervalSince1970 - started) * 1000
    }

    /// The app's model is being made (the end of what runs before SwiftUI's first body).
    static func appStarted() {
        guard enabled, appInit == nil else { return }
        appInit = sinceStart()
        if let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
            try? FileManager.default.removeItem(at: docs.appendingPathComponent("launch.json"))
        }
    }

    /// The library has its first snapshot from the store; the next frame shows it.
    static func libraryLoaded(notebooks count: Int) {
        guard enabled, !done, link == nil else { return }
        notebooks = count
        let target = Target()
        let link = CADisplayLink(target: target, selector: #selector(Target.frame))
        link.add(to: .main, forMode: .common)
        self.link = link
    }

    fileprivate static func frameDrawn() {
        // The display link's first callback comes after the frame holding the update is committed.
        guard !done else { return }
        done = true
        link?.invalidate()
        link = nil
        let report: [String: Any] = [
            "libraryMs": (sinceStart() * 10).rounded() / 10,
            "appInitMs": ((appInit ?? -1) * 10).rounded() / 10,
            "notebooks": notebooks,
            "configuration": configuration,
            "at": Date().timeIntervalSince1970 * 1000,
        ]
        guard let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first,
              let data = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]) else { return }
        try? data.write(to: docs.appendingPathComponent("launch.json"), options: .atomic)
    }

    private static var configuration: String {
        #if DEBUG
        "Debug"
        #else
        "Release"
        #endif
    }

    private final class Target: NSObject {
        @objc func frame() { MainActor.assumeIsolated { LaunchTimer.frameDrawn() } }
    }
}
