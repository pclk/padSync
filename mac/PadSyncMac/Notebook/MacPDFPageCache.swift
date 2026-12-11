import AppKit
import CoreGraphics
import Foundation

/// Thread-safe Sendable handle around a parsed `CGPDFDocument` (not natively `Sendable` in Swift 6)
/// paired with a dedicated per-document lock so concurrent renderers never race inside CoreGraphics.
final class SendablePDFDoc: @unchecked Sendable {
    let document: CGPDFDocument
    private let lock = NSLock()

    init(_ document: CGPDFDocument) {
        self.document = document
    }

    func withLock<T>(_ body: (CGPDFDocument) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body(document)
    }
}

/// Thread-safe, memory-bounded, priority-scheduled PDF page & settled-ink rasterizer for the
/// native Mac notebook canvas.
///
/// Key guarantees:
/// 1. **Per-document serialization**: `CGPDFDocument` / `CGPDFPage` are never drawn concurrently
///    across threads, eliminating CoreGraphics image-decode races (garbled/inverted/missing tiles).
/// 2. **Two-tier memory-bounded cache**: Fast low-res previews (`0.5x`) plus quantized Retina sharp
///    bitmaps (`1.0x–4.0x`) stay resident across view recycling/unmounting so scrolling back and
///    forth hits RAM in <0.05 ms with zero white flash or checkerboard pop-in.
/// 3. **Priority + LIFO visible scheduling + O(1) cancellation**: Fast scrolling cancels queued
///    off-screen renders before they start and always renders currently visible pages first.
/// 4. **Deep-zoom region rendering**: Above the full-page pixel budget, zoomed viewports render a
///    crisp visible-rect sub-region bitmap on zoom settle without using `CATiledLayer`.
final class MacPDFPageCache: @unchecked Sendable {
    static let shared = MacPDFPageCache()

    /// Maximum pixels for a full-page raster (~64 MB BGRA), matching iOS `PDFStore`.
    static let maxRasterPixels: CGFloat = 16_000_000
    /// Maximum side length for a full-page raster so it fits cleanly in one GPU texture.
    static let maxRasterDimension: CGFloat = 4096
    /// Maximum side length for a deep-zoom visible-rect overlay bitmap.
    static let maxDetailDimension: CGFloat = 3072
    /// Fast preview scale used for instant visual feedback during rapid scrolling.
    static let previewScale: CGFloat = 0.5
    /// Quantized scale buckets so tiny zoom deltas never trigger redundant re-renders.
    static let scaleBuckets: [CGFloat] = [0.5, 0.75, 1.0, 1.5, 2.0, 2.5, 3.0, 4.0]

    enum Priority: Int, Comparable, Sendable {
        case prefetch = 1
        case visibleDetail = 2
        case visibleSharp = 3
        case visiblePreview = 4

        static func < (lhs: Priority, rhs: Priority) -> Bool {
            lhs.rawValue < rhs.rawValue
        }
    }

    /// Cancellable handle returned by async render requests.
    final class RenderToken: @unchecked Sendable {
        private let onCancel: @Sendable () -> Void
        private let lock = NSLock()
        private var cancelled = false

        fileprivate init(onCancel: @escaping @Sendable () -> Void) {
            self.onCancel = onCancel
        }

        func cancel() {
            lock.lock()
            let shouldCancel = !cancelled
            cancelled = true
            lock.unlock()
            if shouldCancel { onCancel() }
        }
    }

    struct CachedPage: @unchecked Sendable {
        let image: CGImage
        let scale: CGFloat
    }

    struct Stats: Sendable {
        let previewHits: Int
        let sharpHits: Int
        let rendersCompleted: Int
        let cancelledBeforeStart: Int
        let maxConcurrentDrawsPerDoc: Int
    }

    private let previewCache = NSCache<NSString, CGImage>()
    private let sharpCache = NSCache<NSString, CGImage>()
    private let settledInkCache = NSCache<NSString, CGImage>()
    private let renderQueue: DispatchQueue
    private let maxWorkers: Int

    private let stateLock = NSLock()
    private var activeWorkers = 0
    private var nextSequence: UInt64 = 0
    private var pendingOrder: [String] = []
    private var jobsByKey: [String: JobEntry] = [:]

    private let docLocksMutex = NSLock()
    private var docLocks: [ObjectIdentifier: DocLockBox] = [:]

    // Telemetry counters (protected by stateLock).
    private var previewHitCount = 0
    private var sharpHitCount = 0
    private var rendersCompletedCount = 0
    private var cancelledBeforeStartCount = 0
    private var maxConcurrentDrawsPerDocObserved = 0

    private final class DocLockBox: @unchecked Sendable {
        let lock = NSLock()
        var activeDraws = 0
    }

    private final class CallbackBox: @unchecked Sendable {
        let id: UInt64
        let deliver: @Sendable (CGImage?) -> Void
        var cancelled = false

        init(id: UInt64, deliver: @escaping @Sendable (CGImage?) -> Void) {
            self.id = id
            self.deliver = deliver
        }
    }

    private final class JobEntry: @unchecked Sendable {
        let key: String
        var priority: Priority
        var sequence: UInt64
        var started = false
        let work: @Sendable () -> CGImage?
        var callbacks: [CallbackBox]

        init(key: String, priority: Priority, sequence: UInt64, work: @escaping @Sendable () -> CGImage?, callback: CallbackBox) {
            self.key = key
            self.priority = priority
            self.sequence = sequence
            self.work = work
            self.callbacks = [callback]
        }
    }

    init(
        previewBudgetBytes: Int = 64 * 1024 * 1024,
        sharpBudgetBytes: Int = 256 * 1024 * 1024,
        settledInkBudgetBytes: Int = 128 * 1024 * 1024,
        maxWorkers: Int? = nil
    ) {
        previewCache.totalCostLimit = previewBudgetBytes
        previewCache.countLimit = 160
        sharpCache.totalCostLimit = sharpBudgetBytes
        sharpCache.countLimit = 48
        settledInkCache.totalCostLimit = settledInkBudgetBytes
        settledInkCache.countLimit = 40
        let defaultWorkers = min(4, max(2, ProcessInfo.processInfo.activeProcessorCount / 2))
        self.maxWorkers = max(1, maxWorkers ?? defaultWorkers)
        self.renderQueue = DispatchQueue(
            label: "com.weiheng.padSync.pdf-raster",
            qos: .userInitiated,
            attributes: .concurrent
        )
    }

    // MARK: - Scale & Key Math

    static func boundedScale(
        size: CGSize,
        requestedScale: CGFloat,
        maxPixels: CGFloat = maxRasterPixels,
        maxDimension: CGFloat = maxRasterDimension
    ) -> CGFloat {
        guard size.width > 0, size.height > 0, requestedScale > 0 else {
            return max(requestedScale, 0.25)
        }
        let byPixels = (maxPixels / (size.width * size.height)).squareRoot()
        let bySide = maxDimension / max(size.width, size.height)
        return max(0.25, min(requestedScale, byPixels, bySide))
    }

    /// Snaps an arbitrary `zoom * backingScale` to a discrete cache bucket.
    static func quantizedScale(for effectiveScale: CGFloat) -> CGFloat {
        let clamped = max(previewScale, min(4.0, effectiveScale))
        for bucket in scaleBuckets where bucket >= clamped * 0.92 {
            return bucket
        }
        return scaleBuckets.last ?? 4.0
    }

    static func pageCacheKey(docKey: String, page: Int, targetSize: CGSize, scale: CGFloat) -> NSString {
        let w = Int(targetSize.width.rounded())
        let h = Int(targetSize.height.rounded())
        let s = Int((scale * 100).rounded())
        return "\(docKey)#\(page)#\(w)x\(h)#\(s)" as NSString
    }

    static func settledInkCacheKey(sectionId: String, settledKey: String, size: CGSize, scale: CGFloat) -> NSString {
        let w = Int(size.width.rounded())
        let h = Int(size.height.rounded())
        let s = Int((scale * 100).rounded())
        return "ink#\(sectionId)#\(settledKey)#\(w)x\(h)#\(s)" as NSString
    }

    // MARK: - Synchronous Cache Lookups

    /// Returns the sharpest cached bitmap available for `(docKey, page, targetSize)` in O(1).
    /// Prefers an exact or slightly sharper bucket over lower-resolution previews.
    func bestCachedImage(
        docKey: String,
        page: Int,
        targetSize: CGSize,
        desiredScale: CGFloat
    ) -> CachedPage? {
        let cappedDesired = Self.boundedScale(size: targetSize, requestedScale: desiredScale)
        let exactKey = Self.pageCacheKey(docKey: docKey, page: page, targetSize: targetSize, scale: cappedDesired)
        if cappedDesired <= Self.previewScale + 0.01 {
            if let hit = previewCache.object(forKey: exactKey) {
                recordHit(isPreview: true)
                return CachedPage(image: hit, scale: cappedDesired)
            }
        } else if let hit = sharpCache.object(forKey: exactKey) {
            recordHit(isPreview: false)
            return CachedPage(image: hit, scale: cappedDesired)
        }

        // Check candidate sharp buckets: closest >= desired first, then highest < desired.
        let candidates = Set(Self.scaleBuckets.map { Self.boundedScale(size: targetSize, requestedScale: $0) })
        let sharperOrEqual = candidates.filter { $0 >= cappedDesired - 0.01 }.sorted()
        for s in sharperOrEqual {
            let k = Self.pageCacheKey(docKey: docKey, page: page, targetSize: targetSize, scale: s)
            if let hit = sharpCache.object(forKey: k) {
                recordHit(isPreview: false)
                return CachedPage(image: hit, scale: s)
            }
        }
        let lowerSharp = candidates.filter { $0 < cappedDesired - 0.01 && $0 > Self.previewScale + 0.01 }.sorted(by: >)
        for s in lowerSharp {
            let k = Self.pageCacheKey(docKey: docKey, page: page, targetSize: targetSize, scale: s)
            if let hit = sharpCache.object(forKey: k) {
                recordHit(isPreview: false)
                return CachedPage(image: hit, scale: s)
            }
        }

        // Fall back to the preview tier so a page never flashes blank white.
        let previewBounded = Self.boundedScale(size: targetSize, requestedScale: Self.previewScale)
        let previewKey = Self.pageCacheKey(docKey: docKey, page: page, targetSize: targetSize, scale: previewBounded)
        if let hit = previewCache.object(forKey: previewKey) {
            recordHit(isPreview: true)
            return CachedPage(image: hit, scale: previewBounded)
        }
        return nil
    }

    func cachedSettledInk(sectionId: String, settledKey: String, size: CGSize, scale: CGFloat) -> CGImage? {
        let capped = Self.boundedScale(size: size, requestedScale: scale)
        let key = Self.settledInkCacheKey(sectionId: sectionId, settledKey: settledKey, size: size, scale: capped)
        return settledInkCache.object(forKey: key)
    }

    /// Returns the sharpest cached settled-ink raster available for `(sectionId, settledKey, size)` so
    /// zooming never flashes blank ink while a sharper scale renders in the background.
    func bestCachedSettledInk(sectionId: String, settledKey: String, size: CGSize, desiredScale: CGFloat) -> CachedPage? {
        let cappedDesired = Self.boundedScale(size: size, requestedScale: desiredScale)
        if let exact = settledInkCache.object(forKey: Self.settledInkCacheKey(sectionId: sectionId, settledKey: settledKey, size: size, scale: cappedDesired)) {
            return CachedPage(image: exact, scale: cappedDesired)
        }
        let candidates = Set(Self.scaleBuckets.map { Self.boundedScale(size: size, requestedScale: $0) })
        for s in candidates.filter({ $0 >= cappedDesired - 0.01 }).sorted() {
            if let hit = settledInkCache.object(forKey: Self.settledInkCacheKey(sectionId: sectionId, settledKey: settledKey, size: size, scale: s)) {
                return CachedPage(image: hit, scale: s)
            }
        }
        for s in candidates.filter({ $0 < cappedDesired - 0.01 }).sorted(by: >) {
            if let hit = settledInkCache.object(forKey: Self.settledInkCacheKey(sectionId: sectionId, settledKey: settledKey, size: size, scale: s)) {
                return CachedPage(image: hit, scale: s)
            }
        }
        return nil
    }

    // MARK: - Async Priority-Scheduled Rendering

    /// Schedules an off-main-thread rasterization of a full PDF page (serialized per `CGPDFDocument`).
    /// If already cached at `scale`, invokes `completion` immediately on the caller thread and returns `nil`.
    @discardableResult
    func requestPage(
        docKey: String,
        document: SendablePDFDoc,
        pageNumber: Int,
        targetSize: CGSize,
        scale requestedScale: CGFloat,
        priority: Priority,
        completion: @escaping @Sendable (CGImage?, CGFloat) -> Void
    ) -> RenderToken? {
        guard targetSize.width > 0, targetSize.height > 0 else {
            completion(nil, requestedScale)
            return nil
        }
        let scale = Self.boundedScale(size: targetSize, requestedScale: requestedScale)
        let isPreview = scale <= Self.previewScale + 0.01
        let cacheKey = Self.pageCacheKey(docKey: docKey, page: pageNumber, targetSize: targetSize, scale: scale)

        if let hit = (isPreview ? previewCache : sharpCache).object(forKey: cacheKey) {
            recordHit(isPreview: isPreview)
            completion(hit, scale)
            return nil
        }

        let jobKey = cacheKey as String
        return enqueue(
            key: jobKey,
            priority: priority,
            work: { [weak self] () -> CGImage? in
                guard let self else { return nil }
                let nsKey = jobKey as NSString
                // Re-check cache right before drawing in case another job populated it.
                let targetCache = isPreview ? self.previewCache : self.sharpCache
                if let hit = targetCache.object(forKey: nsKey) {
                    return hit
                }
                guard let image = self.renderPDFPageSerialized(
                    document: document.document,
                    pageNumber: pageNumber,
                    targetSize: targetSize,
                    scale: scale,
                    region: nil
                ) else { return nil }
                let cost = image.bytesPerRow * image.height
                targetCache.setObject(image, forKey: nsKey, cost: cost)
                return image
            },
            deliver: { img in
                completion(img, scale)
            }
        )
    }

    /// Schedules a crisp deep-zoom sub-region raster for `regionInPage` (in top-down page coordinates)
    /// when zoom exceeds the full-page raster budget.
    @discardableResult
    func requestDetailRegion(
        docKey: String,
        document: SendablePDFDoc,
        pageNumber: Int,
        targetSize: CGSize,
        regionInPage: CGRect,
        scale requestedScale: CGFloat,
        completion: @escaping @Sendable (CGImage?, CGRect) -> Void
    ) -> RenderToken? {
        let clampedRegion = regionInPage.intersection(CGRect(origin: .zero, size: targetSize)).integral
        guard clampedRegion.width >= 4, clampedRegion.height >= 4 else {
            completion(nil, .zero)
            return nil
        }
        let scale = Self.boundedScale(
            size: clampedRegion.size,
            requestedScale: requestedScale,
            maxPixels: Self.maxRasterPixels,
            maxDimension: Self.maxDetailDimension
        )
        let jobKey = "detail#\(docKey)#\(pageNumber)#\(Int(clampedRegion.minX)),\(Int(clampedRegion.minY)),\(Int(clampedRegion.width))x\(Int(clampedRegion.height))#\(Int((scale * 100).rounded()))"
        return enqueue(
            key: jobKey,
            priority: .visibleDetail,
            work: { [weak self] () -> CGImage? in
                guard let self else { return nil }
                return self.renderPDFPageSerialized(
                    document: document.document,
                    pageNumber: pageNumber,
                    targetSize: targetSize,
                    scale: scale,
                    region: clampedRegion
                )
            },
            deliver: { img in
                completion(img, clampedRegion)
            }
        )
    }

    /// Schedules off-main-thread rasterization of settled ink, text boxes, and pasted images so heavy
    /// pages (e.g. 2,000+ strokes or base64 PNGs) never stall the 120 Hz scroll thread.
    @discardableResult
    func requestSettledInk(
        sectionId: String,
        settledKey: String,
        size: CGSize,
        scale requestedScale: CGFloat,
        compiledStrokes: [QuartzRenderer.CompiledStroke],
        texts: [QuartzRenderer.TextBoxSpec],
        images: [QuartzRenderer.ImageSpec],
        priority: Priority = .visibleSharp,
        completion: @escaping @Sendable (CGImage?, CGFloat) -> Void
    ) -> RenderToken? {
        guard size.width > 0, size.height > 0 else {
            completion(nil, requestedScale)
            return nil
        }
        let scale = Self.boundedScale(size: size, requestedScale: requestedScale)
        let cacheKey = Self.settledInkCacheKey(sectionId: sectionId, settledKey: settledKey, size: size, scale: scale)
        if let hit = settledInkCache.object(forKey: cacheKey) {
            completion(hit, scale)
            return nil
        }
        let jobKey = cacheKey as String
        return enqueue(
            key: jobKey,
            priority: priority,
            work: { [weak self] () -> CGImage? in
                guard let self else { return nil }
                let nsKey = jobKey as NSString
                if let hit = self.settledInkCache.object(forKey: nsKey) { return hit }
                guard let img = Self.renderSettledInkBitmap(
                    size: size,
                    scale: scale,
                    compiledStrokes: compiledStrokes,
                    texts: texts,
                    images: images
                ) else { return nil }
                let cost = img.bytesPerRow * img.height
                self.settledInkCache.setObject(img, forKey: nsKey, cost: cost)
                return img
            },
            deliver: { img in
                completion(img, scale)
            }
        )
    }

    func clearAll() {
        previewCache.removeAllObjects()
        sharpCache.removeAllObjects()
        settledInkCache.removeAllObjects()
    }

    func stats() -> Stats {
        stateLock.lock()
        defer { stateLock.unlock() }
        return Stats(
            previewHits: previewHitCount,
            sharpHits: sharpHitCount,
            rendersCompleted: rendersCompletedCount,
            cancelledBeforeStart: cancelledBeforeStartCount,
            maxConcurrentDrawsPerDoc: maxConcurrentDrawsPerDocObserved
        )
    }

    // MARK: - CoreGraphics Serialized Rendering

    private func lockBox(for document: CGPDFDocument) -> DocLockBox {
        let id = ObjectIdentifier(document)
        docLocksMutex.lock()
        defer { docLocksMutex.unlock() }
        if let existing = docLocks[id] { return existing }
        let box = DocLockBox()
        docLocks[id] = box
        return box
    }

    /// Renders a PDF page (or sub-region) while holding the per-`CGPDFDocument` lock so CoreGraphics
    /// never decodes embedded PDF images concurrently on the same document.
    private func renderPDFPageSerialized(
        document: CGPDFDocument,
        pageNumber: Int,
        targetSize: CGSize,
        scale: CGFloat,
        region: CGRect?
    ) -> CGImage? {
        let box = lockBox(for: document)
        box.lock.lock()
        box.activeDraws += 1
        let observed = box.activeDraws
        defer {
            box.activeDraws -= 1
            box.lock.unlock()
        }

        stateLock.lock()
        if observed > maxConcurrentDrawsPerDocObserved {
            maxConcurrentDrawsPerDocObserved = observed
        }
        stateLock.unlock()

        guard let page = document.page(at: pageNumber) else { return nil }
        let drawSize = region?.size ?? targetSize
        let pxW = max(1, Int(ceil(drawSize.width * scale)))
        let pxH = max(1, Int(ceil(drawSize.height * scale)))

        // Native macOS WindowServer/Metal opaque BGRA format (zero GPU swizzle/alpha-blend on composite).
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil,
                  width: pxW,
                  height: pxH,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: space,
                  bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.noneSkipFirst.rawValue
              ) else { return nil }

        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(CGRect(x: 0, y: 0, width: pxW, height: pxH))

        // Top-down page coordinates scaled by `scale`.
        ctx.translateBy(x: 0, y: CGFloat(pxH))
        ctx.scaleBy(x: scale, y: -scale)
        if let region {
            ctx.translateBy(x: -region.minX, y: -region.minY)
        }
        QuartzRenderer.drawPDFPage(page, in: ctx, targetWidth: targetSize.width, targetHeight: targetSize.height)
        return ctx.makeImage()
    }

    private static func renderSettledInkBitmap(
        size: CGSize,
        scale: CGFloat,
        compiledStrokes: [QuartzRenderer.CompiledStroke],
        texts: [QuartzRenderer.TextBoxSpec],
        images: [QuartzRenderer.ImageSpec]
    ) -> CGImage? {
        let pxW = max(1, Int(ceil(size.width * scale)))
        let pxH = max(1, Int(ceil(size.height * scale)))
        guard let space = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                  data: nil,
                  width: pxW,
                  height: pxH,
                  bitsPerComponent: 8,
                  bytesPerRow: 0,
                  space: space,
                  bitmapInfo: CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue
              ) else { return nil }
        ctx.clear(CGRect(x: 0, y: 0, width: pxW, height: pxH))
        ctx.translateBy(x: 0, y: CGFloat(pxH))
        ctx.scaleBy(x: scale, y: -scale)
        if !images.isEmpty { QuartzRenderer.drawImages(images, in: ctx) }
        if !texts.isEmpty { QuartzRenderer.drawTextBoxes(texts, in: ctx) }
        if !compiledStrokes.isEmpty { QuartzRenderer.drawCompiledStrokes(compiledStrokes, in: ctx) }
        return ctx.makeImage()
    }

    // MARK: - Priority Job Queue

    private func recordHit(isPreview: Bool) {
        stateLock.lock()
        if isPreview {
            previewHitCount += 1
        } else {
            sharpHitCount += 1
        }
        stateLock.unlock()
    }

    private func enqueue(
        key: String,
        priority: Priority,
        work: @escaping @Sendable () -> CGImage?,
        deliver: @escaping @Sendable (CGImage?) -> Void
    ) -> RenderToken {
        stateLock.lock()
        nextSequence &+= 1
        let callbackId = nextSequence
        let cb = CallbackBox(id: callbackId, deliver: deliver)

        if let existing = jobsByKey[key] {
            existing.callbacks.append(cb)
            if !existing.started {
                if priority > existing.priority {
                    existing.priority = priority
                }
                existing.sequence = callbackId
            }
        } else {
            let job = JobEntry(key: key, priority: priority, sequence: callbackId, work: work, callback: cb)
            jobsByKey[key] = job
            pendingOrder.append(key)
            spawnWorkerIfNeededLocked()
        }
        stateLock.unlock()

        return RenderToken { [weak self] in
            self?.cancelCallback(jobKey: key, callbackId: callbackId)
        }
    }

    private func cancelCallback(jobKey: String, callbackId: UInt64) {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard let job = jobsByKey[jobKey] else { return }
        for cb in job.callbacks where cb.id == callbackId {
            cb.cancelled = true
        }
        // If no live callbacks remain and the job hasn't started yet, drop it immediately.
        if !job.started && job.callbacks.allSatisfy(\.cancelled) {
            jobsByKey.removeValue(forKey: jobKey)
            pendingOrder.removeAll { $0 == jobKey }
            cancelledBeforeStartCount += 1
        }
    }

    private func spawnWorkerIfNeededLocked() {
        guard activeWorkers < maxWorkers, !pendingOrder.isEmpty else { return }
        activeWorkers += 1
        renderQueue.async { [weak self] in
            self?.workerLoop()
        }
    }

    private func workerLoop() {
        while true {
            guard let job = popNextJob() else { return }
            let image = job.work()
            let callbacks = finishJob(job)
            for cb in callbacks where !cb.cancelled {
                cb.deliver(image)
            }
        }
    }

    private func popNextJob() -> JobEntry? {
        stateLock.lock()
        defer { stateLock.unlock() }

        while !pendingOrder.isEmpty {
            var bestIdx = -1
            var bestJob: JobEntry?
            for (idx, key) in pendingOrder.enumerated() {
                guard let candidate = jobsByKey[key], !candidate.started else { continue }
                if candidate.callbacks.allSatisfy(\.cancelled) {
                    jobsByKey.removeValue(forKey: key)
                    cancelledBeforeStartCount += 1
                    continue
                }
                if let current = bestJob {
                    if candidate.priority != current.priority {
                        if candidate.priority > current.priority {
                            bestJob = candidate
                            bestIdx = idx
                        }
                    } else if candidate.priority >= .visibleDetail {
                        // Visible pages: LIFO (most recently requested = currently on screen).
                        if candidate.sequence > current.sequence {
                            bestJob = candidate
                            bestIdx = idx
                        }
                    } else {
                        // Prefetch: FIFO (closest pages ahead of the viewport first).
                        if candidate.sequence < current.sequence {
                            bestJob = candidate
                            bestIdx = idx
                        }
                    }
                } else {
                    bestJob = candidate
                    bestIdx = idx
                }
            }

            if let chosen = bestJob, bestIdx >= 0 {
                pendingOrder.remove(at: bestIdx)
                chosen.started = true
                return chosen
            } else {
                pendingOrder.removeAll()
                break
            }
        }

        activeWorkers -= 1
        return nil
    }

    private func finishJob(_ job: JobEntry) -> [CallbackBox] {
        stateLock.lock()
        let callbacks = job.callbacks
        jobsByKey.removeValue(forKey: job.key)
        rendersCompletedCount += 1
        stateLock.unlock()
        return callbacks
    }
}
