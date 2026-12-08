import Foundation
import QuartzCore

/// Launch time (plan 13.2: under 1 s to the library on the iPad Pro M4). Only when launched with
/// `-measureLaunch`, in any build configuration, so a Release build can be timed. Each milestone is
/// the time from the process's start (the kernel's own clock, so dyld and static set-up count) to the
/// first frame drawn after it:
///
/// - `libraryMs`: the library has its first read of the store.
/// - `notebookMs` (the iPad, which reopens the last notebook at launch): that notebook's first page
///   is in its column. Its ink and printed tiles may still be loading in that frame.
///
/// Written to Documents/launch.json after each milestone; `scripts/measure-launch.mjs` launches the
/// app, pulls the file and reports.
@MainActor
enum LaunchTimer {
    enum Milestone: String { case library = "libraryMs", notebook = "notebookMs" }

    static let enabled = ProcessInfo.processInfo.arguments.contains("-measureLaunch")
    private static var appInit: Double?
    private static var times: [Milestone: Double] = [:]
    private static var pending: [Milestone: CADisplayLink] = [:]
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
        if let file { try? FileManager.default.removeItem(at: file) }
    }

    /// The library has its first snapshot from the store; the next frame shows it.
    static func libraryLoaded(notebooks count: Int) {
        guard enabled, times[.library] == nil, pending[.library] == nil else { return }
        notebooks = count
        mark(.library)
    }

    /// A notebook's first page is in its column.
    static func notebookShown() {
        guard enabled, times[.notebook] == nil, pending[.notebook] == nil else { return }
        mark(.notebook)
    }

    private static func mark(_ milestone: Milestone) {
        let link = CADisplayLink(target: Target(milestone), selector: #selector(Target.frame))
        link.add(to: .main, forMode: .common)
        pending[milestone] = link
    }

    /// The display link's first callback comes after the frame holding the update is committed.
    fileprivate static func frameDrawn(_ milestone: Milestone) {
        guard let link = pending.removeValue(forKey: milestone) else { return }
        link.invalidate()
        times[milestone] = (sinceStart() * 10).rounded() / 10
        var report: [String: Any] = [
            "appInitMs": ((appInit ?? -1) * 10).rounded() / 10,
            "notebooks": notebooks,
            "configuration": configuration,
            "at": Date().timeIntervalSince1970 * 1000,
        ]
        for (m, t) in times { report[m.rawValue] = t }
        guard let file, let data = try? JSONSerialization.data(withJSONObject: report, options: [.sortedKeys]) else { return }
        try? data.write(to: file, options: .atomic)
    }

    private static var file: URL? {
        FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first?.appendingPathComponent("launch.json")
    }

    private static var configuration: String {
        #if DEBUG
        "Debug"
        #else
        "Release"
        #endif
    }

    private final class Target: NSObject {
        let milestone: Milestone
        init(_ milestone: Milestone) { self.milestone = milestone }
        @objc func frame() {
            let milestone = milestone
            MainActor.assumeIsolated { LaunchTimer.frameDrawn(milestone) }
        }
    }
}
