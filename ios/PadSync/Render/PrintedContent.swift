import Foundation
import UIKit

/// What the editor draws for a section's printed content (plan §6.2, Phase 4):
///
/// 1. the revision's **canonical artifact** if there is one, here or on the Worker: the vector PDF
///    of the layout every device with ink on this revision draws;
/// 2. otherwise this device's own layout (`BlockRenderer` until Phase 12 removes WebKit, then the
///    native layout), and, once the page has ink, that layout becomes the revision's artifact:
///    made here and offered to the Worker (kept and offered later when offline). If another
///    producer's arrived first, the page draws theirs.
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
    /// so scrolling to any page draws it at once.
    static func warm(_ sections: [Entity]) {
        let items = sections.enumerated().map { (i, s) in (s.id, s.hlc, i, s.data) }
        Task.detached(priority: .utility) {
            var made: [(String, String)] = []
            for (id, hlc, i, data) in items where LayoutRevision.hasPrintedContent(data) {
                made.append(("\(id)|\(hlc)|\(i)", LayoutRevision.revision(data, index: i)))
            }
            LayoutArtifacts.warm(made.map(\.1))
            await MainActor.run {
                for (k, r) in made { revisions[k] = r }
                for r in made.map(\.1) { if let a = LayoutArtifacts.cached(r) { noteContentHeight(a) } }
            }
        }
    }

    static func hasContent(_ section: Entity) -> Bool { LayoutRevision.hasPrintedContent(section.data) }

    /// The revision's artifact: kept here, or fetched when signed in. Nil when there's none yet.
    static func artifact(_ rev: String) async -> LayoutArtifact? {
        if let here = LayoutArtifacts.cached(rev) { return here }
        guard await Server.signedIn() else { return nil }
        return await LayoutArtifacts.load(rev, transport: HTTPTransport())
    }

    /// How this device lays a page out when it has no artifact: WebKit's renderer while the app
    /// ships it (the transition), the native layout after (and with `-nativeLayout`).
    static var native: Bool = BlockRenderer.removed || ProcessInfo.processInfo.arguments.contains("-nativeLayout")

    /// This device's own layout of the page, as an artifact (PDF and geometry), kept as its own.
    static func ownLayout(_ section: Entity, index: Int, rev: String) async -> (pdf: Data, geometry: ArtifactGeometry)? {
        if let kept = LayoutArtifacts.own(rev), let pdf = try? Data(contentsOf: kept.pdf) { return (pdf, kept.geometry) }
        if native {
            guard let made = NativePageLayout.make(section, index: index) else { return nil }
            try? LayoutArtifacts.storeOwn(rev, pdf: made.pdf, geometry: made.geometry)
            return (made.pdf, made.geometry)
        }
        guard let produced = try? await BlockRenderer.shared.produceArtifact(section, index: index) else { return nil }
        return (produced.pdf, produced.geometry)
    }

    /// The native layout to draw now, when the page has no artifact (made once per revision).
    static func nativeOwn(_ section: Entity, index: Int, rev: String) -> LayoutArtifact? {
        if let kept = LayoutArtifacts.own(rev) { return kept }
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
        guard !LayoutArtifacts.pendingRevisions().isEmpty, await Server.signedIn() else { return }
        let replaced = await LayoutArtifacts.sendPending(transport: HTTPTransport())
        if !replaced.isEmpty { NotificationCenter.default.post(name: replaced_, object: nil, userInfo: ["revisions": replaced]) }
    }

    /// Content heights of artifacts seen, by revision, so unmounted sections lay out at their real
    /// height without reading files.
    private static var heights: [String: CGFloat] = [:]

    static func noteContentHeight(_ art: LayoutArtifact) { heights[art.revision] = art.geometry.contentHeight }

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
