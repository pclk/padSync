import Foundation
import UIKit

/// What the editor draws for a section's printed content (plan §6.2, Phase 4):
///
/// 1. the revision's **canonical artifact** if there is one, here or on the Worker: the vector PDF
///    of the layout every device with ink on this revision draws;
/// 2. otherwise, for a page of HTML, the one this device makes with the same renderer as the Mac
///    (`make`, PageMaker), offered to the Worker (kept and offered later when offline). Its skeleton
///    shows meanwhile (`outline`, PageSkeleton);
/// 3. otherwise this device's own layout (NativePageLayout), and, once the page has ink, that
///    layout becomes the revision's artifact in the same way.
///
/// If another producer's arrived first, the page draws theirs.
@MainActor
enum PrintedContent {
    /// By row stamp and place: a revision is a SHA-256 of canonical JSON, too much to redo for every
    /// page each time the column lays out.
    private static var revisions: [String: String] = [:]

    static func revision(_ section: Entity, index: Int) -> String {
        let key = "\(section.id)|\(section.hlc)|\(index)"
        if let hit = revisions[key] { return hit }
        let rev = LayoutRevision.revision(section.data, index: index)
        if revisions.count > 20_000 { revisions.removeAll() }
        revisions[key] = rev
        return rev
    }

    /// A notebook opened: its pages' revisions worked out and their artifacts read off the main thread,
    /// so scrolling to any page draws it at once. Then its lessons that aren't here yet are fetched, in
    /// order, so only the first one read is waited for.
    static func warm(_ sections: [Entity]) {
        let items = sections.enumerated().map { (i, s) in (s.id, s.hlc, i, s.data) }
        warming?.cancel()
        warming = Task.detached(priority: .utility) {
            var made: [(String, String)] = []
            for (id, hlc, i, data) in items where LayoutRevision.hasPrintedContent(data) {
                made.append(("\(id)|\(hlc)|\(i)", LayoutRevision.revision(data, index: i)))
            }
            LayoutArtifacts.warm(made.map(\.1))
            // Their PDFs parsed too, so mounting a page never opens one on the main thread.
            ArtifactView.Document.prepare(made.compactMap { LayoutArtifacts.cached($0.1)?.pdf })
            await MainActor.run {
                for (k, r) in made { revisions[k] = r }
                for r in made.map(\.1) { if let a = LayoutArtifacts.cached(r) { noteContentHeight(a) } }
            }
            let lessons = Set(items.filter { $0.3["html"]?["body"]?.string != nil }.map { "\($0.0)|\($0.1)|\($0.2)" })
            for (key, rev) in made where lessons.contains(key) && LayoutArtifacts.cached(rev) == nil {
                guard !Task.isCancelled else { return }
                guard let art = await artifact(rev) else { continue }
                ArtifactView.Document.prepare([art.pdf])
                // One on screen by now knows its height, with its lines open.
                await MainActor.run { if heights[rev] == nil { noteContentHeight(art) } }
            }
        }
    }
    private static var warming: Task<Void, Never>?

    static func hasContent(_ section: Entity) -> Bool { LayoutRevision.hasPrintedContent(section.data) }

    /// The revision's artifact: kept here, or fetched when signed in. Nil when there's none yet.
    static func artifact(_ rev: String) async -> LayoutArtifact? {
        if let here = LayoutArtifacts.cached(rev) { return here }
        // Once, for a page on screen and the same one fetched ahead.
        if let task = fetching[rev] { return await task.value }
        let task = Task<LayoutArtifact?, Never> {
            guard await Server.signedIn() else { return nil }
            return await LayoutArtifacts.load(rev, transport: HTTPTransport())
        }
        fetching[rev] = task
        defer { fetching[rev] = nil }
        return await task.value
    }
    private static var fetching: [String: Task<LayoutArtifact?, Never>] = [:]

    /// The shape of a page of HTML, to show and to lay the notebook out by until it has a layout.
    static func outline(_ section: Entity, index: Int) -> PageOutline? {
        guard let html = section.data["html"], let body = html["body"]?.string else { return nil }
        let rev = revision(section, index: index)
        if let hit = outlines[rev] { return hit }
        let made = PageOutline(body: body, css: html["css"]?.string ?? "", column: FoldSheet.column(of: section.data), rows: section.data["compactRows"]?.bool != true)
        if outlines.count >= 200 { outlines.removeAll() }
        outlines[rev] = made
        return made
    }
    private static var outlines: [String: PageOutline] = [:]

    /// Whether this device lays the page out as the Mac would (PageMaker): a page of HTML.
    static func makesHere(_ section: Entity) -> Bool { section.data["html"]?["body"]?.string != nil }

    /// The page as laid out here with the Mac's renderer, or with `sheet` what its drop-downs hold: another
    /// device's if there is one after all. Drawn from now on, and offered to the others.
    /// `urgent`: it's being looked at, so before what's made ahead.
    static func make(_ section: Entity, index: Int, sheet: Bool = false, urgent: Bool = false) async -> LayoutArtifact? {
        guard makesHere(section) else { return nil }
        let page = revision(section, index: index), rev = sheet ? FoldSheet.revision(of: page) : page
        if urgent { PageMaker.shared.hurry(rev) }
        if let task = making[rev] { return await task.value }
        let task = Task<LayoutArtifact?, Never> {
            if let existing = await artifact(rev) { return existing }
            guard let made = await PageMaker.shared.make(section, index: index, rev: rev, sheet: sheet) else { return nil }
            return await Task.detached(priority: .userInitiated) { try? LayoutArtifacts.storePending(rev, pdf: made.pdf, geometry: made.geometry) }.value
        }
        making[rev] = task
        let out = await task.value
        making[rev] = nil
        if LayoutArtifacts.isPending(rev) { Task { await sendPending() } }
        return out
    }

    /// This device's own layout of the page, as an artifact (PDF and geometry), kept as its own.
    static func ownLayout(_ section: Entity, index: Int, rev: String) async -> (pdf: Data, geometry: ArtifactGeometry)? {
        if let kept = LayoutArtifacts.own(rev), let pdf = try? Data(contentsOf: kept.pdf) { return (pdf, kept.geometry) }
        guard let made = NativePageLayout.make(section, index: index) else { return nil }
        try? LayoutArtifacts.storeOwn(rev, pdf: made.pdf, geometry: made.geometry)
        return (made.pdf, made.geometry)
    }

    /// The native layout to draw now, when the page has no artifact (made once per revision).
    static func nativeOwn(_ section: Entity, index: Int, rev: String) -> LayoutArtifact? {
        if let kept = LayoutArtifacts.own(rev), kept.geometry.producer == NativePageLayout.producer(of: section) { return kept }
        guard let made = NativePageLayout.make(section, index: index) else { return nil }
        return try? LayoutArtifacts.storeOwn(rev, pdf: made.pdf, geometry: made.geometry)
    }

    /// Revisions being made into artifacts here, so two views of one section don't both make it.
    private static var making: [String: Task<LayoutArtifact?, Never>] = [:]

    /// Makes this device's layout the revision's artifact (a page that has ink and none yet), offers
    /// it, and returns the artifact to draw: ours, or the producer's that came first.
    /// Profiling: today's renderer measured alone.
    static var adoptionPaused = false

    static func adopt(_ section: Entity, index: Int, rev: String) async -> LayoutArtifact? {
        guard !adoptionPaused else { return nil }
        // Never its bare text, which stands in until it's laid out.
        if makesHere(section) { return await make(section, index: index, urgent: true) }
        if let task = making[rev] { return await task.value }
        let task = Task<LayoutArtifact?, Never> {
            if let existing = await artifact(rev) { return existing }
            guard let produced = await ownLayout(section, index: index, rev: rev) else { return nil }
            // The section may have changed while it rendered: an artifact is only for what it measured.
            guard revision(section, index: index) == rev else { return nil }
            guard await Server.signedIn() else {
                return try? LayoutArtifacts.storePending(rev, pdf: produced.pdf, geometry: produced.geometry)
            }
            switch await LayoutArtifacts.upload(rev, pdf: produced.pdf, geometry: produced.geometry, transport: HTTPTransport()) {
            case .stored: return LayoutArtifacts.cached(rev)
            case .existing: return await LayoutArtifacts.load(rev, transport: HTTPTransport())
            case .failed: return try? LayoutArtifacts.storePending(rev, pdf: produced.pdf, geometry: produced.geometry)
            }
        }
        making[rev] = task
        let out = await task.value
        making[rev] = nil
        return out
    }

    /// Offers what was made offline (on foreground and after a sync). Pages drawing a revision that
    /// another producer's artifact replaced are told, to draw that one.
    static func sendPending() async {
        // One at a time: sent twice at once, the second would find the first and give ours up.
        if sending { sendAgain = true; return }
        sending = true
        defer { sending = false }
        repeat {
            sendAgain = false
            guard !LayoutArtifacts.pendingRevisions().isEmpty, await Server.signedIn() else { return }
            let replaced = await LayoutArtifacts.sendPending(transport: HTTPTransport())
            if !replaced.isEmpty { NotificationCenter.default.post(name: replaced_, object: nil, userInfo: ["revisions": replaced]) }
        } while sendAgain
    }
    private static var sending = false, sendAgain = false

    /// Content heights of artifacts seen, by revision, so unmounted sections lay out at their real
    /// height without reading files.
    private static var heights: [String: CGFloat] = [:]

    static func noteContentHeight(_ art: LayoutArtifact) { heights[art.revision] = art.geometry.contentHeight }
    /// As it shows with lines open (PadData.PageOpening).
    static func note(height: CGFloat, for rev: String) { heights[rev] = height }

    static func cachedContentHeight(_ section: Entity, index: Int) -> CGFloat? {
        let rev = revision(section, index: index)
        if let h = heights[rev] { return h }
        guard let art = LayoutArtifacts.cached(rev) else { return nil }
        noteContentHeight(art)
        return art.geometry.contentHeight
    }

    /// Posted with `revisions` whose artifact changed under open pages.
    static let replaced_ = Notification.Name("padsync.artifactsReplaced")
}
