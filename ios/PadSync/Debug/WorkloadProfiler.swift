#if DEBUG
import Foundation
import GRDB
import PDFKit
import PencilKit
import QuartzCore
import UIKit

// Debug builds only: on-device workload profiling (FT-007). Launched with
// `-profileWorkload long-notebook,tall-pdf,sync-catchup,ocr-index,sustained-writing [-profileSeconds N]`
// (scripts/profile-ipad.mjs does this, on a simulator or an attached iPad). Each workload runs on
// its own temporary store with sync off, never the app's own notebooks, through the real editor,
// PDF store, sync apply and handwriting index; while it runs, frame intervals, memory, thermal state
// and battery are sampled. Reports go to Documents/profiles/<workload>.json, then done.json.

/// Aggregation, kept pure for ProfileStatsTests.
enum ProfileStats {
    /// Nearest-rank percentile of `sorted` (p in 0...100).
    static func percentile(_ sorted: [Double], _ p: Double) -> Double? {
        guard !sorted.isEmpty else { return nil }
        let rank = Int((p / 100 * Double(sorted.count)).rounded(.up))
        return sorted[min(sorted.count, max(1, rank)) - 1]
    }

    /// Frame intervals (ms) against the display's frame time: percentiles, and frames that took
    /// longer than 1.5 frame times (hitches) or longer than 16.7 ms.
    static func frames(_ intervals: [Double], frameMs: Double) -> [String: Any] {
        let s = intervals.sorted()
        let r = { (v: Double?) -> Any in v.map { ($0 * 100).rounded() / 100 } ?? NSNull() }
        return [
            "count": s.count, "frameMs": (frameMs * 100).rounded() / 100,
            "p50Ms": r(percentile(s, 50)), "p95Ms": r(percentile(s, 95)), "p99Ms": r(percentile(s, 99)), "maxMs": r(s.last),
            "hitches": s.filter { $0 > frameMs * 1.5 }.count, "over16ms": s.filter { $0 > 16.7 }.count,
        ]
    }

    static func completeness(expected: Int, actual: Int) -> [String: Any] {
        ["expected": expected, "actual": actual, "ok": actual >= expected]
    }
}

/// Calls `step` once a frame, at the frame's start (a display link), with the fraction of
/// `seconds` gone, until it reaches 1.
@MainActor
final class FrameDriver: NSObject {
    private var link: CADisplayLink?
    private var start: CFTimeInterval = 0
    private let seconds: Double
    private let step: (Double) -> Void
    private var done: CheckedContinuation<Void, Never>?

    private init(seconds: Double, step: @escaping (Double) -> Void) {
        self.seconds = seconds
        self.step = step
    }

    struct Stalled: Error, CustomStringConvertible {
        var description: String { "no frames for 3 s (is the screen off?)" }
    }

    static func run(seconds: Double, _ step: @escaping (Double) -> Void) async throws {
        let d = FrameDriver(seconds: seconds, step: step)
        // A screen that's off delivers no frames: give up instead of waiting for ever.
        let watchdog = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak d] _ in
            MainActor.assumeIsolated {
                guard let d, d.done != nil, CACurrentMediaTime() - d.lastTick > 3 else { return }
                d.link?.invalidate()
                d.link = nil
                d.stalled = true
                d.done?.resume()
                d.done = nil
            }
        }
        defer { watchdog.invalidate() }
        d.lastTick = CACurrentMediaTime()
        await withCheckedContinuation { c in
            d.done = c
            let l = CADisplayLink(target: d, selector: #selector(tick(_:)))
            let fps = Float(UIScreen.main.maximumFramesPerSecond)
            l.preferredFrameRateRange = CAFrameRateRange(minimum: fps, maximum: fps, preferred: fps)
            l.add(to: .main, forMode: .common)
            d.link = l
        }
        if d.stalled { throw Stalled() }
    }

    private var lastTick: CFTimeInterval = 0
    private var stalled = false

    @objc private func tick(_ l: CADisplayLink) {
        lastTick = CACurrentMediaTime()
        if start == 0 { start = l.timestamp }
        let f = min(1, (l.timestamp - start) / seconds)
        step(f)
        if f >= 1 {
            l.invalidate()
            link = nil
            done?.resume()
            done = nil
        }
    }
}

/// Samples the app while a workload runs: every frame's interval, and once a second its memory
/// footprint, thermal state and battery.
@MainActor
final class Telemetry: NSObject {
    private var link: CADisplayLink?
    private var last: CFTimeInterval = 0
    private(set) var intervals: [Double] = []
    /// For each frame interval: the longest the main thread stayed busy (one run of its run loop,
    /// from waking to waiting again) ending within it. A miss with a long one is the main thread's;
    /// with a short one, look at when it ran (a run over the frame's start delays it too) or elsewhere.
    private(set) var busiest: [Double] = []
    private var observer: CFRunLoopObserver?
    private var busySince: CFTimeInterval = 0
    private var busiestNow: Double = 0
    private var timer: Timer?
    private(set) var peakMiB = 0.0
    private(set) var thermal: [[String: Any]] = []
    private let start = Date.now
    let initialThermal = ProcessInfo.processInfo.thermalState
    let batteryStart: Float

    override init() {
        UIDevice.current.isBatteryMonitoringEnabled = true
        batteryStart = UIDevice.current.batteryLevel
        super.init()
    }

    func begin() {
        let l = CADisplayLink(target: self, selector: #selector(tick(_:)))
        l.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: Float(UIScreen.main.maximumFramesPerSecond), preferred: Float(UIScreen.main.maximumFramesPerSecond))
        l.add(to: .main, forMode: .common)
        link = l
        let o = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.afterWaiting.rawValue | CFRunLoopActivity.beforeWaiting.rawValue, true, CFIndex.max) { [weak self] _, activity in
            MainActor.assumeIsolated {
                guard let self else { return }
                let now = CACurrentMediaTime()
                if activity == .afterWaiting { self.busySince = now } else if self.busySince > 0 {
                    self.busiestNow = max(self.busiestNow, (now - self.busySince) * 1000)
                }
            }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), o, .commonModes)
        observer = o
        sample()
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in MainActor.assumeIsolated { self?.sample() } }
    }

    @objc private func tick(_ l: CADisplayLink) {
        if last > 0 {
            intervals.append((l.timestamp - last) * 1000)
            // The run in progress counts too: a tick inside a long run arrives late.
            busiest.append(max(busiestNow, busySince > 0 ? (CACurrentMediaTime() - busySince) * 1000 : 0))
        }
        busiestNow = 0
        last = l.timestamp
    }

    private func sample() {
        peakMiB = max(peakMiB, Self.footprintMiB())
        let state = Self.name(ProcessInfo.processInfo.thermalState)
        if thermal.last?["state"] as? String != state { thermal.append(["atS": Date.now.timeIntervalSince(start).rounded(), "state": state]) }
    }

    func end() -> [String: Any] {
        link?.invalidate()
        timer?.invalidate()
        if let observer { CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes) }
        sample()
        let device = UIDevice.current
        let charging: String = switch device.batteryState {
        case .charging: "charging"
        case .full: "full"
        case .unplugged: "unplugged"
        default: "unknown"
        }
        return [
            "durationS": (Date.now.timeIntervalSince(start) * 10).rounded() / 10,
            "frames": ProfileStats.frames(intervals, frameMs: 1000 / Double(UIScreen.main.maximumFramesPerSecond)),
            "memory": ["peakMiB": (peakMiB * 10).rounded() / 10, "finalMiB": (Self.footprintMiB() * 10).rounded() / 10],
            "thermal": thermal,
            "battery": ["start": batteryStart, "end": device.batteryLevel, "delta": device.batteryLevel - batteryStart, "state": charging],
        ]
    }

    static func name(_ s: ProcessInfo.ThermalState) -> String {
        switch s {
        case .nominal: "nominal"
        case .fair: "fair"
        case .serious: "serious"
        case .critical: "critical"
        @unknown default: "unknown"
        }
    }

    /// phys_footprint: what the system counts against the app (Xcode's memory gauge).
    static func footprintMiB() -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
        let kr = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        return kr == KERN_SUCCESS ? Double(info.phys_footprint) / 1_048_576 : 0
    }
}

@MainActor
final class WorkloadProfiler {
    static let all = ["long-notebook", "tall-pdf", "sync-catchup", "ocr-index", "sustained-writing"]
    private static var running: WorkloadProfiler?

    static func startIfRequested() {
        let args = ProcessInfo.processInfo.arguments
        guard let i = args.firstIndex(of: "-profileWorkload"), i + 1 < args.count else { return }
        let names = args[i + 1] == "all" ? all : args[i + 1].split(separator: ",").map(String.init)
        let seconds = args.firstIndex(of: "-profileSeconds").flatMap { j in j + 1 < args.count ? Double(args[j + 1]) : nil } ?? 120
        let profiler = WorkloadProfiler(names: names, seconds: seconds)
        running = profiler
        // Frames only come while the screen is on: no auto-lock during a run.
        UIApplication.shared.isIdleTimerDisabled = true
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(2))
            await profiler.run()
        }
    }

    private let names: [String]
    private let seconds: Double
    private let dir: URL

    private init(names: [String], seconds: Double) {
        self.names = names
        self.seconds = seconds
        dir = (try? FileManager.default.url(for: .documentDirectory, in: .userDomainMask, appropriateFor: nil, create: true))!.appendingPathComponent("profiles")
        try? FileManager.default.removeItem(at: dir)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    private func run() async {
        var written: [String] = []
        for name in names {
            let telemetry = Telemetry()
            var report: [String: Any] = ["workload": name, "format": "padsync.workload-profile", "version": 1]
            report["device"] = Self.deviceInfo(telemetry)
            if telemetry.initialThermal != .nominal { report["warning"] = "started at thermal state \(Telemetry.name(telemetry.initialThermal)), not nominal" }
            telemetry.begin()
            do {
                report["completeness"] = try await workload(name)
            } catch {
                report["completeness"] = ["expected": 1, "actual": 0, "ok": false, "error": String(describing: error)]
            }
            report.merge(telemetry.end()) { a, _ in a }
            let file = dir.appendingPathComponent("\(name).json")
            if let data = try? JSONSerialization.data(withJSONObject: report, options: [.prettyPrinted, .sortedKeys]) { try? data.write(to: file) }
            written.append(file.lastPathComponent)
            NSLog("WorkloadProfiler: \(name) done")
        }
        let done = ["reports": written, "at": Date.now.timeIntervalSince1970] as [String: Any]
        if let data = try? JSONSerialization.data(withJSONObject: done) { try? data.write(to: dir.appendingPathComponent("done.json")) }
    }

    private static func deviceInfo(_ t: Telemetry) -> [String: Any] {
        var info = utsname()
        uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        #if targetEnvironment(simulator)
        let kind = "simulator"
        #else
        let kind = "device"
        #endif
        let charging: String = switch UIDevice.current.batteryState {
        case .charging: "charging"
        case .full: "full"
        case .unplugged: "unplugged"
        default: "unknown"
        }
        return ["model": model, "kind": kind, "osVersion": UIDevice.current.systemVersion, "maxFramesPerSecond": UIScreen.main.maximumFramesPerSecond,
                "chargingState": charging, "initialThermalState": Telemetry.name(t.initialThermal), "lowPowerMode": ProcessInfo.processInfo.isLowPowerModeEnabled]
    }

    // MARK: Workloads

    private func workload(_ name: String) async throws -> [String: Any] {
        switch name {
        case "long-notebook": return try await longNotebook()
        case "tall-pdf": return try await tallPdf()
        case "sync-catchup": return try await syncCatchup()
        case "ocr-index": return try await ocrIndex()
        case "sustained-writing": return try await sustainedWriting()
        case "printed-artifact": return try await printed(artifacts: true)
        case "printed-none": return try await printed(artifacts: false, content: false)
        default: return ["expected": 1, "actual": 0, "ok": false, "error": "unknown workload \(name)"]
        }
    }

    /// A store of its own in a temporary file: the app's notebooks are never touched.
    /// Removes a scratch store's file and its WAL and shared-memory files (left behind, each run
    /// kept a few MB in tmp).
    nonisolated static func removeStore(_ file: URL) {
        for suffix in ["", "-wal", "-shm"] { try? FileManager.default.removeItem(at: URL(fileURLWithPath: file.path + suffix)) }
    }

    private func scratchStore() throws -> (AppDatabase, URL) {
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("profile-\(UUID().uuidString).sqlite")
        return (try AppDatabase(DatabasePool(path: file.path)), file)
    }

    private func line(_ x: Double, _ y: Double, length: Double = 120) -> PKStroke {
        var pts: [PKStrokePoint] = []
        for i in 0..<24 {
            let k = Double(i)
            let at = CGPoint(x: x + k * length / 24, y: y + sin(k / 3) * 8)
            pts.append(PKStrokePoint(location: at, timeOffset: k * 0.008, size: CGSize(width: 3, height: 3), opacity: 1, force: 1, azimuth: 0, altitude: .pi / 2))
        }
        return PKStroke(ink: PKInk(.pen, color: .black), path: PKStrokePath(controlPoints: pts, creationDate: .now))
    }

    /// A notebook of `sections` sections with `perSection` strokes each, stored.
    private func seed(_ db: AppDatabase, sections count: Int, perSection: Int) throws -> (String, [String]) {
        let nb = "profile-notebook"
        var sections: [Entity] = []
        for _ in 0..<count { sections.append(Sections.newSection(notebookId: nb, after: sections.last, sorted: sections)) }
        let notebook = Entity(id: nb, kind: .notebook, notebookId: nb, parentId: "", data: .object(["title": .string("Profile"), "createdAt": .int(0)]), hlc: "", deleted: false, dirty: false)
        _ = try db.save([notebook] + sections)
        for s in sections where perSection > 0 {
            let rows = (0..<perSection).map { i in
                Entity(id: newId(), kind: .stroke, notebookId: nb, parentId: s.id,
                       data: StrokeCodec.data(for: line(60 + Double(i % 8) * 150, 60 + Double(i / 8) * 36), device: "profile"),
                       hlc: "", deleted: false, dirty: false)
            }
            _ = try db.save(rows)
        }
        return (nb, sections.map(\.id))
    }

    private func present(_ db: AppDatabase, notebookId: String) async throws -> (NotebookViewController, () -> Void) {
        // As the device opens one: the iPhone is a reader (PadSyncApp's route), the iPad an editor.
        let phone = UIDevice.current.userInterfaceIdiom == .phone
        let vc = NotebookViewController(context: EditorContext(notebookId: notebookId, database: db, sync: SyncEngine(db: db), readOnly: phone))
        vc.modalPresentationStyle = .fullScreen
        guard let root = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow?.rootViewController }).first else { throw NSError(domain: "profile", code: 1) }
        var top = root
        while let next = top.presentedViewController { top = next }
        top.present(vc, animated: false)
        try await Task.sleep(for: .seconds(1))
        return (vc, { vc.stop(); vc.dismiss(animated: false) })
    }

    /// Scrolls the editor from top to bottom over `seconds`, noting every section mounted on the way.
    private func scroll(_ vc: NotebookViewController, seconds: Double) async throws -> Set<String> {
        var seen = Set(vc.views.keys)
        let steps = Int(seconds * 30)
        for i in 1...steps {
            // The bottom as it is now: sections grow as they mount and measure in.
            let height = max(0, vc.scrollView.contentSize.height - vc.scrollView.bounds.height)
            vc.scrollView.setContentOffset(CGPoint(x: 0, y: height * Double(i) / Double(steps)), animated: false)
            seen.formUnion(vc.views.keys)
            try await Task.sleep(for: .milliseconds(33))
        }
        return seen
    }

    // MARK: Printed pages (plan 0.9: today's renderer against canonical artifacts)

    /// Printed content like a course pack's: prose with inline and display maths, a code block, a
    /// study block with a reveal and a cloze, so each page is about a screen tall.
    nonisolated static func printedBlocks(_ i: Int) -> JSONValue {
        let prose = (0..<6).map { k in "Paragraph \(k + 1) of page \(i + 1): the partial sums $S_n = \\sum_{k=0}^{n} ar^k$ settle when $|r| < 1$, and the tail $\\frac{ar^{n+1}}{1-r}$ goes to zero; so the series converges to $\\frac{a}{1-r}$." }.joined(separator: "\n\n")
        return .array([
            .object(["type": .string("markdown"), "text": .string(prose)]),
            .object(["type": .string("markdown"), "text": .string("$$\\int_0^1 x e^x\\,dx = \\left[x e^x - e^x\\right]_0^1 = 1$$")]),
            .object(["type": .string("code"), "language": .string("python"), "code": .string("def partial(a, r, n):\n    return sum(a * r**k for k in range(n + 1))\n")]),
            .object(["type": .string("steps"), "title": .string("By parts"), "blankWhy": .bool(true), "steps": .array([
                .object(["text": .string("Choose $u = x$"), "why": .string("it gets simpler")]),
                .object(["text": .string("Then $dv = e^x dx$"), "why": .string("it integrates to itself")]),
            ])]),
            .object(["type": .string("cloze"), "text": .string("The series converges when {{$|r| < 1$}}.")]),
        ])
    }

    nonisolated static func missMain(_ intervals: [Double], _ busiest: [Double], range: Range<Int>, frameMs: Double) -> [Double] {
        range.filter { $0 < busiest.count && intervals[$0] > frameMs * 1.05 }.map { (busiest[$0] * 10).rounded() / 10 }
    }

    nonisolated static func hitchRatio(_ intervals: [Double], frameMs: Double) -> Double {
        let seconds = intervals.reduce(0, +) / 1000
        guard seconds > 0 else { return 0 }
        let late = intervals.reduce(0) { $0 + max(0, $1 - frameMs * 1.05) }
        return (late / seconds * 100).rounded() / 100
    }

    private func printed(artifacts: Bool, content: Bool = true) async throws -> [String: Any] {
        let (db, file) = try scratchStore()
        defer { Self.removeStore(file) }
        let count = 30
        let (nb, ids) = try seed(db, sections: count, perSection: 20)
        // Unique content per run, so no earlier render or artifact is reused.
        let run = UUID().uuidString.prefix(6)
        var sections: [Entity] = []
        for (i, id) in ids.enumerated() {
            guard var s = try await db.writer.read({ try Entity.fetchOne($0, key: id) }), case .object(var d) = s.data else { continue }
            if content {
                d["title"] = .string("Page \(i + 1) · \(run)")
                d["blocks"] = Self.printedBlocks(i)
            }
            s.data = .object(d)
            sections.append(s)
        }
        _ = try db.save(sections)
        // Its pages' artifacts are scratch too: left behind, every run kept ~100 MB on the device.
        let revisions = sections.enumerated().map { PrintedContent.revision($1, index: $0) }
        defer { for rev in revisions { LayoutArtifacts.removeAll(rev) } }
        // Layout cost, one page at a time, before the editor opens.
        var layoutMs: [Double] = []
        let layoutStart = Date.now
        for (i, s) in sections.enumerated() where content {
            let t0 = CACurrentMediaTime()
            // The page's canonical artifact, as the Mac app or this iPad's first ink would make it
            // (here the native layout's; the bitmap renderer it was measured against is gone, 12.2).
            guard let made = NativePageLayout.make(s, index: i) else { continue }
            try LayoutArtifacts.store(PrintedContent.revision(s, index: i), pdf: made.pdf, geometry: made.geometry)
            layoutMs.append((CACurrentMediaTime() - t0) * 1000)
        }
        let layoutTotal = Date.now.timeIntervalSince(layoutStart)
        // The bitmap baseline is today's renderer alone: no page makes its artifact meanwhile.
        PrintedContent.adoptionPaused = !artifacts
        defer { PrintedContent.adoptionPaused = false }
        let memoryBefore = Telemetry.footprintMiB()
        let (vc, close) = try await present(db, notebookId: nb)
        defer { close() }
        try await Task.sleep(for: .seconds(1))
        // Interaction, measured on its own: scrolling the whole notebook over 12 s, then pinch-zoom
        // from 25% to 300% and back over 3 s, held near the top.
        let t = Telemetry()
        let sampler = MainThreadSampler()
        t.begin()
        let scrollStart = CACurrentMediaTime()
        sampler.phase = "scroll"
        var seen = Set(vc.views.keys)
        // Moved at the start of each frame, from a display link, as a finger or a fling moves it
        // (UIKit delivers both there), by time: a missed frame moves further on the next. Until
        // 2026-12-08 a sleep of 8 ms drove it, which landed anywhere in a frame and counted work no
        // real scroll would put in the frame's way (plan 13.2).
        try await FrameDriver.run(seconds: 12) { f in
            let height = max(0, vc.scrollView.contentSize.height - vc.scrollView.bounds.height)
            vc.scrollView.setContentOffset(CGPoint(x: 0, y: height * f), animated: false)
            seen.formUnion(vc.views.keys)
        }
        let scrollSeconds = CACurrentMediaTime() - scrollStart
        // Back to the top, then a pause before the pinch, as a person's hand would make: the jump
        // isn't part of the zoom, and its frames aren't counted in either measure.
        vc.scrollView.setContentOffset(.zero, animated: false)
        sampler.phase = "jump"
        let scrollFrames = t.intervals.count
        try await Task.sleep(for: .seconds(1))
        let zoomFrom = t.intervals.count
        sampler.phase = "zoom"
        try await FrameDriver.run(seconds: 3) { f in
            let z = CGFloat(0.25 + 2.75 * (f < 0.5 ? f * 2 : (1 - f) * 2))
            vc.scrollView.setZoomScale(max(vc.scrollView.minimumZoomScale, min(vc.scrollView.maximumZoomScale, z)), animated: false)
        }
        let all = t.intervals
        let frameMs = 1000 / Double(UIScreen.main.maximumFramesPerSecond)
        let report = t.end()
        let mainSamples = sampler.report()
        let drawnFromArtifacts = vc.views.values.filter { $0.artifact != nil }.count
        return [
            "expected": count, "actual": seen.count, "ok": seen.count >= count && (!artifacts || drawnFromArtifacts > 0),
            "mode": !content ? "none" : artifacts ? "artifact" : "bitmap", "sectionsMounted": seen.count, "drawnFromArtifacts": drawnFromArtifacts,
            "layoutMs": ProfileStats.frames(layoutMs, frameMs: 1000), "layoutTotalSeconds": (layoutTotal * 100).rounded() / 100,
            "scroll": ProfileStats.frames(Array(all.prefix(scrollFrames)), frameMs: frameMs), "scrollSeconds": (scrollSeconds * 100).rounded() / 100,
            "zoom": ProfileStats.frames(Array(all.dropFirst(zoomFrom)), frameMs: frameMs),
            "minZoom": vc.scrollView.minimumZoomScale, "maxZoom": vc.scrollView.maximumZoomScale,
            "interactionMemory": report["memory"] ?? NSNull(), "memoryBeforeEditorMiB": (memoryBefore * 10).rounded() / 10,
            // Apple's hitch-time ratio: time past each frame's deadline per second of interaction.
            "scrollHitchMsPerS": Self.hitchRatio(Array(all.prefix(scrollFrames)), frameMs: frameMs),
            "zoomHitchMsPerS": Self.hitchRatio(Array(all.dropFirst(zoomFrom)), frameMs: frameMs),
            // Each missed frame's longest main-thread run (ms): near or over a frame means the
            // main thread; short means the miss came from elsewhere.
            "scrollMissMainMs": Self.missMain(all, t.busiest, range: 0..<scrollFrames, frameMs: frameMs),
            "zoomMissMainMs": Self.missMain(all, t.busiest, range: zoomFrom..<all.count, frameMs: frameMs),
            // Where the main thread was when one of its runs went past 5 ms (MainThreadSampler).
            "mainSamples": mainSamples,
        ]
    }

    private func longNotebook() async throws -> [String: Any] {
        let (db, file) = try scratchStore()
        defer { Self.removeStore(file) }
        let (nb, sections) = try seed(db, sections: 50, perSection: 200)
        let (vc, close) = try await present(db, notebookId: nb)
        defer { close() }
        let seen = try await scroll(vc, seconds: 12)
        // Then 50 strokes on whatever is on screen, as writing would.
        var drawn = 0
        for i in 0..<50 {
            guard let v = vc.views.values.first else { break }
            v.canvas.drawing = PKDrawing(strokes: v.canvas.drawing.strokes + [line(80 + Double(i % 10) * 120, 900 + Double(i / 10) * 30)])
            v.canvasViewDrawingDidChange(v.canvas)
            drawn += 1
            try await Task.sleep(for: .milliseconds(60))
        }
        let strokes = try await db.writer.read { try Entity.filter(Column("kind") == "stroke").fetchCount($0) }
        return ["expected": 50 + 10_050, "actual": min(seen.count, 50) + strokes, "ok": seen.count >= sections.count && strokes == 10_050,
                "sectionsMounted": seen.count, "strokesStored": strokes, "strokesDrawn": drawn]
    }

    private func tallPdf() async throws -> [String: Any] {
        let id = "profile-tall-\(UUID().uuidString.prefix(8))"
        guard let url = PDFFiles.fileURL(for: id) else { throw NSError(domain: "profile", code: 2) }
        defer { try? FileManager.default.removeItem(at: url) }
        let size = CGSize(width: 1376, height: 11_008)
        let data = UIGraphicsPDFRenderer(bounds: CGRect(origin: .zero, size: size)).pdfData { ctx in
            ctx.beginPage()
            let attrs: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 36)]
            for row in 0..<200 { ("Row \(row): the quick brown fox jumps over the lazy dog" as NSString).draw(at: CGPoint(x: 60, y: 40 + row * 54), withAttributes: attrs) }
        }
        try data.write(to: url)
        let image = try await PDFStore.shared.image(documentId: id, page: 1, size: size, scale: 4)
        let inked = Self.inkedFraction(image)
        let pixels = Int(image.size.width * image.scale * image.size.height * image.scale)
        return ["expected": 1, "actual": inked > 0.001 ? 1 : 0, "ok": inked > 0.001,
                "imagePixels": pixels, "withinBudget": Double(pixels) <= Double(PDFStore.maxRasterPixels) * 1.01, "inkedFraction": (inked * 10_000).rounded() / 10_000]
    }

    /// How much of the image isn't near-white, sampled on a grid: a blank render reads 0.
    nonisolated static func inkedFraction(_ image: UIImage) -> Double {
        guard let cg = image.cgImage else { return 0 }
        let w = 64, h = 512
        var px = [UInt8](repeating: 255, count: w * h * 4)
        guard let ctx = CGContext(data: &px, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        var dark = 0
        for i in stride(from: 0, to: px.count, by: 4) where Int(px[i]) + Int(px[i + 1]) + Int(px[i + 2]) < 600 { dark += 1 }
        return Double(dark) / Double(w * h)
    }

    private func syncCatchup() async throws -> [String: Any] {
        let (db, file) = try scratchStore()
        defer { Self.removeStore(file) }
        let (nb, sections) = try seed(db, sections: 30, perSection: 20)
        let (vc, close) = try await present(db, notebookId: nb)
        defer { close() }
        // 10,000 rows from "another device", applied page by page as a pull would, while scrolling.
        var remote: [Entity] = []
        for i in 0..<10_000 {
            let x = 60 + Double(i % 9) * 140, y = 300 + Double(i % 40) * 18
            let data = StrokeCodec.data(for: line(x, y), device: "mac")
            let hlc = "\(1_900_000_000_000 + i)-0000-mac"
            remote.append(Entity(id: "remote-\(i)", kind: .stroke, notebookId: nb, parentId: sections[i % sections.count], data: data, hlc: hlc, deleted: false, dirty: false))
        }
        let rows = remote
        let applying = Task.detached(priority: .utility) {
            for (k, page) in stride(from: 0, to: rows.count, by: 500).enumerated() {
                _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: Array(rows[page..<min(page + 500, rows.count)]), cursor: Int64(k + 1))
            }
        }
        _ = try await scroll(vc, seconds: 8)
        try await applying.value
        let count = try await db.writer.read { try Entity.filter(Column("kind") == "stroke").fetchCount($0) }
        return ProfileStats.completeness(expected: 10_600, actual: count).merging(["remoteRows": remote.count]) { a, _ in a }
    }

    private func ocrIndex() async throws -> [String: Any] {
        let (db, file) = try scratchStore()
        defer { Self.removeStore(file) }
        _ = try seed(db, sections: 50, perSection: 12)
        await HandwritingIndex.pass(db)
        let indexed = try await db.writer.read { try Int.fetchOne($0, sql: "SELECT count(*) FROM inkText") ?? 0 }
        return ProfileStats.completeness(expected: 50, actual: indexed)
    }

    private func sustainedWriting() async throws -> [String: Any] {
        let (db, file) = try scratchStore()
        defer { Self.removeStore(file) }
        let (nb, _) = try seed(db, sections: 6, perSection: 0)
        let (vc, close) = try await present(db, notebookId: nb)
        defer { close() }
        var drawn = 0
        let end = Date.now.addingTimeInterval(seconds)
        while Date.now < end {
            guard let v = vc.views.values.min(by: { $0.frame.minY < $1.frame.minY }) else { break }
            if v.canvas.drawing.strokes.count > 400 { v.canvas.drawing = PKDrawing() }
            v.canvas.drawing = PKDrawing(strokes: v.canvas.drawing.strokes + [line(60 + Double(drawn % 9) * 140, 80 + Double((drawn / 9) % 25) * 36)])
            v.canvasViewDrawingDidChange(v.canvas)
            drawn += 1
            try await Task.sleep(for: .milliseconds(120))
        }
        let stored = try await db.writer.read { try Entity.filter(Column("kind") == "stroke").fetchCount($0) }
        return ProfileStats.completeness(expected: drawn, actual: stored).merging(["seconds": seconds]) { a, _ in a }
    }
}
#endif
