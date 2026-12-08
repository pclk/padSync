#if DEBUG
import Darwin
import Foundation
import QuartzCore

/// Debug only: what the main thread is doing when one of its runs goes long, for the workload
/// profiler (plan 13.2) where Instruments can't attach (a phone over Wi-Fi). A background thread
/// checks every millisecond; once the main thread has been busy for `threshold` without waiting, it
/// suspends it, walks its frame pointers and tallies the symbols (dladdr). Leaves and every frame
/// are counted separately, so both "where" and "under what" show.
final class MainThreadSampler: @unchecked Sendable {
    /// Set by the run loop observer on the main thread: when the current run started, 0 while waiting.
    private let busySince = UnsafeMutablePointer<Double>.allocate(capacity: 1)
    private let mainPort: thread_act_t
    private let stackRange: ClosedRange<UInt>
    private let threshold: Double
    private var stop = false
    private let lock = NSLock()
    private var leaves: [UInt: Int] = [:]
    private var inclusive: [UInt: Int] = [:]
    private var stacks: [[UInt]] = []
    private var samples = 0
    private var observer: CFRunLoopObserver?
    /// A label the profiler sets (scroll, zoom); each sample is filed under the one current then.
    var phase: String {
        get { lock.withLock { _phase } }
        set { lock.withLock { _phase = newValue } }
    }
    private var _phase = ""
    private var phases: [String] = []

    /// Call on the main thread.
    init(thresholdMs: Double = 5) {
        threshold = thresholdMs / 1000
        busySince.pointee = 0
        mainPort = mach_thread_self()
        let me = pthread_self()
        let top = UInt(bitPattern: pthread_get_stackaddr_np(me))
        let size = UInt(pthread_get_stacksize_np(me))
        stackRange = (top - size)...top
        let since = busySince
        let o = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.afterWaiting.rawValue | CFRunLoopActivity.beforeWaiting.rawValue, true, CFIndex.max) { _, activity in
            since.pointee = activity == .afterWaiting ? CACurrentMediaTime() : 0
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), o, .commonModes)
        observer = o
        let t = Thread { [self] in loop() }
        t.qualityOfService = .userInteractive
        t.start()
    }

    private func loop() {
        while !lock.withLock({ stop }) {
            usleep(1000)
            let since = busySince.pointee
            guard since > 0, CACurrentMediaTime() - since > threshold else { continue }
            sample()
        }
    }

    private func sample() {
        guard thread_suspend(mainPort) == KERN_SUCCESS else { return }
        var pcs: [UInt] = []
        var state = arm_thread_state64_t()
        var count = mach_msg_type_number_t(MemoryLayout<arm_thread_state64_t>.size / MemoryLayout<UInt32>.size)
        let kr = withUnsafeMutablePointer(to: &state) {
            $0.withMemoryRebound(to: natural_t.self, capacity: Int(count)) { thread_get_state(mainPort, ARM_THREAD_STATE64, $0, &count) }
        }
        if kr == KERN_SUCCESS {
            let strip: (UInt64) -> UInt = { UInt($0 & 0x0000_000F_FFFF_FFFF) }
            pcs.append(strip(state.__pc))
            pcs.append(strip(state.__lr))
            var fp = UInt(state.__fp)
            for _ in 0..<128 {
                guard fp != 0, fp % 8 == 0, stackRange.contains(fp), stackRange.contains(fp + 16) else { break }
                let frame = UnsafePointer<UInt>(bitPattern: fp)!
                let next = frame[0], ret = strip(UInt64(frame[1]))
                if ret == 0 { break }
                pcs.append(ret)
                guard next > fp else { break }
                fp = next
            }
        }
        thread_resume(mainPort)
        guard let leaf = pcs.first else { return }
        lock.withLock {
            samples += 1
            leaves[leaf, default: 0] += 1
            for pc in Set(pcs) { inclusive[pc, default: 0] += 1 }
            stacks.append(pcs)
            phases.append(_phase)
        }
    }

    /// The top symbols by samples: leaves, and frames anywhere on the stack.
    func report(top n: Int = 25) -> [String: Any] {
        lock.withLock { stop = true }
        if let observer { CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes) }
        let (l, all, total, labels) = lock.withLock { (leaves, stacks, samples, phases) }
        func top(_ named: [String: Int]) -> [String] { named.sorted { $0.value > $1.value }.prefix(n).map { "\($0.value) \($0.key)" } }
        var leafNames: [String: Int] = [:]
        for (pc, c) in l { leafNames[Self.symbol(pc), default: 0] += c }
        // Per sample: each name once (a symbol recursing, or two PCs in one function, counts once),
        // and the app's own frames innermost first with the library they called into.
        var inclusiveNames: [String: Int] = [:], paths: [String: Int] = [:]
        for (k, pcs) in all.enumerated() {
            let names = pcs.map(Self.symbol)
            for name in Set(names) { inclusiveNames[name, default: 0] += 1 }
            let firstApp = names.firstIndex { $0.hasPrefix("padSync") } ?? names.count
            let below = firstApp > 0 ? names[firstApp - 1].split(separator: " ").first.map(String.init) ?? "" : ""
            var app = names.filter { $0.hasPrefix("padSync") && !$0.contains("$main") && !$0.contains("entry_point") }.prefix(5).map { $0.replacingOccurrences(of: "padSync.debug.dylib ", with: "") }
            if app.isEmpty {
                // No app code: the libraries innermost first, each once in a row.
                var images: [String] = []
                for n in names { let img = String(n.split(separator: " ").first ?? ""); if images.last != img { images.append(img) } }
                app = ["(system) " + images.prefix(7).joined(separator: " ← ")]
            }
            paths["[\(labels[k])] " + (app + [below]).joined(separator: " ← "), default: 0] += 1
        }
        return ["samples": total, "leaves": top(leafNames), "inclusive": top(inclusiveNames), "paths": top(paths)]
    }

    private static func symbol(_ pc: UInt) -> String {
        var info = Dl_info()
        guard dladdr(UnsafeRawPointer(bitPattern: pc), &info) != 0 else { return String(format: "0x%lx", pc) }
        let image = info.dli_fname.map { (String(cString: $0) as NSString).lastPathComponent } ?? "?"
        let name = info.dli_sname.map { String(cString: $0) } ?? "?"
        return "\(image) \(name)"
    }
}
#endif
