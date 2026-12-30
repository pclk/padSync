import GRDB
import PencilKit
import SwiftUI
import UIKit

/// The notebook as one zoomable column of sections, 24 pt apart (NotebookEditor.tsx). Only the
/// sections near the viewport exist as views. Reports where the iPad is (presence), so a Mac
/// following it keeps up, and remembers the place per notebook.
@MainActor
final class NotebookViewController: UIViewController, UIScrollViewDelegate {
    /// The side panel (SidePanel.swift) and its shadow container, while one shows.
    var sidePanel: (UIViewController, UIView)?

    /// The panels' callbacks call `dismiss`: with the side panel open, that closes it.
    override func dismiss(animated flag: Bool, completion: (() -> Void)? = nil) {
        if presentedViewController == nil, sidePanel != nil {
            closeSidePanel(animated: flag)
            completion?()
            return
        }
        super.dismiss(animated: flag, completion: completion)
    }
    static let gap: CGFloat = 24

    let context: EditorContext
    let scrollView = UIScrollView()
    private let column = UIView()
    private var sections: [Entity] = []
    private var heights: [String: CGFloat] = [:]
    private var tops: [CGFloat] = []
    /// Each section's top at the last layout, to keep the page still when sections above resize.
    private var laidOut: [String: CGFloat] = [:]
    /// Sections whose height came from a mounted view (with its ink), not the estimate.
    private var measured: Set<String> = []
    /// "Questions only" (plan 7.2b, questionColumn in src/lib/pack.ts): each run of pages the pack's
    /// page map says aren't questions folds into one bar. Folded pages keep their ids, coordinates
    /// and ink; they just aren't laid out. Kept per notebook on this device, as the web keeps it.
    private var questionsOnly = false
    private var packMap: [String: PackPage] = [:]
    private var expandedRuns: Set<String> = []
    /// Folded section ids, and the bars (by run key) standing in for them.
    private var folded: Set<String> = []
    private var runBars: [String: UIButton] = [:]
    private var questionsKey: String { "padsync.questionsOnly.\(context.notebookId)" }
    private(set) var views: [String: SectionView] = [:]
    /// Pages in range waiting for their view (plan 13.2): a section view (its PencilKit canvas
    /// above all) takes a few ms to make, so a zoom out or a fling that brings many pages in makes
    /// them over several frames, nearest the screen first, within `mountBudget` a frame. Until then
    /// each shows its paper (a placeholder), so no page is ever a gap.
    private var placeholders: [String: PaperView] = [:]
    private var mountLink: CADisplayLink?
    /// Time spent mounting in this frame, counted from the frame's first step.
    private var mountSpent: CFTimeInterval = 0
    private var mountFrameStart: CFTimeInterval = 0
    static let mountBudget: CFTimeInterval = 0.004
    /// Mounting's steps and their recent cost, to tell whether the next fits this frame. On an
    /// iPhone 16 Pro making a page's view and putting it in the column took 4 and 2.5 ms, a removal
    /// about 1 (plan 13.2): together they missed the frame, so each waits for room in one.
    enum MountStep { case make, add, unmount, canvas }
    private var mountCost: [MountStep: CFTimeInterval] = [:]
    /// Pages whose view is made but not yet in the column (made in one frame, added in a later one).
    private var staged: [String: SectionView] = [:]
    private var observation: Task<Void, Never>?
    /// Dialogue mode (src/lib/dialogue.ts): its synced rows, whether it's on, the listening device's phase.
    private var dialogueObservation: Task<Void, Never>?
    /// The notebook's handwriting layers (FT-037), as synced on its row.
    private var layerObservation: Task<Void, Never>?
    fileprivate var inkLayers: [InkLayers.Layer] = InkLayers.layers(notebook: nil)
    private var dialogue: (on: Bool, phase: String) = (false, "off")
    private var dialogueRows: [Entity] = []
    /// The last status the device running the dialogue sent as a room frame (it beats its row here).
    private var dialogueFrame: JSONValue?
    private let subtitles = DialogueSubtitleView()
    private var restored = false
    private lazy var activity = NotebookActivity(context: context)
    private var presenceTimer: Timer?
    private var lastPresence = Date.distantPast
    /// Live follow frames (sendLiveView).
    private let roomViewTimer = PreviewThrottle()
    private let localViewTimer = PreviewThrottle()
    private var lastSectionId: String?
    /// The Handoff activity for this notebook (Handoff.swift): current while the editor shows.
    private var handoff: NSUserActivity?
    private var fitted = false
    /// The width the zoom was last fitted to, and the column point at the viewport's top-left
    /// then, so a rotation or window resize keeps the reading position.
    private var layoutWidth: CGFloat = 0
    private var reading = CGPoint.zero
    private var scrollToSection: String?
    /// Where a link asked to open (plan 5.3): wins over the saved position once its section is here;
    /// a section still syncing is waited for briefly, a missing one keeps the local bookmark.
    private var pendingTarget: (target: RouteTarget, at: Date)?
    /// Counts the section on screen as read once it has stayed there (ReadingPosition).
    private var readTimer: Task<Void, Never>?
    private let addButton = UIButton(configuration: .plain())
    /// Which section is current (index, count), for the page menu.
    private(set) var position = (index: 0, count: 0)
    /// Back to the library.
    var onClose: () -> Void = {}
    /// The reader's Cards button: this notebook's cards (the web's /cards?notebook=<id>).
    var onCards: () -> Void = {}
    /// Another notebook, from Contents' recent notebooks.
    var onOpenNotebook: (String) -> Void = { _ in }
    var notebookTitle: () -> String = { "" } { didSet { updateReaderBar() } }
    private var readerBar: ReaderBar?
    private var previousPlace: (id: String, offsetY: CGFloat, x: CGFloat, zoom: CGFloat)?

    /// The notebook's `reading` (src/lib/reading.ts): a book whose AI may be in reading mode.
    var notebookReading: () -> JSONValue? = { nil }
    /// The notebook's `paper` (src/lib/paper.ts): what new pages are printed on.
    var notebookPaper: () -> JSONValue? = { nil }
    /// The notebook's `exam` (src/lib/exams.ts): while a timed paper runs, AI help stays away (plan 7.4).
    var notebookExam: () -> JSONValue? = { nil } {
        didSet {
            if Exam.refusal(.reply, exam: notebookExam()) != nil {
                for section in views.values { section.closePractice() }
            }
            if (oldValue()?.object == nil) != (notebookExam()?.object == nil) { viewIfLoaded?.setNeedsLayout() }
            overlay?.refreshDial()
        }
    }
    /// The prompt menu: none while a timed paper is being sat, the reading prompts for a book in
    /// reading mode, else the iPad's own.
    private var prompts: [ChatPrompt] {
        if Exam.isActiveTimed(notebookExam()) { return [] }
        return notebookReading()?["companion"]?.bool == true ? ChatPrompt.reading : settings.settings.prompts
    }

    /// The one exam policy (plan 3.12, 7.4): says why an action is refused, and refuses it.
    /// Hands the sections the exam policy (their Reveal solution asks it).
    private func shareRefusal() {
        context.refusal = { [weak self] action in Exam.refusal(action, exam: self?.notebookExam()) }
    }

    private func refused(_ action: Exam.Action) -> Bool {
        guard let why = Exam.refusal(action, exam: notebookExam()) else { return false }
        note(why, seconds: 2)
        return true
    }
    private(set) var overlay: ControlsOverlay!
    let watcher = TouchWatcher()
    private let settings = DeviceSettingsStore.shared
    private var previousKind = ToolKind.pen
    // The lasso being drawn (overlay coordinates), by a held finger or the Pencil.
    private var loopPoints: [CGPoint] = []
    private var lassoing = false
    private let pencilLasso = PencilLassoRecognizer()
    /// The painter: the Pencil recolours the strokes it passes over.
    private let pencilPaint = PencilLassoRecognizer()
    /// A painter stroke under way: each section's ink before it, and where the Pencil was last.
    private var paint: (before: [String: PKDrawing], last: CGPoint?)?
    /// Copied ink (section coordinates, with its box), kept while the app runs, so it can be
    /// pasted into another section or notebook.
    private static var clipboard: (strokes: [PKStroke], images: [JSONValue], box: CGRect)?
    /// The system clipboard's count when `clipboard` was filled: another since is a newer copy.
    private static var clipboardCount = 0
    /// While pasting, a tap (finger or Pencil) on the page puts the copied ink there.
    private let pasteTap = UITapGestureRecognizer()
    private let pasteBar = UIButton(configuration: .filled())
    /// The prompt fan a held finger points into, and where it pressed.
    private var heldFan: (press: CGPoint, far: CGFloat)?
    private var dragStart: PKDrawing?
    /// The selected ink, floating above the page while it's dragged.
    private var dragFloat: UIImageView?
    /// A handle resize under way: where the box is now, whether it sits snapped at its first size,
    /// and the size shown beside it.
    private var resizeTo: CGRect?
    private var resizeSnapped = false
    private var sizeReadout: UILabel?
    /// The open crop frame, the picture it crops, and its bar of Reset, Cancel and Crop.
    private var crop: (view: CropView, sectionId: String, imageId: String, bar: UIView)?
    private let lassoAsk = FanPress()
    private let lassoEdit = FanPress()
    private let recorder = VoiceRecorder()
    private var recorderBar: RecorderBar?
    private let pencilFan = FanPress()
    private let gestureFan = FanPress()
    /// Pencil Pro haptics; on other Pencils and fingers they do nothing.
    private lazy var haptics = UICanvasFeedbackGenerator(view: view)
    private let hover = UIHoverGestureRecognizer()
    private let hoverRing = HoverRingView()
    /// Where the Pencil was last seen (view coordinates), for where haptics play.
    private var lastPencil: CGPoint?
    /// A barrel roll over the selection box: the roll it started from, the ink before it, the turn.
    private var roll: (base: CGFloat, start: PKDrawing?, angle: CGFloat)?

    init(context: EditorContext) {
        self.context = context
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func didReceiveMemoryWarning() {
        super.didReceiveMemoryWarning()
        // Artifact tiles draw again as they're seen (plan 4.9).
        for v in views.values { v.purgeArtifactTiles() }
        LayoutArtifacts.purgeParsed()
        PageMaker.shared.release()
        CanvasPool.drain()
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemGroupedBackground
        scrollView.delegate = self
        scrollView.minimumZoomScale = 0.5
        scrollView.maximumZoomScale = ZoomFit.maximum
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.alwaysBounceVertical = true
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.delaysContentTouches = false
        // Tapping the status bar area mustn't fling you to the first page.
        scrollView.scrollsToTop = false
        scrollView.frame = view.bounds
        scrollView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(scrollView)
        scrollView.addSubview(column)

        // The web's dashed "Blank page" button below the last section.
        var add = UIButton.Configuration.plain()
        add.title = "Blank page"
        add.image = UIImage(systemName: "plus")
        add.imagePadding = 8
        add.baseForegroundColor = UIColor(hex: "#64748b")
        add.contentInsets = NSDirectionalEdgeInsets(top: 16, leading: 32, bottom: 16, trailing: 32)
        add.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { a in
            var a = a
            a.font = .systemFont(ofSize: 16, weight: .medium)
            return a
        }
        addButton.configuration = add
        addButton.layer.cornerRadius = 16
        addButton.layer.borderWidth = 2
        addButton.layer.borderColor = UIColor(hex: "#cbd5e1")!.cgColor
        // A dashed border needs a shape layer; a solid light one reads the same at this size.
        addButton.addAction(UIAction { [weak self] _ in self?.addSectionAtEnd() }, for: .primaryActionTriggered)
        addButton.accessibilityLabel = "Add a blank page"
        column.addSubview(addButton)
        addButton.isHidden = context.readOnly

        // Pencil never scrolls; fingers scroll and pinch, and their taps and holds are gestures.
        scrollView.panGestureRecognizer.allowedTouchTypes = [UITouch.TouchType.direct.rawValue as NSNumber]
        context.tool = settings.settings.tool
        // A stroke being written holds sync back (at most 3 s), so its send doesn't land mid-stroke.
        // Erasing doesn't: each erased stroke goes at once, as the "Erase and move" delay says.
        context.sync.isInking = { [weak context] in
            guard let context else { return false }
            return !context.inking.isEmpty && context.tool.kind != .eraser
        }
        context.onNote = { [weak self] text in self?.note(text, seconds: 3) }
        context.onSelectionDrag = { [weak self] v, d, state in self?.dragSelection(v, by: d, state: state) }
        context.onSelectionResize = { [weak self] v, h, d, state in self?.resizeSelection(v, h, by: d, state: state) }
        setUpControls()
        if context.readOnly {
            setUpReader()
        } else {
            view.addInteraction(pencil)
        }
        observeSections()
        guard !context.readOnly else { return }
        subtitles.frame = view.bounds
        subtitles.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(subtitles)
        observeDialogue()
        observeLayers()
    }

    /// The iPhone's reader: the controls and every editing gesture are off, so fingers only scroll
    /// and zoom; a close button and the notebook's cards take the controls' place.
    private func setUpReader() {
        overlay.isHidden = true
        for g in [watcher, pencilLasso, pencilPaint, pasteTap, hover] as [UIGestureRecognizer] { g.isEnabled = false }
        // Fingers draw nothing here, so the scroll view takes every touch, the Pencil's too.
        scrollView.panGestureRecognizer.allowedTouchTypes = [UITouch.TouchType.direct.rawValue, UITouch.TouchType.pencil.rawValue].map { $0 as NSNumber }
        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(zoomReader(_:)))
        doubleTap.numberOfTapsRequired = 2
        scrollView.addGestureRecognizer(doubleTap)
        let bar = ReaderBar(close: { [weak self] in self?.onClose() },
                            contents: { [weak self] in self?.showContents() },
                            returnToPlace: { [weak self] in self?.returnToPlace() },
                            cards: { [weak self] in self?.onCards() })
        readerBar = bar
        updateReaderBar()
        bar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(bar)
        // The buttons get a strip of their own and the pages start under it, so nothing is covered.
        scrollView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            bar.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 12),
            bar.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -12),
            bar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 4),
            bar.heightAnchor.constraint(equalToConstant: 52),
            scrollView.topAnchor.constraint(equalTo: bar.bottomAnchor, constant: 8),
            scrollView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            scrollView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            scrollView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
    }

    @objc private func zoomReader(_ gesture: UITapGestureRecognizer) {
        let fit = ZoomFit.fit(width: view.bounds.width)
        let scale = scrollView.zoomScale > fit + 0.01 ? fit : min(scrollView.maximumZoomScale, fit * 2.5)
        let point = gesture.location(in: column)
        let w = scrollView.bounds.width / scale, h = scrollView.bounds.height / scale
        scrollView.zoom(to: CGRect(x: point.x - w / 2, y: point.y - h / 2, width: w, height: h),
                        animated: !UIAccessibility.isReduceMotionEnabled)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        // Fit the page width; 1:1 on the 13" in landscape, smaller in portrait or a narrow window.
        let width = view.bounds.width
        if width > 0, !fitted {
            fitted = true
            layoutWidth = width
            scrollView.minimumZoomScale = ZoomFit.minimum(width: width)
            scrollView.zoomScale = ZoomFit.fit(width: width)
        } else if width > 0, abs(width - layoutWidth) > 0.5 {
            refit(to: width)
            return
        }
        layoutColumn()
    }

    /// Rotation, Split View or Stage Manager changed the width: refit the zoom if the page filled
    /// the old width (else keep the user's zoom), then put the same column point back at the top.
    private func refit(to width: CGFloat) {
        // Setting the zoom scrolls (and updates `reading`), so hold on to the position first.
        let anchor = reading
        let zoom = ZoomFit.refit(zoom: scrollView.zoomScale, oldWidth: layoutWidth, newWidth: width)
        layoutWidth = width
        scrollView.minimumZoomScale = ZoomFit.minimum(width: width)
        scrollView.zoomScale = zoom
        layoutColumn()
        scrollView.contentOffset = ZoomFit.offset(reading: anchor, zoom: zoom, viewport: scrollView.bounds.size,
                                                  contentHeight: column.bounds.height)
        mountVisible()
        placeLassoCircle()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        handoff?.invalidate()
        handoff = nil
        // Closing: written now, so whoever opens it next (here or on the Mac) reads this place.
        savePosition(now: true)
        presenceTimer?.invalidate()
        // Only while no other notebook has taken the screen: opening notebook B closes A after B
        // appeared, and A's place written then would send a following Mac back to A.
        if Self.onScreen == nil || Self.onScreen === self { publishPresence(now: true) }
        if Self.onScreen === self { Self.onScreen = nil }
    }

    /// Include the very last stroke in the push before suspension.
    static func finishWriting() {
        onScreen?.views.values.forEach { $0.finishWriting() }
    }

    func stop() {
        views.values.forEach { $0.finishWriting() }
        #if DEBUG
        PencilOutcomeRecorder.shared.editorClosed(database: context.database)
        LatencyProbe.shared.write()
        #endif
        observation?.cancel()
        growing?.cancel()
        readTimer?.cancel()
        dialogueObservation?.cancel()
        layerObservation?.cancel()
        context.sync.socket?.onDialogue = { _ in }
        context.sync.socket?.onCallout = { _ in }
        views.values.forEach { $0.teardown() }
        staged.values.forEach { $0.teardown() }
        staged = [:]
        mountLink?.invalidate()
        mountLink = nil
        restTimer?.invalidate()
        context.sync.isInking = { false }
    }

    // MARK: Sections

    private func observeSections() {
        let id = context.notebookId, writer = context.database.writer
        observation = Task { [weak self] in
            // Writing a stroke touches the same table as every page in the notebook.
            // Only decode and sort the printed pages when a page itself changed.
            let versions = ValueObservation.trackingConstantRegion { db in
                let rows = try Row.fetchCursor(db, sql: """
                    SELECT id, hlc FROM entity WHERE notebookId = ? AND kind = 'section' AND deleted = 0
                    """, arguments: [id])
                var stamps: [String: String] = [:]
                while let row = try rows.next() { stamps[row["id"]] = row["hlc"] as String }
                return stamps
            }.removeDuplicates().values(in: writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await _ in versions {
                    let rows = try await writer.read { try AppDatabase.liveSections($0, notebookId: id) }
                    guard !Task.isCancelled else { return }
                    self?.update(sections: rows)
                }
            } catch {}
        }
    }

    private func update(sections next: [Entity]) {
        sections = next
        PrintedContent.warm(next)
        for (i, s) in next.enumerated() {
            if let v = views[s.id] {
                if v.section != s { v.apply(section: s) }
            } else if heights[s.id] == nil {
                heights[s.id] = SectionView.baseHeight(s, index: i)
            }
        }
        let live = Set(next.map(\.id))
        for (id, v) in views where !live.contains(id) {
            v.teardown()
            v.removeFromSuperview()
            views[id] = nil
        }
        if !restored, !next.isEmpty, UserDefaults.standard.bool(forKey: questionsKey) {
            questionsOnly = true
            loadPackMap()
        }
        layoutColumn()
        let wasRestored = restored
        if !restored, !next.isEmpty { restorePosition() }
        applyPendingTarget()
        if let id = scrollToSection, let i = sections.firstIndex(where: { $0.id == id }) {
            scrollToSection = nil
            let y = (tops[i] - Self.gap) * scrollView.zoomScale
            scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: max(0, y)), animated: true)
        }
        reportPosition()
        // The first place in this notebook, once its pages are laid out (they can arrive after it appeared).
        if !wasRestored, restored, Self.onScreen === self { publishPresence(now: true) }
        growRows()
    }

    // MARK: Full-height rows for pages already written on (PadData.RowMove)

    private var growing: Task<Void, Never>?
    /// Slides being put at another size (resizeSlides).
    private var sliding: Task<Void, Never>?
    /// Moved, or not to be moved, since the notebook opened: a page that can't be keeps its small lines.
    private var grown = Set<String>()

    /// Drop-downs were small lines when these pages were written on. Each page and its ink move to the
    /// full-height rows in one go, the page being read first, while nothing is under a hand.
    private func growRows() {
        guard !context.readOnly, growing == nil, restored, sections.contains(where: RowMove.waits) else { return }
        growing = Task { [weak self] in
            while !Task.isCancelled, let section = self?.nextToGrow() { await self?.grow(section) }
            self?.growing = nil
        }
    }

    private func nextToGrow() -> Entity? {
        let here = position.index
        return sections.enumerated().filter { RowMove.waits($1) && !grown.contains($1.id) }.min { abs($0.offset - here) < abs($1.offset - here) }?.element
    }

    /// Nothing drawn, dragged, picked up or typed. Just after writing isn't quiet either: the next word is coming.
    private var isQuiet: Bool {
        context.inking.isEmpty && Date.now.timeIntervalSince(context.liftedAt) > 3 && context.selection == nil && !context.pasting && crop == nil
            && !scrollView.isTracking && !scrollView.isDecelerating && !scrollView.isZooming && !views.values.contains(where: \.isTyping)
    }

    private func isStill(_ section: Entity, at index: Int) -> Bool {
        sections.indices.contains(index) && sections[index].id == section.id && sections[index].hlc == section.hlc
    }

    private func layout(_ section: Entity, _ index: Int) async -> RowMove.Layout? {
        guard let page = await PrintedContent.make(section, index: index, urgent: true) else { return nil }
        guard FoldSheet.needed(page.geometry) else { return .init(closed: page.geometry, sheet: page.geometry) }
        guard let sheet = await PrintedContent.make(section, index: index, sheet: true, urgent: true) else { return nil }
        return .init(closed: page.geometry, sheet: sheet.geometry)
    }

    private func grow(_ section: Entity) async {
        let id = section.id, database = context.database
        grown.insert(id)
        guard let index = sections.firstIndex(where: { $0.id == id }) else { return }
        // Revisions are kept by stamp, and this one is another layout.
        var next = RowMove.grown(section)
        next.hlc += "-rows"
        guard let old = await layout(section, index), let new = await layout(next, index) else { return }
        while !Task.isCancelled {
            // Rewritten or moved meanwhile: from the start.
            guard isStill(section, at: index) else { grown.remove(id); return }
            guard isQuiet, views[id]?.saveInk() != false else { try? await Task.sleep(for: .milliseconds(250)); continue }
            guard let read = try? await database.writer.read({ try RowMove.rows($0, section: id) }) else { return }
            let moved = await Task.detached(priority: .userInitiated) { RowMove.moved(section: section, rows: read, from: old, to: new) }.value
            guard let moved else { return }
            guard isStill(section, at: index), isQuiet, !Task.isCancelled, views[id]?.saveInk() != false else { continue }
            do { return try show(moved, of: section, read: read, at: index, taller: new.closed.contentHeight - old.closed.contentHeight) }
            catch is RowMove.Changed { try? await Task.sleep(for: .milliseconds(250)) }
            catch { return }
        }
    }

    /// Stores a page's move and shows it: the page is made again, under a picture of itself until its ink is
    /// back, with what's at the top of the screen where it was.
    private func show(_ moved: RowMove.Moved, of section: Entity, read rows: [Entity], at index: Int, taller: Double) throws {
        let id = section.id, zoom = scrollView.zoomScale
        let cover = views[id]?.isOnScreen == true && view.window != nil ? scrollView.snapshotView(afterScreenUpdates: false) : nil
        staged[id]?.teardown()
        staged[id] = nil
        // First, so nothing on the canvas is stored by the layout that's going. If the move isn't, it comes back.
        unmount(id)
        defer { mountVisible() }
        let saved = try RowMove.save(moved, of: section, read: rows, in: context.database)
        // Steps from before would put ink back where the page no longer has its words.
        view.window?.undoManager?.removeAllActions()
        sections[index] = saved
        let height = Double(heights[id] ?? 0), top = Double(scrollView.contentOffset.y / zoom - tops[index])
        heights[id] = height + moved.shift(height)
        context.writingHeights[id]? += taller
        layoutColumn(holding: id)
        // Only a page the screen starts inside can move what's at its top; layoutColumn holds the rest.
        if top > 0, top < height { scrollView.contentOffset.y += moved.shift(top) * zoom }
        context.sync.requestEditSync(reason: "full-height rows")
        guard let cover else { return }
        cover.isUserInteractionEnabled = false
        cover.frame = scrollView.frame
        view.insertSubview(cover, aboveSubview: scrollView)
        let at = scrollView.contentOffset
        Task { [weak self] in
            for _ in 0..<60 where self?.views[id]?.isSettled != true && self?.scrollView.contentOffset == at { try? await Task.sleep(for: .milliseconds(16)) }
            UIView.animate(withDuration: 0.2) { cover.alpha = 0 } completion: { _ in cover.removeFromSuperview() }
        }
    }

    private static let addButtonHeight: CGFloat = 60

    /// `holding`: a section that just changed height. While any of it is on screen it is what's
    /// held still, so writing at its bottom grows it downwards without moving the ink under the
    /// Pencil (holding the next section instead scrolled the page up by the growth).
    private func layoutColumn(holding: String? = nil) {
        // What's on screen now, to hold in place: the section under a line 30% down the viewport.
        let zoom = scrollView.zoomScale
        let visibleTop = scrollView.contentOffset.y / zoom, visibleBottom = visibleTop + scrollView.bounds.height / zoom
        let probe = (scrollView.contentOffset.y + scrollView.bounds.height * 0.3) / zoom
        let held = holding.flatMap { id in laidOut[id].map { (id, $0) } }
            .flatMap { id, top in top < visibleBottom && top + (heights[id] ?? 0) > visibleTop ? id : nil }
        let anchor = held ?? sections.map(\.id).filter { laidOut[$0] != nil }.last { laidOut[$0]! <= probe }
        var y: CGFloat = Self.gap
        let runs = foldedRuns()
        folded = Set(runs.filter { !$0.open }.flatMap(\.ids))
        for id in folded where views[id] != nil && !context.inking.contains(ObjectIdentifier(views[id]!.canvas)) { unmount(id) }
        var bars: [String: CGFloat] = [:]
        tops = sections.enumerated().map { i, s in
            // A run's bar goes where its first page would be; folded pages take no room.
            if let run = runs.first(where: { $0.ids.first == s.id }) {
                bars[run.key] = y
                y += Self.runBarHeight + Self.gap
            }
            if folded.contains(s.id) { return y }
            defer { y += (heights[s.id] ?? SectionView.baseHeight(s, index: i)) + Self.gap }
            return y
        }
        placeRunBars(runs, at: bars)
        let addSize = addButton.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        addButton.frame = CGRect(x: (SectionView.pageWidth - addSize.width) / 2, y: y,
                                 width: addSize.width, height: Self.addButtonHeight)
        addButton.isHidden = sections.isEmpty || context.readOnly
        if !sections.isEmpty && !context.readOnly { y += Self.addButtonHeight + Self.gap }
        // The column carries the zoom transform, so place it by bounds and center, never frame.
        column.bounds = CGRect(x: 0, y: 0, width: SectionView.pageWidth, height: max(y, 1))
        column.center = CGPoint(x: SectionView.pageWidth * zoom / 2, y: max(y, 1) * zoom / 2)
        scrollView.contentSize = CGSize(width: SectionView.pageWidth * zoom, height: max(y, 1) * zoom)
        centerColumn()
        for (i, s) in sections.enumerated() {
            views[s.id]?.frame.origin = CGPoint(x: 0, y: tops[i])
        }
        // A section above the screen changed height (its ink loaded, or it was re-created while
        // scrolling): scroll by the same amount, so the page under your hand doesn't move.
        if restored, let anchor, let old = laidOut[anchor], let i = sections.firstIndex(where: { $0.id == anchor }) {
            let shift = (tops[i] - old) * zoom
            if abs(shift) > 0.01 { scrollView.contentOffset.y += shift }
        }
        laidOut = Dictionary(uniqueKeysWithValues: zip(sections.map(\.id), tops))
        mountVisible()
    }

    /// Only an exam needs room for controls above the iPad page. The iPhone bar has its own row.
    private var pageTopClearance: CGFloat {
        if context.readOnly { return 0 }
        let top = view.safeAreaInsets.top
        guard notebookExam()?.object != nil else { return top }
        return top + (view.safeAreaLayoutGuide.layoutFrame.width < 460 ? 114 : 66)
    }

    private func centerColumn() {
        let inset = max(0, (scrollView.bounds.width - scrollView.contentSize.width) / 2)
        scrollView.contentInset = UIEdgeInsets(top: max(0, pageTopClearance - Self.gap * scrollView.zoomScale), left: inset, bottom: scrollView.bounds.height * 0.4, right: 0)
    }

    /// A page opens or closes one of its lines: what's at the top of the screen stays there, and what's
    /// under the line slides away from it (or fades back in under it) instead of jumping.
    private func turn(_ v: SectionView, tapped: (cut: CGFloat, opens: Bool)?, _ change: () -> Void) {
        guard views[v.section.id] === v, let i = sections.firstIndex(where: { $0.id == v.section.id }) else { return change() }
        if context.selection?.sectionId == v.section.id { finishCrop(apply: false); clearSelection() }
        let zoom = scrollView.zoomScale, top = scrollView.contentOffset.y / zoom - tops[i]
        // Only a page the screen starts inside can move what's at its top; layoutColumn holds the rest.
        let place = restored && top > 0 && top < v.height ? v.mark(at: top) : nil
        var cover: UIView?
        if let tapped, view.window != nil, v.isOnScreen {
            let cut = max(0, column.convert(CGPoint(x: 0, y: v.frame.minY + tapped.cut), to: view).y)
            let below = CGRect(x: 0, y: cut, width: view.bounds.width, height: view.bounds.height - cut)
            if below.height > 1 {
                cover = scrollView.resizableSnapshotView(from: view.convert(below, to: scrollView), afterScreenUpdates: false, withCapInsets: .zero)
                cover?.frame = below
            }
        }
        let height = v.opening?.grown ?? 0
        change()
        if let place {
            let y = v.place(of: place), closed = v.opening?.place(place.owner, place.y) == nil && !place.owner.isEmpty
            // When closed from inside, bring its line back into view.
            let shift = closed ? y - max(Self.gap, pageTopClearance / zoom) - top : y - top
            if abs(shift) > 0.01 {
                let end = max(-scrollView.contentInset.top, scrollView.contentSize.height + scrollView.contentInset.bottom - scrollView.bounds.height)
                scrollView.contentOffset.y = min(max(-scrollView.contentInset.top, scrollView.contentOffset.y + shift * zoom), end)
            }
        }
        updateBook()
        guard let cover, let tapped else { return }
        view.insertSubview(cover, aboveSubview: scrollView)
        let by = min(((v.opening?.grown ?? 0) - height) * zoom, cover.bounds.height)
        let slides = tapped.opens && by > 0 && !UIAccessibility.isReduceMotionEnabled
        UIView.animate(withDuration: slides ? 0.22 : 0.15, delay: 0, options: [.curveEaseOut, .allowUserInteraction]) {
            if slides { cover.transform = CGAffineTransform(translationX: 0, y: by) } else { cover.alpha = 0 }
        } completion: { _ in cover.removeFromSuperview() }
    }

    /// The bar with a book's page numbers, while the screen is inside its pages opened in the page.
    private let bookBar = BookBar()

    private func updateBook() {
        let zoom = scrollView.zoomScale, top = scrollView.contentOffset.y / zoom, under = top + (bookTop + BookBar.height) / zoom
        guard restored, !tops.isEmpty, !context.pasting, crop == nil else { return bookBar.show(nil) }
        let i = sectionIndex(at: under), id = sections[i].id
        guard let v = views[id], let line = v.lines.last(where: { $0.wide && $0.open && tops[i] + $0.top <= under && tops[i] + $0.top + $0.height > under }) else { return bookBar.show(nil) }
        // Two across: the row the middle of the screen is in.
        let y = top + scrollView.bounds.height / zoom / 2 - tops[i] - line.top, rows = Set(line.pages.map(\.y)).sorted()
        let row = rows.last { $0 <= y } ?? rows.first
        bookBar.show(.init(section: id, line: line, now: Set(line.pages.indices.filter { line.pages[$0].y == row })))
        if bookBar.superview == nil {
            bookBar.go = { [weak self] section, y in
                guard let self else { return }
                self.jump(toSection: section, offset: y - (self.bookTop + BookBar.height + 14) / self.scrollView.zoomScale)
            }
            bookBar.close = { [weak self] section, n in _ = self?.views[section]?.toggle(n) }
            if context.readOnly { view.addSubview(bookBar) } else { overlay.insertSubview(bookBar, at: 0) }
        }
        let width = min(view.bounds.width - 24, 760)
        bookBar.frame = CGRect(x: (view.bounds.width - width) / 2, y: bookTop, width: width, height: BookBar.height)
    }

    private var bookTop: CGFloat { max(10, pageTopClearance) }

    /// Sections within a screen of the viewport get views; the rest are dropped. New views are made
    /// nearest the screen first, within a time budget per frame (`mountBudget`), except when none is
    /// mounted yet (opening) or `all` (a caller that needs every view in range now).
    private func mountVisible(all: Bool = false) {
        guard !sections.isEmpty else { return }
        let zoom = scrollView.zoomScale
        let visibleTop = scrollView.contentOffset.y / zoom, visibleHeight = scrollView.bounds.height / zoom
        // Mounted while moving: a screen above and two below. At rest, the same at the smallest zoom
        // there is (plan 13.2), so a pinch out or a fling finds its pages ready; a notebook already
        // at its smallest zoom (the iPhone, fitted to width) reaches no further. Kept: that range
        // always, so starting to move unmounts nothing.
        let lower = visibleTop - visibleHeight, upper = visibleTop + 2 * visibleHeight
        let reachHeight = max(visibleHeight, scrollView.bounds.height / max(scrollView.minimumZoomScale, 0.01))
        let keepLower = visibleTop - reachHeight, keepUpper = visibleTop + 2 * reachHeight
        let reach = (lower: atRest ? keepLower : lower, upper: atRest ? keepUpper : upper)
        let unbudgeted = all || views.isEmpty
        var wanted = Set<String>(), kept = Set<String>()
        var missing: [(i: Int, s: Entity, distance: CGFloat)] = []
        for (i, s) in sections.enumerated() where !folded.contains(s.id) {
            let top = tops[i], bottom = top + (heights[s.id] ?? 0)
            guard bottom >= keepLower, top <= keepUpper else { continue }
            kept.insert(s.id)
            guard bottom >= reach.lower, top <= reach.upper else { continue }
            wanted.insert(s.id)
            if views[s.id] == nil {
                // 0 for a page on screen; else how far off it is.
                let distance = max(0, top - (visibleTop + visibleHeight), visibleTop - bottom)
                missing.append((i, s, distance))
            }
        }
        var resized = false
        var made = Set<String>()
        for m in missing.sorted(by: { $0.distance < $1.distance }) {
            let s = m.s
            var v: SectionView
            if let ready = staged[s.id] {
                v = ready
            } else {
                guard unbudgeted || mountFits(.make) else { break }
                let started = CACurrentMediaTime()
                v = SectionView(section: s, index: m.i, context: context)
                v.onHeightChange = { [weak self, weak v] in
                    guard let self, let v else { return }
                    self.measured.insert(v.section.id)
                    guard self.heights[v.section.id] != v.height else { return }
                    self.heights[v.section.id] = v.height
                    self.layoutColumn(holding: v.section.id)
                }
                v.onTurn = { [weak self, weak v] tapped, change in
                    guard let self, let v else { return change() }
                    self.turn(v, tapped: tapped, change)
                }
                // A section measured before keeps that height while its ink loads again; only an
                // estimate is replaced by the new view's.
                if !measured.contains(s.id) {
                    if heights[s.id] != v.height { resized = true }
                    heights[s.id] = v.height
                }
                if !unbudgeted { mountSpend(.make, since: started) }
                staged[s.id] = v
            }
            // Put in the column in the same frame only if that fits too; else the next one.
            guard unbudgeted || mountFits(.add) else { break }
            let started = CACurrentMediaTime()
            staged[s.id] = nil
            v.frame.origin = CGPoint(x: 0, y: tops[m.i])
            column.addSubview(v)
            views[s.id] = v
            made.insert(s.id)
            if !unbudgeted { mountSpend(.add, since: started) }
            if m.distance == 0 { LaunchTimer.notebookShown() }
        }
        // A frame with no page to make and time left makes the next page's canvas ahead.
        if missing.isEmpty, CanvasPool.wantsMore, mountFits(.canvas) {
            let started = CACurrentMediaTime()
            CanvasPool.makeOne()
            mountSpend(.canvas, since: started)
        }
        // Mid-pinch, only new pages render their PDF; the rest re-render at the zoom it ends on.
        for id in kept where !scrollView.isZooming || made.contains(id) {
            views[id]?.renderPDF(zoom: zoom, displayScale: traitCollection.displayScale)
        }
        var unmountsLeft = false
        for (id, v) in views where !kept.contains(id) && !context.inking.contains(ObjectIdentifier(v.canvas)) {
            guard unbudgeted || mountFits(.unmount) else { unmountsLeft = true; break }
            let started = CACurrentMediaTime()
            unmount(id)
            if !unbudgeted { mountSpend(.unmount, since: started) }
        }
        for (id, v) in staged where !kept.contains(id) {
            v.teardown()
            staged[id] = nil
        }
        // Paper stands in only on screen's side of the range; the rest of the reach needs none.
        placePlaceholders(waiting: wanted.filter { id in
            guard views[id] == nil, let i = sections.firstIndex(where: { $0.id == id }) else { return false }
            return tops[i] + (heights[id] ?? 0) >= lower && tops[i] <= upper
        }, more: wanted.contains { views[$0] == nil } || unmountsLeft || CanvasPool.wantsMore)
        // A mounted section can be taller than its estimate; move the ones below (and the add button).
        if resized { layoutColumn() }
        placeCanvases()
    }

    /// Whether `step` is expected to fit in what's left of this frame's budget; the first step of a
    /// frame always goes ahead, so mounting never stalls.
    private func mountFits(_ step: MountStep) -> Bool {
        let now = CACurrentMediaTime()
        let frame = 1 / Double(max(view.window?.windowScene?.screen.maximumFramesPerSecond ?? 60, 1))
        if now - mountFrameStart > frame * 0.9 {
            mountFrameStart = now
            mountSpent = 0
        }
        return mountSpent == 0 || mountSpent + (mountCost[step] ?? 0) <= Self.mountBudget
    }

    private func mountSpend(_ step: MountStep, since start: CFTimeInterval) {
        let t = CACurrentMediaTime() - start
        mountSpent += t
        mountCost[step] = mountCost[step].map { $0 * 0.7 + t * 0.3 } ?? t
    }

    /// Paper where a page in range has no view yet, and the next frames' mounting scheduled.
    private func placePlaceholders(waiting: Set<String>, more: Bool) {
        for (id, p) in placeholders where !waiting.contains(id) {
            p.removeFromSuperview()
            placeholders[id] = nil
        }
        for id in waiting {
            guard let i = sections.firstIndex(where: { $0.id == id }) else { continue }
            let p = placeholders[id] ?? {
                let p = PaperView()
                let data = sections[i].data
                p.template = data["template"]?.string ?? "plain"
                p.color = data["paperColor"]?.string
                p.weight = data["lineWeight"]?.string
                p.overrideUserInterfaceStyle = .light
                column.insertSubview(p, at: 0)
                placeholders[id] = p
                return p
            }()
            p.frame = CGRect(x: 0, y: tops[i], width: SectionView.pageWidth, height: heights[id] ?? 0)
        }
        if !more {
            mountLink?.invalidate()
            mountLink = nil
        } else if mountLink == nil {
            let link = CADisplayLink(target: MountTick(self), selector: #selector(MountTick.tick))
            link.add(to: .main, forMode: .common)
            mountLink = link
        }
    }

    /// The next frame's share of the waiting pages.
    fileprivate func mountTick() { mountVisible() }

    /// Still for a moment (no scroll or zoom for `restAfter`): pages within a zoom out's reach mount.
    private var atRest = false
    private var restTimer: Timer?
    static let restAfter: TimeInterval = 0.3

    private func moved() {
        atRest = false
        restTimer?.invalidate()
        restTimer = Timer.scheduledTimer(withTimeInterval: Self.restAfter, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, !self.scrollView.isTracking, !self.scrollView.isZooming else { return }
                self.atRest = true
                self.mountVisible()
            }
        }
    }

    /// Every page in range mounted now (tests, and callers about to use their views).
    func mountAllInRange() { mountVisible(all: true) }

    /// Each mounted section's canvas over the part of it on screen (SectionView.showCanvas).
    private func placeCanvases() {
        let zoom = scrollView.zoomScale
        let top = scrollView.contentOffset.y / zoom, bottom = top + scrollView.bounds.height / zoom
        let pixels = zoom * traitCollection.displayScale
        for v in views.values { v.showCanvas(top: top - v.frame.minY, bottom: bottom - v.frame.minY, pixelsPerUnit: pixels) }
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        mountVisible()
        Self.onScreen = self
        // Where the iPad is now, at once: a following Mac goes to this notebook without waiting for a
        // scroll (and the notebook closed for it can't have the last word; see viewDidDisappear).
        if restored { publishPresence(now: true) }
        let activity = Handoff.activity(notebookId: context.notebookId, sectionId: currentSection()?.id, title: notebookTitle())
        handoff = activity
        activity.becomeCurrent()
        #if DEBUG
        Self.current = self
        PencilOutcomeRecorder.shared.editorOpened(notebookId: context.notebookId, database: context.database)
        LatencyProbe.shared.zoom = { [weak self] in self?.scrollView.zoomScale ?? 1 }
        // `-demo panel|more|toolFan|askDrag|promptFan|lasso|contents|notebooks`: shows a control after launch, for checking it in
        // the simulator, which can't tap or draw.
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "-demo"), i + 1 < args.count { demo(args[i + 1]) }
        #endif
    }

    /// The editor on screen: a closing one doesn't publish presence over the one that replaced it.
    private static weak var onScreen: NotebookViewController?

    #if DEBUG
    /// The editor on screen, for the harness's control server (TestControlServer).
    static weak var current: NotebookViewController?

    private func demo(_ what: String) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
            guard let self else { return }
            switch what {
            case "panel":
                self.overlay.openDial()
            case "more", "page":
                self.overlay.openDial(.more, page: what == "page")
            case "promptFan":
                self.overlay.openDial(.ask)
            case "toolFan", "askDrag":
                // A hold and drag, still down: through the pen to red, or Ask AI to a prompt.
                let press = self.overlay.dialPress, c = self.overlay.toolCircle.center
                guard let d = { press.began(at: c); press.moved(to: CGPoint(x: c.x + 12, y: c.y)); return press.dial }() else { return }
                let i = d.items.firstIndex { what == "toolFan" ? $0.action == .tool(.pen) : $0.action == .ask } ?? 0
                press.moved(to: DialGeometry.point(d.angles[i], center: c, radius: DialGeometry.innerRadius))
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
                    guard let angles = press.dial?.optionAngles, angles.count > 2 else { return }
                    let p = DialGeometry.point(angles[2], center: c, radius: DialGeometry.outerRadius)
                    press.moved(to: p)
                    press.moved(to: CGPoint(x: p.x + 1, y: p.y))
                }
            case "lasso":
                let r = self.view.bounds.insetBy(dx: 120, dy: 160)
                let loop = (0..<64).map { i -> CGPoint in
                    let a = CGFloat(i) / 64 * 2 * .pi
                    return CGPoint(x: r.midX + r.width / 2 * cos(a), y: r.minY + 180 + 160 * sin(a))
                }
                self.beginLoop(at: loop[0], lens: false)
                self.addLoop(Array(loop.dropFirst()))
                self.endLoop(cancel: false)
                if args(contains: "-demoAsk") { self.lassoAsk.onTap() }
            case "contents", "notebooks":
                self.showContents(tab: what == "notebooks" ? .notebooks : .contents)
            case "scrollCheck":
                self.scrollCheck()
            default:
                break
            }
        }
    }

    /// Scrolls down the notebook in steps (and back up now and then) and prints whenever the page
    /// on screen moved by anything other than the scroll: the "teleporting" check.
    private func scrollCheck() {
        var step = 0, jumps = 0, worst: CGFloat = 0
        var watched: (id: String, y: CGFloat)?
        func screenY(_ id: String) -> CGFloat? {
            sections.firstIndex { $0.id == id }.map { tops[$0] * scrollView.zoomScale - scrollView.contentOffset.y }
        }
        Task { [weak self] in
            while let self {
                try? await Task.sleep(for: .milliseconds(80))
                // Anything that moved the page since the last step (ink loading, a re-render).
                if let w = watched, let y = screenY(w.id), abs(y - w.y) > 1 {
                    jumps += 1
                    worst = max(worst, abs(y - w.y))
                    print("padSync scrollCheck: step \(step) page moved \(Int(y - w.y)) pt between steps")
                }
                step += 1
                if step > 400 || self.scrollView.contentOffset.y > self.scrollView.contentSize.height - 2 * self.scrollView.bounds.height {
                    print("padSync scrollCheck: done, \(step) steps, \(jumps) jumps, worst \(Int(worst)) pt")
                    return
                }
                let delta: CGFloat = step % 12 == 0 ? -700 : 160
                let before = self.currentSection().flatMap { c in screenY(c.id).map { (c.id, $0) } }
                let from = self.scrollView.contentOffset.y
                self.scrollView.contentOffset.y = max(0, from + delta)
                // The scroll itself: the page should move by exactly the scroll, no more.
                if let (id, y0) = before, let y1 = screenY(id) {
                    let off = y1 - (y0 - (max(0, from + delta) - from))
                    if abs(off) > 1 {
                        jumps += 1
                        worst = max(worst, abs(off))
                        print("padSync scrollCheck: step \(step) page moved \(Int(off)) pt while scrolling")
                    }
                }
                if let id = self.currentSection()?.id, let y = screenY(id) { watched = (id, y) }
            }
        }
    }

    private func args(contains flag: String) -> Bool { ProcessInfo.processInfo.arguments.contains(flag) }
    #endif

    // MARK: Scrolling and zoom

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { column }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        centerColumn()
        placeLassoCircle()
        // Mid-pinch too, so a page zoomed out never shows past its canvas.
        placeCanvases()
        // Handles keep their size on screen.
        if let id = context.selection?.sectionId { views[id]?.showSelection() }
        crop?.view.setNeedsLayout()
        // A pinch that starts zooming isn't a tap.
        watcher.logic.consume()
    }

    func scrollViewDidEndZooming(_ scrollView: UIScrollView, with view: UIView?, atScale scale: CGFloat) {
        mountVisible()
    }

    func scrollViewDidScroll(_ scrollView: UIScrollView) {
        // Mid-resize the offset is stale until refit puts the reading position back.
        if fitted, abs(view.bounds.width - layoutWidth) <= 0.5 {
            let zoom = scrollView.zoomScale
            reading = CGPoint(x: scrollView.contentOffset.x / zoom, y: scrollView.contentOffset.y / zoom)
        }
        // Mid-pinch too: within the frame budget, so pages zoomed into view fill in as it goes.
        moved()
        mountVisible()
        placeLassoCircle()
        updateBook()
        guard restored else { return }
        let current = currentSection()?.id
        if current != lastSectionId {
            lastSectionId = current
            if let handoff { Handoff.update(handoff, notebookId: context.notebookId, sectionId: current) }
            if let current { activity.logLater(event(type: "focus", sectionId: current)) }
            reportPosition()
            countAsRead(current)
        }
        presenceTimer?.invalidate()
        // Live follow (Settings → Performance "Scroll follow"): frames while scrolling, and the saved
        // place once it stops. Else at most one presence report every 800 ms (NotebookEditor.tsx).
        let live = context.sync.config.followMs > 0 || context.sync.socket?.nearby?.connected == true
        if live { sendLiveView() }
        let wait = live ? 1 : max(0, 0.8 - Date.now.timeIntervalSince(lastPresence))
        presenceTimer = Timer.scheduledTimer(withTimeInterval: wait, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.publishPresence()
                self?.savePosition()
            }
        }
    }

    /// The section under a line 30% down the viewport, and how far its top is above the viewport.
    /// Binary-searches monotonic `tops` in O(log N) instead of O(N) on every 120 Hz scroll frame.
    private func currentSection() -> (id: String, offsetY: CGFloat)? {
        guard !tops.isEmpty else { return nil }
        let zoom = scrollView.zoomScale
        let top = scrollView.contentOffset.y / zoom
        let idx = sectionIndex(at: top + scrollView.bounds.height / zoom * 0.3)
        return (sections[idx].id, top - tops[idx])
    }

    private func sectionIndex(at probe: CGFloat) -> Int {
        var lo = 0, hi = tops.count - 1
        var idx = 0
        while lo <= hi {
            let mid = (lo + hi) >> 1
            if tops[mid] <= probe {
                idx = mid
                lo = mid + 1
            } else {
                hi = mid - 1
            }
        }
        return idx
    }

    /// What the screen shows, zoom included: each section's visible part and the visible width.
    private func screenView() -> ScreenView? {
        let zoom = scrollView.zoomScale
        let top = scrollView.contentOffset.y / zoom, bottom = (scrollView.contentOffset.y + scrollView.bounds.height) / zoom
        var slices: [ScreenView.Slice] = []
        for i in sectionIndex(at: top)..<tops.count {
            if tops[i] >= bottom { break }
            let s = sections[i]
            let h = heights[s.id] ?? SectionView.baseHeight(s, index: i)
            let y0 = max(top, tops[i]) - tops[i], y1 = min(bottom, tops[i] + h) - tops[i]
            if y1 > y0 { slices.append(.init(sectionId: s.id, y0: y0, y1: y1, h: h)) }
        }
        guard !slices.isEmpty else { return nil }
        // Centred when narrower than the screen, so the offset can be negative.
        let x0 = max(0, scrollView.contentOffset.x / zoom)
        let x1 = min(SectionView.pageWidth, (scrollView.contentOffset.x + scrollView.bounds.width) / zoom)
        return ScreenView(slices: slices, x0: x0, x1: max(x0 + 1, x1))
    }

    // MARK: Presence and position

    /// Where the iPad is, as presence data (PresenceData in src/lib/types.ts).
    private func presenceData(precise: Bool = false) -> [String: JSONValue]? {
        // "Where the iPad is" (the chat's This section, the web's follow mode): not the phone's reader.
        guard !context.readOnly, let (sectionId, offsetY) = currentSection() else { return nil }
        var data: [String: JSONValue] = ["device": .string(context.database.device), "deviceKind": .string("ipad"), "sectionId": .string(sectionId),
                                         "offsetY": precise ? .double(Double(offsetY)) : .int(Int64(offsetY.rounded())), "at": .int(Int64(Date.now.timeIntervalSince1970 * 1000))]
        if let view = screenView() { data["view"] = view.json }
        return data
    }

    /// Keep the cloud cadence independent of the local display cadence.
    private func sendLiveView() {
        guard let socket = context.sync.socket else { return }
        if socket.nearby?.connected == true {
            localViewTimer.schedule(every: NearbyLink.interval) { [weak self] in self?.flushLiveView(local: true) }
        }
        if socket.nearby?.needsRelay != false {
            roomViewTimer.schedule(every: Double(context.sync.config.followMs) / 1000) { [weak self] in
                self?.flushLiveView(local: false)
            }
        }
    }

    private func flushLiveView(local: Bool) {
        guard let socket = context.sync.socket, var data = presenceData(precise: local) else { return }
        if let now = socket.serverNow() { data["at"] = .int(now) }
        var frame: [String: Any] = ["t": "view", "notebookId": context.notebookId]
        for (k, v) in data { frame[k] = v.any }
        if local {
            if socket.nearby?.send(frame) == true { return }
            guard context.sync.config.followMs > 0 else { return }
        }
        socket.sendFrame(frame)
    }

    private func publishPresence(now: Bool = false) {
        guard let data = presenceData() else { return }
        lastPresence = .now
        activity.publishPresence(data, now: now)
    }

    private func savePosition(now: Bool = false) {
        guard restored, let (sectionId, offsetY) = currentSection() else { return }
        activity.savePosition(sectionId: sectionId, offsetY: offsetY, now: now)
    }

    private func restorePosition() {
        restored = true
        if let t = pendingTarget?.target, sections.contains(where: { $0.id == t.sectionId }) { return }
        scrollView.contentOffset.y = -scrollView.contentInset.top
        let key = activity.positionKey
        guard let saved = try? context.database.writer.read({ db in try AppDatabase.meta(db, key) }),
              let sectionId = saved["sectionId"]?.string, let i = sections.firstIndex(where: { $0.id == sectionId }) else { return }
        let y = (tops[i] + CGFloat(saved["offsetY"]?.double ?? 0)) * scrollView.zoomScale
        scrollView.contentOffset.y = min(max(-scrollView.contentInset.top, y), max(0, scrollView.contentSize.height - scrollView.bounds.height / 2))
    }

    /// A book: once `sectionId` has stayed on screen for the dwell, writes it as the furthest place
    /// read if it is further than before (the web editor's effect on `reading`).
    private func countAsRead(_ sectionId: String?) {
        readTimer?.cancel()
        guard !context.readOnly, notebookReading() != nil, let sectionId else { return }
        readTimer = Task { [weak self] in
            try? await Task.sleep(for: .seconds(ReadingPosition.dwell))
            guard let self, !Task.isCancelled, self.currentSection()?.id == sectionId,
                  let index = self.sections.firstIndex(where: { $0.id == sectionId }) else { return }
            let id = self.context.notebookId, db = self.context.database
            guard var row = try? await db.writer.read({ try Entity.filter(key: id).fetchOne($0) }), !row.deleted,
                  let next = ReadingPosition.advanced(row.data["reading"], to: index) else { return }
            row.data["reading"] = next
            _ = try? db.save([row])
            self.context.sync.requestSync(reason: "reading")
        }
    }

    private func event(type: String, sectionId: String?) -> PadEvent {
        PadEvent(id: newId(), notebookId: context.notebookId, sectionId: sectionId, type: type,
                 t: Int64(Date.now.timeIntervalSince1970 * 1000), device: context.database.device, data: .object([:]), synced: false)
    }

    // MARK: Section menu

    private func reportPosition() {
        let index = currentSection().flatMap { here in sections.firstIndex { $0.id == here.id } }
        position = (index ?? 0, sections.count)
        if let place = previousPlace, !sections.contains(where: { $0.id == place.id }) { previousPlace = nil }
        updateReaderBar()
        // The dial's Page ring says which page it's for, and which ways that can move.
        overlay?.refreshDial()
    }

    private func updateReaderBar() {
        readerBar?.update(title: notebookTitle(), index: position.index, count: position.count, canReturn: previousPlace != nil)
    }

    private func returnToPlace() {
        guard let place = previousPlace, sections.contains(where: { $0.id == place.id }) else { return }
        rememberPlace()
        scrollView.zoomScale = min(scrollView.maximumZoomScale, max(scrollView.minimumZoomScale, place.zoom))
        let x = place.x * scrollView.zoomScale
        scrollView.contentOffset.x = min(max(-scrollView.contentInset.left, x), max(0, scrollView.contentSize.width - scrollView.bounds.width))
        jump(toSection: place.id, offset: place.offsetY)
        reportPosition()
    }

    /// Writes section rows, with an undo step on the window's undo manager (the same one the
    /// two-finger tap and PencilKit use) that writes the previous versions back.
    private func write(_ rows: [Entity], undoName: String) {
        let ids = rows.map(\.id)
        let before = (try? context.database.writer.read { db in try Entity.filter(keys: ids).fetchAll(db) }) ?? []
        guard (try? context.database.save(rows)) != nil else { return }
        context.sync.requestEditSync(reason: "section")
        let undoManager = view.window?.undoManager
        // A row that didn't exist (a new section) is undone by deleting it.
        let restore = rows.map { row in before.first { $0.id == row.id } ?? Sections.setDeleted(row, true) }
        undoManager?.registerUndo(withTarget: self) { vc in
            MainActor.assumeIsolated {
                // Restore over the current versions so the step survives a sync in between.
                let current = (try? vc.context.database.writer.read { db in try Entity.filter(keys: ids).fetchAll(db) }) ?? []
                let merged = restore.map { old in
                    guard var now = current.first(where: { $0.id == old.id }) else { return old }
                    now.data = old.data
                    now.deleted = old.deleted
                    return now
                }
                vc.write(merged, undoName: undoName)
            }
        }
        undoManager?.setActionName(undoName)
    }

    /// The current section, or the last one when nothing is on screen.
    private var current: Entity? {
        currentSection().flatMap { c in sections.first { $0.id == c.id } } ?? sections.last
    }

    func addSectionAfterCurrent() {
        let section = Sections.newSection(notebookId: context.notebookId, after: current, sorted: sections, paper: notebookPaper())
        scrollToSection = section.id
        write([section], undoName: "Add page")
    }

    func addSectionAtEnd() {
        let section = Sections.newSection(notebookId: context.notebookId, after: sections.last, sorted: sections, paper: notebookPaper())
        scrollToSection = section.id
        write([section], undoName: "Add page")
    }

    func moveCurrentSection(by step: Int) {
        guard let current, let i = sections.firstIndex(where: { $0.id == current.id }),
              sections.indices.contains(i + step) else { return }
        scrollToSection = current.id
        write(Sections.swapped(current, sections[i + step]), undoName: "Move page")
    }

    /// Flags the current section deleted. Returns its id for the bar's Undo, or nil if it's the
    /// notebook's only section.
    @discardableResult
    func deleteCurrentSection() -> String? {
        guard Sections.canDelete(count: sections.count), let current else { return nil }
        if let v = views[current.id] {
            // Save any open text box edit before the view goes.
            v.endEditing(true)
        }
        write([Sections.setDeleted(current, true)], undoName: "Delete page")
        return current.id
    }

    /// Brings a deleted section back (the bar's Undo), at its old place with its ink.
    func restoreSection(id: String) {
        guard let row = try? context.database.writer.read({ db in try Entity.fetchOne(db, key: id) }), row.deleted else { return }
        scrollToSection = id
        write([Sections.setDeleted(row, false)], undoName: "Delete page")
    }

    // MARK: Undo

    // PencilKit registers its undo steps with the window's undo manager.
    @objc func undoTap() {
        clearSelection()
        view.window?.undoManager?.undo()
    }

    @objc func redoTap() {
        clearSelection()
        view.window?.undoManager?.redo()
    }

    // MARK: Apple Pencil

    /// Double tap and squeeze do what Settings → Apple Pencil says: switch to the previous tool or
    /// the eraser, or show the tools (the tool fan around the Pencil for squeeze).
    private lazy var pencil = UIPencilInteraction(delegate: self)
}

extension NotebookViewController: UIPencilInteractionDelegate {
    func pencilInteraction(_ interaction: UIPencilInteraction, didReceiveTap tap: UIPencilInteraction.Tap) {
        pencilAction(UIPencilInteraction.preferredTapAction, at: tap.hoverPose?.location)
    }

    func pencilInteraction(_ interaction: UIPencilInteraction, didReceiveSqueeze squeeze: UIPencilInteraction.Squeeze) {
        guard squeeze.phase == .ended else { return }
        pencilAction(UIPencilInteraction.preferredSqueezeAction, at: squeeze.hoverPose?.location)
    }

    func pencilAction(_ action: UIPencilPreferredAction, at point: CGPoint?) {
        // Turned off in Settings → Writing.
        guard PencilGestures.enabled else { return }
        #if DEBUG
        defer { PencilOutcomeRecorder.shared.pencilAction(String(describing: action.rawValue), toolAfter: context.tool.kind.rawValue) }
        #endif
        switch action {
        case .ignore:
            break
        case .switchEraser:
            setKind(context.tool.kind == .eraser ? previousKind : .eraser)
        case .switchPrevious:
            setKind(previousKind)
        default:
            // Palettes: the tool fan where the Pencil hovers, else the tool circle's dial.
            guard let at = point else { return overlay.openDial() }
            let current = context.tool.kind
            let items = settings.settings.rail.tools.map {
                $0 == .lasso
                    ? FanItem(key: $0.rawValue, label: LassoShape.rectangle ? "Rectangle" : $0.label, symbol: LassoShape.symbol)
                    : FanItem(key: $0.rawValue, label: $0.label, symbol: $0.symbol, current: $0 == current)
            }
            pencilFan.setFan(FanState(items: items, center: at, viewport: overlay.bounds.size, sticky: true))
        }
    }
}



// MARK: - Controls

extension NotebookViewController {
    private func setUpControls() {
        let actions = ControlsActions(
            tool: { [unowned self] in self.context.tool },
            setTool: { [unowned self] in self.setTool($0) },
            undo: { [unowned self] in self.undoTap() },
            redo: { [unowned self] in self.redoTap() },
            canUndo: { [unowned self] in self.view.window?.undoManager?.canUndo ?? false },
            canRedo: { [unowned self] in self.view.window?.undoManager?.canRedo ?? false },
            prompts: { [unowned self] in self.prompts },
            sendPrompt: { [unowned self] in self.sendPrompt($0, fromSelection: false) },
            close: { [unowned self] in self.onClose() },
            contents: { [unowned self] in self.showContents() },
            syncTrouble: { [unowned self] in self.syncTrouble },
            newPage: { [unowned self] in self.addSectionAfterCurrent() },
            page: { [unowned self] in self.pageStatus },
            doPage: { [unowned self] in self.doPage($0) },
            layersMenu: { [unowned self] in self.layersMenu() },
            sectionSpan: { [unowned self] in self.settings.settings.sectionSpan },
            setSectionSpan: { [unowned self] in self.settings.setSectionSpan($0) },
            switchLassoShape: { [unowned self] in self.switchLassoShape() },
            pressDialogue: { [unowned self] in self.pressDialogue() })
        let overlay = ControlsOverlay(actions: actions, rail: settings.settings.rail)
        overlay.frame = view.bounds
        overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(overlay)
        self.overlay = overlay
        overlay.note.bookBar = bookBar
        shareRefusal()
        // The receiving side of a capture (P-46, H-024): the iPhone named where it went; this says it arrived.
        context.onCaptureLanded = { [weak self] sectionId, photo in
            guard let self else { return }
            let n = (self.sections.firstIndex { $0.id == sectionId } ?? 0) + 1
            let title = self.sections.first { $0.id == sectionId }?.data["title"]?.string ?? "Page \(n)"
            self.note("\(photo ? "Photo" : "Voice note") from your iPhone · \(title)", seconds: 3)
        }
        settings.onChange = { [weak self] s in self?.overlay.setRail(s.rail) }
        Task { [weak self] in await self?.settings.refresh() }

        for press in [pencilFan, gestureFan, lassoAsk, lassoEdit] {
            press.present = { [weak self, weak press] f in self?.overlay.show(f, for: press) }
        }
        pencilFan.onPick = { [weak self] item in
            self?.tick()
            guard let self, let kind = ToolKind(rawValue: item.key) else { return }
            if kind == .lasso { return self.switchLassoShape() }
            self.setKind(kind)
        }
        gestureFan.onPick = { [weak self] item in self?.pickPrompt(item.key, fromSelection: false) }
        lassoAsk.open = { [weak self] in self?.lassoPromptFan(sticky: false) }
        lassoAsk.onPick = { [weak self] item in
            self?.tick()
            self?.pickPrompt(item.key, fromSelection: true)
        }
        lassoAsk.onTap = { [weak self] in
            guard let self else { return }
            self.lassoAsk.setFan(self.lassoAsk.fan == nil ? self.lassoPromptFan(sticky: true) : nil)
        }
        lassoEdit.open = { [weak self] in self?.lassoEditFan(sticky: false) }
        lassoEdit.onPick = { [weak self] item in
            self?.tick()
            LassoAction(rawValue: item.key).map { self?.lassoAction($0) }
        }
        lassoEdit.onTap = { [weak self] in
            guard let self else { return }
            self.lassoEdit.setFan(self.lassoEdit.fan == nil ? self.lassoEditFan(sticky: true) : nil)
        }

        // Finger gestures, as set in the web's Settings → Touch gestures.
        scrollView.addGestureRecognizer(watcher)
        watcher.isOnPage = { [weak self] p in
            guard let self else { return false }
            let hit = self.scrollView.hitTest(p, with: nil)
            if PracticeContainer.owns(hit) { return false }
            if self.views.values.contains(where: { $0.divider(at: self.scrollView.convert(p, to: $0)) != nil }) { return false }
            let control = hit is SelectionBoxView || hit is HandleView || hit is CropView || hit is TextBoxView || hit?.superview is TextBoxView || hit is TextBoxEditor
            return !control && self.overlay.isOnPage(self.scrollView.convert(p, to: self.overlay))
        }
        let logic = watcher.logic
        logic.isBound = { [weak self] g in self?.settings.settings.gestures[g] != GestureAction.none }
        logic.tuning = { [weak self] in self?.settings.settings.tuning ?? GestureTuning() }
        logic.onHold = { [weak self] started, at in
            guard let self else { return }
            if started {
                let action = self.settings.settings.gestures[.fingerHold]
                let label = action == .lassoHold ? "Hold to lasso" : "Hold: \(action.label)"
                self.overlay.holdRing.start(at: self.scrollView.convert(at.point, to: self.overlay), label: label,
                                            seconds: self.settings.settings.tuning.holdMs / 1000)
            } else {
                self.overlay.holdRing.stop()
            }
        }
        // A tap elsewhere crops to the open frame, as in Figma; otherwise it drops the selection.
        logic.onPageTap = { [weak self] in
            guard let self else { return }
            if self.crop != nil { self.finishCrop(apply: true) } else { self.clearSelection() }
        }
        logic.emit = { [weak self] g, at in self?.gesture(g, at: at) }
        watcher.onHeldMove = { [weak self] touch, event in self?.heldMove(touch, event: event) }
        watcher.onHeldEnd = { [weak self] touch, lifted in self?.heldEnd(touch, lifted: lifted) }

        // The lasso tool: the Pencil draws a loop instead of ink.
        pencilLasso.allowedTouchTypes = [UITouch.TouchType.pencil.rawValue as NSNumber]
        pencilLasso.isEnabled = context.tool.kind == .lasso
        pencilLasso.onBegin = { [weak self] p in
            guard let self else { return }
            self.beginLoop(at: self.scrollView.convert(p, to: self.overlay), lens: false)
        }
        pencilLasso.onMove = { [weak self] ps in
            guard let self else { return }
            self.addLoop(ps.map { self.scrollView.convert($0, to: self.overlay) })
        }
        pencilLasso.onEnd = { [weak self] cancelled in self?.endLoop(cancel: cancelled) }
        scrollView.addGestureRecognizer(pencilLasso)

        pencilPaint.allowedTouchTypes = [UITouch.TouchType.pencil.rawValue as NSNumber]
        pencilPaint.isEnabled = context.tool.kind == .painter
        pencilPaint.onBegin = { [weak self] p in
            self?.paint = ([:], nil)
            self?.paint(along: [p])
        }
        pencilPaint.onMove = { [weak self] ps in self?.paint(along: ps) }
        pencilPaint.onEnd = { [weak self] cancelled in self?.endPaint(cancel: cancelled) }
        scrollView.addGestureRecognizer(pencilPaint)

        pasteTap.isEnabled = false
        pasteTap.addTarget(self, action: #selector(pasteTapped(_:)))
        scrollView.addGestureRecognizer(pasteTap)

        // The hovering Pencil: the eraser and lasso preview, and Pencil Pro barrel roll.
        hover.allowedTouchTypes = [UITouch.TouchType.pencil.rawValue as NSNumber]
        hover.addTarget(self, action: #selector(hovered))
        scrollView.addGestureRecognizer(hover)
        overlay.insertSubview(hoverRing, at: 0)
    }

    /// Why edits aren't reaching the server: shown under More, which says nothing while they are.
    private var syncTrouble: String? {
        switch context.sync.status {
        case .offline: "Offline"
        case .needsLogin: "Signed out"
        case .error: "Sync error"
        case .idle, .syncing, .synced, .localOnly: nil
        }
    }

    // MARK: Tools

    func setTool(_ t: ToolState) {
        let old = context.tool
        guard t != old else { return }
        if t.kind != old.kind { previousKind = old.kind }
        context.tool = t
        if t.kind != .lasso && t.kind != old.kind { clearSelection() }
        pencilLasso.isEnabled = t.kind == .lasso && !context.pasting
        pencilPaint.isEnabled = t.kind == .painter && !context.pasting
        views.values.forEach { $0.applyTool() }
        overlay.refreshTool()
        settings.setTool(t)
    }

    /// The wheel's lasso item: the lasso is for a held finger, so picking it switches that lasso's
    /// shape (free or rectangle) and leaves the Pencil with its tool, or its previous one if it
    /// had the lasso.
    func switchLassoShape() {
        LassoShape.rectangle.toggle()
        if context.tool.kind == .lasso {
            var t = context.tool
            t.kind = previousKind == .lasso ? .pen : previousKind
            setTool(t)
        }
        overlay.refreshTool()
        overlay.note.show(LassoShape.rectangle ? "Hold a finger to lasso a rectangle" : "Hold a finger to lasso", seconds: 1.5)
    }

    func setKind(_ k: ToolKind) {
        var t = context.tool
        t.kind = k
        setTool(t)
        note(k.label)
    }

    private func note(_ text: String, seconds: TimeInterval = 0.9) {
        guard settings.settings.tuning.showNote || seconds > 1 else { return }
        overlay.note.show(text, seconds: seconds)
    }

    // MARK: Gestures

    private func gesture(_ g: GestureKind, at: GestureAt) {
        let action = settings.settings.gestures[g]
        let p = scrollView.convert(at.point, to: overlay)
        switch action {
        case .none:
            break
        case .lassoHold:
            guard g == .fingerHold, let id = at.id, let touch = watcher.touch(id) else { return }
            holdFinger(touch)
            beginLoop(at: p, lens: true)
            note("Lasso")
        case .promptMenu:
            if g == .fingerHold, let id = at.id, let touch = watcher.touch(id) {
                guard let f = overlay.promptFan(at: p, sticky: false) else { return }
                holdFinger(touch)
                heldFan = (p, 0)
                gestureFan.setFan(f)
            } else if let f = overlay.promptFan(at: p, sticky: true) {
                gestureFan.setFan(f)
            }
        case .undo:
            undoTap()
            note("Undo")
        case .redo:
            redoTap()
            note("Redo")
        case .previousTool:
            setKind(previousKind)
        case .tool(let k):
            setKind(k)
        case .resetZoom:
            scrollView.setZoomScale(ZoomFit.fit(width: view.bounds.width), animated: true)
            note("Reset zoom")
        case .togglePanel:
            note("The side panel is on the Mac")
        }
    }

    /// The held finger now lassoes or points: the page stops scrolling under it.
    private func holdFinger(_ touch: UITouch) {
        watcher.heldFinger = touch
        scrollView.panGestureRecognizer.isEnabled = false
        scrollView.pinchGestureRecognizer?.isEnabled = false
    }

    private func releaseFinger() {
        scrollView.panGestureRecognizer.isEnabled = true
        scrollView.pinchGestureRecognizer?.isEnabled = true
    }

    private func heldMove(_ touch: UITouch, event: UIEvent) {
        if lassoing {
            addLoop((event.coalescedTouches(for: touch) ?? [touch]).map { $0.location(in: overlay) })
        } else if let held = heldFan, let f = gestureFan.fan {
            let p = touch.location(in: overlay)
            let dx = p.x - held.press.x, dy = p.y - held.press.y
            heldFan = (held.press, max(held.far, hypot(dx, dy)))
            let next = f.pointing(dx: dx, dy: dy)
            if next.hot != f.hot { gestureFan.setFan(next) }
        }
    }

    private func heldEnd(_ touch: UITouch, lifted: Bool) {
        releaseFinger()
        if lassoing { endLoop(cancel: !lifted) }
        if let held = heldFan {
            heldFan = nil
            guard var f = gestureFan.fan else { return }
            if lifted, f.hot >= 0 {
                gestureFan.close()
                pickPrompt(f.items[f.hot].key, fromSelection: false)
            } else if lifted, held.far <= settings.settings.tuning.slop {
                f.sticky = true
                gestureFan.setFan(f)
            } else {
                gestureFan.close()
            }
        }
    }

    // MARK: Lasso

    private func beginLoop(at p: CGPoint, lens: Bool) {
        clearSelection()
        lassoing = true
        loopPoints = [p]
        let l = settings.settings.lasso
        if lens, l.lens, let snap = scrollView.snapshotView(afterScreenUpdates: false) {
            let lensView = LassoLensView(snapshot: snap, size: CGFloat(l.lensSize), zoom: CGFloat(l.lensZoom))
            overlay.addSubview(lensView)
            overlay.lens = lensView
        }
        drawLoop()
    }

    private func addLoop(_ ps: [CGPoint]) {
        guard lassoing else { return }
        loopPoints += ps
        drawLoop()
    }

    private func drawLoop() {
        let path = UIBezierPath()
        if LassoShape.rectangle, let rect = loopRect(loopPoints) {
            path.append(UIBezierPath(rect: rect))
        } else if let first = loopPoints.first {
            path.move(to: first)
            loopPoints.dropFirst().forEach { path.addLine(to: $0) }
        }
        overlay.loop.path = path.cgPath
        if let last = loopPoints.last { overlay.lens?.move(to: last, loop: loopPoints, in: overlay.bounds.size) }
    }

    private func endLoop(cancel: Bool) {
        guard lassoing else { return }
        lassoing = false
        overlay.lens?.removeFromSuperview()
        overlay.lens = nil
        overlay.loop.path = nil
        let loop = loopPoints
        loopPoints = []
        if LassoShape.rectangle {
            guard !cancel, let rect = loopRect(loop), rect.width >= 8, rect.height >= 8 else { return }
            return select(rect: rect)
        }
        guard !cancel, loop.count >= 3 else { return }
        select(loop: loop)
    }

    /// The rectangle from where a loop started to where it is now.
    private func loopRect(_ loop: [CGPoint]) -> CGRect? {
        guard let a = loop.first, let b = loop.last else { return nil }
        return CGRect(x: min(a.x, b.x), y: min(a.y, b.y), width: abs(a.x - b.x), height: abs(a.y - b.y))
    }

    /// Selects a rectangle (overlay coordinates) of the section it mostly covers, and the strokes
    /// in it; with no ink in it, the area alone is selected.
    private func select(rect: CGRect) {
        let candidates = views.values.map { v in (v, overlay.convert(rect, to: v).intersection(v.bounds)) }
            .filter { !$0.1.isNull && !$0.1.isEmpty }
        guard let (v, area) = candidates.max(by: { $0.1.width * $0.1.height < $1.1.width * $1.1.height }) else { return }
        let strokes = v.canvas.drawing.strokes
        let corners = [area.origin, CGPoint(x: area.maxX, y: area.minY), CGPoint(x: area.maxX, y: area.maxY), CGPoint(x: area.minX, y: area.maxY)]
        let picked = LassoGeometry.pick(strokes.map(LassoGeometry.shape), drawn: corners, mode: settings.settings.lasso.mode).map { strokes[$0] }
        let pictures = Set(LassoGeometry.pickImages(imageFrames(v), drawn: corners, mode: settings.settings.lasso.mode))
        context.selection = InkSelection(sectionId: v.section.id, keys: Set(picked.map(StrokeCodec.key)), box: area, area: area, bounds: area, images: pictures)
        haptics.pathCompleted(at: overlay.convert(CGPoint(x: rect.maxX, y: rect.maxY), to: view))
        refreshSelection(in: v)
        showLassoCircle()
        note(picked.isEmpty && pictures.isEmpty ? "Area selected" : Self.selectedNote(picked.count, pictures.count))
    }

    /// Selects the strokes the loop picks in the section it was mostly drawn on.
    private func select(loop: [CGPoint]) {
        let candidates = views.values.map { v in (v, loop.map { overlay.convert($0, to: v) }) }
        guard let (v, poly) = candidates.max(by: { a, b in
            a.1.filter(a.0.bounds.contains).count < b.1.filter(b.0.bounds.contains).count
        }), poly.contains(where: v.bounds.contains) else { return }
        let strokes = v.canvas.drawing.strokes
        let picked = LassoGeometry.pick(strokes.map(LassoGeometry.shape), drawn: poly, mode: settings.settings.lasso.mode)
        let pictures = Set(LassoGeometry.pickImages(imageFrames(v), drawn: poly, mode: settings.settings.lasso.mode))
        guard !picked.isEmpty || !pictures.isEmpty else { return }
        let chosen = picked.map { strokes[$0] }
        let drawn = poly.reduce(CGRect.null) { $0.union(CGRect(origin: $1, size: .zero)) }.intersection(v.bounds)
        context.selection = InkSelection(sectionId: v.section.id, keys: Set(chosen.map(StrokeCodec.key)), box: .zero,
                                         bounds: drawn.isNull || drawn.isEmpty ? nil : drawn, images: pictures)
        if let end = loop.last { haptics.pathCompleted(at: overlay.convert(end, to: view)) }
        refreshSelection(in: v)
        guard context.selection != nil else { return }
        showLassoCircle()
        note(Self.selectedNote(chosen.count, pictures.count))
    }

    /// The pictures on a section, with where they are.
    private func imageFrames(_ v: SectionView) -> [(id: String, frame: CGRect)] {
        v.images.map { ($0.id, SectionView.frame(ofImage: $0)) }
    }

    private static func selectedNote(_ strokes: Int, _ images: Int) -> String {
        let parts = [strokes > 0 ? "\(strokes) stroke\(strokes == 1 ? "" : "s")" : nil, images > 0 ? "\(images) image\(images == 1 ? "" : "s")" : nil]
        return parts.compactMap { $0 }.joined(separator: " and ") + " selected"
    }

    func clearSelection() {
        finishCrop(apply: false)
        guard context.selection != nil else { return }
        cancelRoll()
        let id = context.selection?.sectionId
        context.selection = nil
        if let id { views[id]?.showSelection() }
        overlay.lassoCircle?.removeFromSuperview()
        overlay.lassoCircle = nil
        for f in [lassoAsk, lassoEdit] { f.close() }
    }

    private func showLassoCircle() {
        overlay.lassoCircle?.removeFromSuperview()
        let circle = LassoCircleView(settings: settings.settings.lasso)
        circle.ask.press = lassoAsk
        circle.edit.press = lassoEdit
        circle.ask.space = overlay
        circle.edit.space = overlay
        overlay.insertSubview(circle, belowSubview: overlay.note)
        overlay.lassoCircle = circle
        placeLassoCircle()
    }

    /// Just above the selection, or below it when there's no room above (LassoCircle.tsx).
    private func placeLassoCircle() {
        guard let circle = overlay?.lassoCircle else { return }
        guard let sel = context.selection, let v = views[sel.sectionId], crop == nil else {
            circle.isHidden = true
            return
        }
        circle.isHidden = false
        let r = v.convert(sel.box, to: overlay)
        let d = circle.bounds.height, w = circle.bounds.width, gap: CGFloat = 14
        let x = min(overlay.bounds.width - w / 2 - 8, max(w / 2 + 8, r.midX))
        let above = r.minY - gap - d / 2
        let y = above - d / 2 >= overlay.safeAreaInsets.top + 8 ? above : min(overlay.bounds.height - d / 2 - 8, r.maxY + gap + d / 2)
        circle.center = CGPoint(x: x, y: y)
    }

    private func lassoPromptFan(sticky: Bool) -> FanState? {
        guard let circle = overlay.lassoCircle else { return nil }
        let prompts = self.prompts
        guard !prompts.isEmpty else {
            note("No prompts: add some in the web app's toolbar settings → Prompts", seconds: 2)
            return nil
        }
        return FanState(items: prompts.map { FanItem(key: $0.id, label: $0.label, symbol: $0.symbol) },
                        center: circle.askCenter(in: overlay), viewport: overlay.bounds.size, sticky: sticky)
    }

    private func lassoEditFan(sticky: Bool) -> FanState? {
        guard let circle = overlay.lassoCircle else { return nil }
        let crops = cropCandidate() != nil
        let edits = settings.settings.lasso.visible.filter { $0 != .ask && ($0 != .crop || crops) }
        guard !edits.isEmpty else { return nil }
        return FanState(items: edits.map { FanItem(key: $0.rawValue, label: $0.label, symbol: $0.symbol) },
                        center: circle.editCenter(in: overlay), viewport: overlay.bounds.size, sticky: sticky)
    }

    private func lassoAction(_ a: LassoAction) {
        switch a {
        case .delete:
            editImages(name: "Delete") { _ in nil }
            editSelection(name: "Delete") { _ in nil }
            clearSelection()
        case .duplicate:
            duplicateSelection()
        case .copy:
            copySelection()
        case .crop:
            beginCrop()
        case .ask:
            if refused(.lassoAsk) { return }
            lassoAsk.setFan(lassoPromptFan(sticky: true))
        }
    }

    /// Moves and scales the selected ink and pictures by `t`, line widths too, as one undo step.
    private func transformSelection(_ t: CGAffineTransform, name: String) {
        guard let sel = context.selection else { return }
        // The drawn rectangle grows and shrinks with what it holds.
        context.selection?.area = sel.area?.applying(t)
        context.selection?.bounds = sel.bounds?.applying(t)
        editImages(name: name) { row in
            var r = row
            let f = SectionView.frame(ofImage: row).applying(t)
            r.data["x"] = .double(f.minX)
            r.data["y"] = .double(f.minY)
            r.data["w"] = .double(f.width)
            r.data["h"] = .double(f.height)
            return r
        }
        editSelection(name: name) { stroke in
            var st = stroke
            st.transform = stroke.transform.concatenating(t)
            return st
        }
    }

    /// Changes (or, returning nil, removes) each selected stroke, as one undo step.
    private func editSelection(name: String, _ change: (PKStroke) -> PKStroke?) {
        guard let sel = context.selection, let v = views[sel.sectionId] else { return }
        guard !sel.keys.isEmpty else { return refreshSelection(in: v) }
        let before = v.canvas.drawing
        var strokes: [PKStroke] = []
        for stroke in before.strokes {
            if sel.keys.contains(StrokeCodec.key(stroke)) {
                if let next = change(stroke) { strokes.append(next) }
            } else {
                strokes.append(stroke)
            }
        }
        commit(PKDrawing(strokes: strokes), in: v, before: before, name: name)
        refreshSelection(in: v)
    }

    private func duplicateSelection() {
        guard let sel = context.selection, let v = views[sel.sectionId] else { return }
        let before = v.canvas.drawing
        let shift = CGAffineTransform(translationX: 24, y: 24)
        let copies = before.strokes.filter { sel.keys.contains(StrokeCodec.key($0)) }.map {
            PKStroke(ink: $0.ink, path: $0.path, transform: $0.transform.concatenating(shift), mask: $0.mask, randomSeed: UInt32.random(in: 1...UInt32.max))
        }
        if !copies.isEmpty { commit(PKDrawing(strokes: before.strokes + copies), in: v, before: before, name: "Duplicate") }
        let pictures = v.images.filter { sel.images.contains($0.id) }.map { row in
            newImage(row.data, in: v, shift: shift)
        }
        addImages(pictures, name: "Duplicate")
        // The copies become the selection, to drag into place.
        context.selection?.keys = Set(copies.map(StrokeCodec.key))
        context.selection?.images = Set(pictures.map(\.id))
        context.selection?.area = sel.area?.applying(shift)
        context.selection?.bounds = sel.bounds?.applying(shift)
        refreshSelection(in: v)
    }

    // MARK: Pictures

    /// A new picture on `v` from another's data, moved by `shift`.
    private func newImage(_ data: JSONValue, in v: SectionView, shift: CGAffineTransform) -> Entity {
        var d = data
        let f = CGRect(x: data["x"]?.double ?? 0, y: data["y"]?.double ?? 0, width: data["w"]?.double ?? 0, height: data["h"]?.double ?? 0).applying(shift)
        d["x"] = .double(f.minX.rounded())
        d["y"] = .double(f.minY.rounded())
        return Entity(id: newId(), kind: .image, notebookId: context.notebookId, parentId: v.section.id, data: d, hlc: "", deleted: false, dirty: true)
    }

    /// Writes new pictures; undo deletes them.
    private func addImages(_ rows: [Entity], name: String) {
        guard !rows.isEmpty else { return }
        saveImages(rows, undoTo: rows.map { var r = $0; r.deleted = true; return r }, name: name)
    }

    /// Changes (or, returning nil, deletes) each selected picture.
    private func editImages(name: String, _ change: (Entity) -> Entity?) {
        guard let sel = context.selection, let v = views[sel.sectionId] else { return }
        let rows = v.images.filter { sel.images.contains($0.id) }
        guard !rows.isEmpty else { return }
        saveImages(rows.map { change($0) ?? { var r = $0; r.deleted = true; return r }($0) }, undoTo: rows, name: name)
    }

    /// Writes picture rows (as they show on their pages) with an undo step that writes `before` back; in
    /// the same event as a stroke change, the two are one step.
    private func saveImages(_ rows: [Entity], undoTo before: [Entity], name: String) {
        keepImages(rows.map(kept), undoTo: before.map(kept), name: name)
    }

    /// A row that shows on a page as it's kept: on the page itself, or on what one of its lines opened.
    private func kept(_ row: Entity) -> Entity { views[row.parentId]?.stored(row) ?? row }

    /// The mounted page something is written on, by its row's parent.
    private func page(of parent: String) -> SectionView? {
        views[parent] ?? views.values.first { FoldRow.isOn(parent, section: $0.section.id) }
    }

    /// The same with rows as they're kept, so an undo is right whatever is open by then.
    private func keepImages(_ rows: [Entity], undoTo before: [Entity], name: String) {
        view.window?.undoManager?.registerUndo(withTarget: self) { vc in
            MainActor.assumeIsolated {
                vc.clearSelection()
                vc.keepImages(before, undoTo: rows, name: name)
            }
        }
        view.window?.undoManager?.setActionName(name)
        guard let saved = try? context.database.save(rows) else { return }
        for v in views.values { v.mergeImages(saved) }
        context.sync.requestEditSync(reason: "image")
    }

    // MARK: Copy and paste

    /// Copies the selected ink and pictures as they are, to place with a tap and still edit. A
    /// rectangle holding neither copies that part of the page as a picture to place instead
    /// (printed content, text). Either way the system clipboard gets a picture of it, for other
    /// apps.
    private func copySelection() {
        guard let sel = context.selection, let v = views[sel.sectionId] else { return }
        let strokes = v.canvas.drawing.strokes.filter { sel.keys.contains(StrokeCodec.key($0)) }
        let pictures = v.images.filter { sel.images.contains($0.id) }.map(\.data)
        let image = sel.pictureArea(on: v.bounds).map { v.snapshot(scale: 2, area: $0) }
        if let image { UIPasteboard.general.image = image }
        guard !strokes.isEmpty || !pictures.isEmpty else {
            if let image { pasteImage(image) }
            return
        }
        Self.clipboard = (strokes, pictures, sel.box)
        Self.clipboardCount = UIPasteboard.general.changeCount
        clearSelection()
        setPasting(true)
    }

    /// The selected picture the crop frame opens on, and where its frame starts: the whole
    /// picture, whatever the lasso drew around it, so the crop is set by dragging the frame alone.
    private func cropCandidate() -> (row: Entity, keep: CGRect)? {
        guard let sel = context.selection, let v = views[sel.sectionId],
              let row = v.images.first(where: { sel.images.contains($0.id) }) else { return nil }
        return (row, SectionView.frame(ofImage: row))
    }

    /// Opens a crop frame on the selected picture (CropView): its edges, corners and inside drag;
    /// the bar at the top crops, resets or cancels, and a tap elsewhere crops too.
    private func beginCrop() {
        guard let sel = context.selection, let v = views[sel.sectionId], let c = cropCandidate() else { return }
        finishCrop(apply: false)
        for f in [lassoAsk, lassoEdit] { f.close() }
        let frame = CropView(image: SectionView.frame(ofImage: c.row), keep: c.keep)
        v.addSubview(frame)
        context.cropping = c.row.id
        v.showSelection()

        let size = UILabel()
        size.font = .monospacedDigitSystemFont(ofSize: 15, weight: .medium)
        size.textColor = UIColor.white.withAlphaComponent(0.75)
        let show = { (r: CGRect) in size.text = "\(Int(r.width.rounded())) × \(Int(r.height.rounded()))" }
        show(frame.keep)
        func button(_ title: String, prominent: Bool, _ act: @escaping () -> Void) -> UIButton {
            var conf: UIButton.Configuration = prominent ? .filled() : .plain()
            conf.title = title
            conf.baseForegroundColor = .white
            conf.cornerStyle = .capsule
            if prominent { conf.baseBackgroundColor = .systemBlue }
            return UIButton(configuration: conf, primaryAction: UIAction { _ in act() })
        }
        let stack = UIStackView(arrangedSubviews: [
            size,
            button("Reset", prominent: false) { [weak frame] in frame.map { $0.setKeep($0.image) } },
            button("Cancel", prominent: false) { [weak self] in self?.finishCrop(apply: false) },
            button("Crop", prominent: true) { [weak self] in self?.finishCrop(apply: true) },
        ])
        stack.spacing = 4
        stack.alignment = .center
        stack.isLayoutMarginsRelativeArrangement = true
        stack.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 6)
        let bar = UIView()
        bar.backgroundColor = UIColor(white: 0.1, alpha: 0.92)
        bar.overrideUserInterfaceStyle = .dark
        bar.accessibilityLabel = "Crop: drag the frame's edges and corners, or slide it"
        bar.addSubview(stack)
        let fit = stack.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        // Room for a wider size readout, so the bar doesn't jump as it changes.
        let barSize = CGSize(width: fit.width + 40, height: fit.height)
        stack.frame = CGRect(origin: .zero, size: barSize)
        bar.frame = CGRect(x: (overlay.bounds.width - barSize.width) / 2, y: overlay.safeAreaInsets.top + 16, width: barSize.width, height: barSize.height)
        bar.layer.cornerRadius = barSize.height / 2
        bar.autoresizingMask = [.flexibleLeftMargin, .flexibleRightMargin]
        overlay.insertSubview(bar, belowSubview: overlay.note)
        frame.onChange = show
        crop = (frame, v.section.id, c.row.id, bar)
        updateBook()
        placeLassoCircle()
    }

    /// Closes the crop frame, cropping the picture to it when `apply`.
    private func finishCrop(apply: Bool) {
        guard let c = crop else { return }
        crop = nil
        context.cropping = nil
        c.view.removeFromSuperview()
        c.bar.removeFromSuperview()
        let v = views[c.sectionId]
        if apply, let v, let row = v.images.first(where: { $0.id == c.imageId }) {
            let keep = c.view.keep
            if keep.integral != SectionView.frame(ofImage: row).integral, keep.width >= 1, keep.height >= 1 {
                cropImages([(row, keep)])
            }
        }
        v?.showSelection()
        placeLassoCircle()
    }

    /// Cuts each picture down to its `keep` rectangle, as one undo step.
    private func cropImages(_ cuts: [(row: Entity, keep: CGRect)]) {
        let cropped = cuts.compactMap { row, keep -> Entity? in
            let f = SectionView.frame(ofImage: row)
            guard let cg = SectionView.image(src: row.data["src"]?.string ?? "")?.cgImage else { return nil }
            let sx = CGFloat(cg.width) / f.width, sy = CGFloat(cg.height) / f.height
            let px = CGRect(x: (keep.minX - f.minX) * sx, y: (keep.minY - f.minY) * sy, width: keep.width * sx, height: keep.height * sy).integral
            guard let part = cg.cropping(to: px), let (src, _) = Self.imageDataURL(UIImage(cgImage: part)) else { return nil }
            var r = row
            r.data["x"] = .double(keep.minX.rounded())
            r.data["y"] = .double(keep.minY.rounded())
            r.data["w"] = .double(keep.width.rounded())
            r.data["h"] = .double(keep.height.rounded())
            r.data["src"] = .string(src)
            return r
        }
        guard !cropped.isEmpty else { return note("Couldn't crop that image", seconds: 1.5) }
        saveImages(cropped, undoTo: cuts.map(\.row).filter { r in cropped.contains { $0.id == r.id } }, name: "Crop")
        if let sel = context.selection, let v = views[sel.sectionId] { refreshSelection(in: v) }
        note("Cropped", seconds: 1.2)
    }

    /// Whichever was copied last: ink and pictures from a notebook, or a picture from another app.
    private func paste() {
        if UIPasteboard.general.hasImages, Self.clipboard == nil || UIPasteboard.general.changeCount != Self.clipboardCount { return pasteImage() }
        setPasting(true)
    }

    /// The clipboard's picture, to be placed with a tap like copied ink (`placeImage` in
    /// src/lib/page-images.ts: half its pixel size, so a copied area keeps its size, at most 900 wide).
    private func pasteImage(_ copied: UIImage? = nil) {
        guard let image = copied ?? UIPasteboard.general.image, let (src, px) = Self.imageDataURL(image) else {
            return note("No image to paste, or it's too large", seconds: 1.5)
        }
        let w = max(24, min(900, px.width / 2)), h = w * px.height / max(1, px.width)
        let data: JSONValue = .object(["x": .double(0), "y": .double(0), "w": .double(w.rounded()), "h": .double(h.rounded()), "src": .string(src)])
        Self.clipboard = ([], [data], CGRect(x: 0, y: 0, width: w.rounded(), height: h.rounded()))
        Self.clipboardCount = UIPasteboard.general.changeCount
        clearSelection()
        setPasting(true)
    }

    /// PNG when small (sharp text), else JPEG, at most 2400 px on its longer side and about 1.1 MB
    /// (`encodeImage` in src/lib/page-images.ts), with its size in pixels.
    private static func imageDataURL(_ image: UIImage) -> (String, CGSize)? {
        let px = max(image.size.width, image.size.height) * image.scale
        let fit = min(1, 2400 / max(px, 1))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let size = CGSize(width: (image.size.width * image.scale * fit).rounded(), height: (image.size.height * image.scale * fit).rounded())
        let drawn = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        // Base64 is 4/3 the size; the web's limit counts the whole data: URL.
        if let png = drawn.pngData(), png.count <= 800_000 { return ("data:image/png;base64," + png.base64EncodedString(), size) }
        for q in [0.85, 0.7, 0.5] as [CGFloat] {
            if let jpg = drawn.jpegData(compressionQuality: q), jpg.count <= 800_000 { return ("data:image/jpeg;base64," + jpg.base64EncodedString(), size) }
        }
        return nil
    }

    /// Paste mode: a bar says to tap where the ink goes, and cancels it.
    private func setPasting(_ on: Bool) {
        guard on != context.pasting, !on || Self.clipboard != nil else { return }
        context.pasting = on
        pasteTap.isEnabled = on
        pencilLasso.isEnabled = !on && context.tool.kind == .lasso
        pencilPaint.isEnabled = !on && context.tool.kind == .painter
        views.values.forEach { $0.applyTool() }
        if pasteBar.superview == nil {
            var c = UIButton.Configuration.filled()
            c.cornerStyle = .capsule
            c.image = UIImage(systemName: "xmark.circle.fill")
            c.imagePlacement = .trailing
            c.imagePadding = 8
            pasteBar.configuration = c
            pasteBar.addAction(UIAction { [weak self] _ in self?.setPasting(false) }, for: .primaryActionTriggered)
            overlay.addSubview(pasteBar)
        }
        let n = Self.clipboard?.strokes.count ?? 0, m = Self.clipboard?.images.count ?? 0
        let what = [n > 0 ? "\(n) stroke\(n == 1 ? "" : "s")" : nil, m == 1 && n == 0 ? "the image" : m > 0 ? "\(m) image\(m == 1 ? "" : "s")" : nil]
        pasteBar.configuration?.title = "Tap where to paste " + what.compactMap { $0 }.joined(separator: " and ")
        pasteBar.accessibilityLabel = "Tap the page where to paste the copied ink, or tap here to cancel"
        pasteBar.isHidden = !on
        let s = pasteBar.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        pasteBar.frame = CGRect(x: (overlay.bounds.width - s.width) / 2, y: overlay.safeAreaInsets.top + 16, width: s.width, height: s.height)
        if on { overlay.bringSubviewToFront(pasteBar) }
    }

    /// Puts the copied ink centred where the tap was, in the section under it, selected so it
    /// can be dragged, resized or pasted again.
    @objc private func pasteTapped(_ g: UITapGestureRecognizer) {
        guard let clip = Self.clipboard,
              let v = views.values.first(where: { $0.bounds.contains(g.location(in: $0)) }) else { return }
        let p = g.location(in: v)
        // Kept on the page's width; it may run past the bottom, like ink written there.
        let x = min(max(p.x, clip.box.width / 2), max(clip.box.width / 2, SectionView.pageWidth - clip.box.width / 2))
        let shift = CGAffineTransform(translationX: x - clip.box.midX, y: max(p.y, clip.box.height / 2) - clip.box.midY)
        let before = v.canvas.drawing
        let copies = clip.strokes.map {
            PKStroke(ink: $0.ink, path: $0.path, transform: $0.transform.concatenating(shift), mask: $0.mask, randomSeed: UInt32.random(in: 1...UInt32.max))
        }
        setPasting(false)
        if !copies.isEmpty { commit(PKDrawing(strokes: before.strokes + copies), in: v, before: before, name: "Paste") }
        let pictures = clip.images.map { newImage($0, in: v, shift: shift) }
        addImages(pictures, name: "Paste")
        clearSelection()
        context.selection = InkSelection(sectionId: v.section.id, keys: Set(copies.map(StrokeCodec.key)), box: clip.box.applying(shift), images: Set(pictures.map(\.id)))
        refreshSelection(in: v)
        showLassoCircle()
        note("Pasted " + Self.selectedNote(copies.count, pictures.count).replacingOccurrences(of: " selected", with: ""))
    }

    /// Writes a drawing change with an undo step that puts `before` back.
    private func commit(_ drawing: PKDrawing, in v: SectionView, before: PKDrawing, name: String) {
        commit([(v.section.id, before, drawing)], name: name)
    }

    /// Takes a section off screen (scrolled away): it reads its rows again when it mounts.
    func unmount(_ id: String) {
        guard let v = views[id] else { return }
        v.teardown()
        v.removeFromSuperview()
        views[id] = nil
    }

    /// Writes changes to one or more sections as a single undo step. Only the strokes that changed
    /// are written (StrokeCodec rows, by id), so the undo puts back exactly those, whether or not
    /// their sections are still mounted then, and never touches ink added since.
    private func commit(_ changes: [(id: String, before: PKDrawing, after: PKDrawing)], name: String) {
        var before: [Entity] = [], after: [Entity] = []
        var shows: [(SectionView, PKDrawing, [(Entity, StrokeCodec.Key)])] = []
        for c in changes {
            guard let v = views[c.id] else { continue }
            let d = v.strokeChanges(from: c.before, to: c.after)
            before += d.before.map(v.stored)
            after += d.after.map { v.stored($0.0) }
            shows.append((v, c.after, d.after))
        }
        show(commitStrokes(after, undoTo: before, name: name), shows)
    }

    /// Each section shows its new drawing, with the stored rows (now stamped) as its tracking.
    private func show(_ saved: [Entity]?, _ shows: [(SectionView, PKDrawing, [(Entity, StrokeCodec.Key)])]) {
        guard let saved else { return }
        let byId = Dictionary(saved.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        for (v, drawing, rows) in shows { v.adopt(drawing, saved: rows.map { r in (byId[r.0.id].map { v.shown($0) ?? $0 } ?? r.0, r.1) }) }
    }

    /// Stores stroke rows (as they're kept) as one undo step whose undo puts `before` back (StrokeUndo).
    @discardableResult
    func commitStrokes(_ after: [Entity], undoTo before: [Entity], name: String) -> [Entity]? {
        guard !after.isEmpty, let saved = try? context.save(after) else { return nil }
        view.window?.undoManager?.registerUndo(withTarget: self) { vc in
            MainActor.assumeIsolated {
                vc.clearSelection()
                vc.revertStrokes(to: before, from: saved, name: name)
            }
        }
        view.window?.undoManager?.setActionName(name)
        context.sync.requestEditSync(reason: name.lowercased())
        return saved
    }

    /// Undo (and redo) of a stroke step: each row goes back to `target` only while it still holds
    /// what the step wrote (`from`); a stroke edited since, here or on another device, is left as
    /// it is now. Mounted sections read their ink again; others will when they mount.
    func revertStrokes(to target: [Entity], from written: [Entity], name: String) {
        let ids = written.map(\.id)
        guard let current = try? context.database.writer.read({ try Entity.fetchAll($0, keys: ids) }) else { return }
        let now = Dictionary(current.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        // As stored: numbers come back from SQLite as written there (100.0 reads as 100).
        let stored = { (v: JSONValue) in (try? JSONValue.parse(v.serialized())) ?? v }
        let still = Set(written.filter { w in
            guard let c = now[w.id] else { return false }
            return stored(c.data) == stored(w.data) && c.parentId == w.parentId && c.deleted == w.deleted
        }.map(\.id))
        let back = target.filter { still.contains($0.id) }
        let from = current.filter { still.contains($0.id) }
        guard let saved = commitStrokes(back, undoTo: from, name: name) else { return }
        for id in Set(saved.map(\.parentId) + from.map(\.parentId)) {
            guard let v = page(of: id) else { continue }
            Task { await v.reloadStrokes() }
        }
    }

    /// The selected strokes of `v` (drawn as `start`) moved by `shift` into `target`: the same rows,
    /// with their new section and position, as one undo step.
    func moveStrokes(_ keys: Set<StrokeCodec.Key>, from v: SectionView, start: PKDrawing, to target: SectionView, shift: CGAffineTransform) {
        let device = context.database.device
        let ids = v.strokeIds(start)
        var before: [Entity] = [], after: [(Entity, StrokeCodec.Key)] = []
        var moved: [PKStroke] = [], rest: [PKStroke] = []
        for (id, stroke) in zip(ids, start.strokes) {
            guard keys.contains(StrokeCodec.key(stroke)) else { rest.append(stroke); continue }
            var st = stroke
            st.transform = stroke.transform.concatenating(shift)
            moved.append(st)
            guard let id, let row = v.storedStroke(id) else { continue }
            var next = row
            next.parentId = target.section.id
            next.data = StrokeCodec.data(for: st, device: device, layerId: InkLayers.layer(of: row.data))
            before.append(v.stored(row))
            after.append((target.stored(next), StrokeCodec.key(st)))
        }
        let into = target.canvas.drawing
        show(commitStrokes(after.map(\.0), undoTo: before, name: "Move"),
             [(v, PKDrawing(strokes: rest), after), (target, PKDrawing(strokes: into.strokes + moved), after)])
    }

    private func refreshSelection(in v: SectionView) {
        guard let sel = context.selection else { return }
        let chosen = v.canvas.drawing.strokes.filter { sel.keys.contains(StrokeCodec.key($0)) }
        let pictures = v.images.filter { sel.images.contains($0.id) }.map(SectionView.frame(ofImage:))
        let content = (AskSelection.box(chosen).map { [$0] } ?? []) + pictures
        let shown = content.dropFirst().reduce(content.first) { $0?.union($1) }
        guard let box = sel.area.map({ shown?.union($0) ?? $0 }) ?? shown else { return clearSelection() }
        context.selection?.box = box
        v.showSelection()
        placeLassoCircle()
    }

    /// Dragging the selection box moves the ink with it, into another section too: while dragging,
    /// the ink floats above the page; letting go writes the move into the section under the
    /// selection's centre.
    private func dragSelection(_ v: SectionView, by d: CGPoint, state: UIGestureRecognizer.State) {
        guard let sel = context.selection, sel.sectionId == v.section.id else { return }
        let rect = sel.box.insetBy(dx: -8, dy: -8)
        switch state {
        case .began:
            liftSelection(v, sel)
        case .changed:
            dragFloat?.frame = rect.offsetBy(dx: v.frame.minX + d.x, dy: v.frame.minY + d.y)
        case .ended:
            guard let start = dragStart else { return }
            endDrag(v)
            v.setDrawing(start, save: false)
            let centre = CGPoint(x: v.frame.minX + sel.box.midX + d.x, y: v.frame.minY + sel.box.midY + d.y)
            let target = views.values.first { $0.frame.contains(centre) } ?? v
            let shift = CGAffineTransform(translationX: d.x + v.frame.minX - target.frame.minX, y: d.y + v.frame.minY - target.frame.minY)
            context.selection?.area = sel.area?.applying(shift)
            context.selection?.bounds = sel.bounds?.applying(shift)
            let pictures = v.images.filter { sel.images.contains($0.id) }
            let movedPictures = pictures.map { row in
                var r = row
                let f = SectionView.frame(ofImage: row).applying(shift)
                r.data["x"] = .double(f.minX.rounded())
                r.data["y"] = .double(f.minY.rounded())
                r.parentId = target.section.id
                return r
            }
            if !pictures.isEmpty { saveImages(movedPictures, undoTo: pictures, name: "Move") }
            if sel.keys.isEmpty {
                context.selection?.sectionId = target.section.id
                v.showSelection()
            } else if target === v {
                let after = PKDrawing(strokes: start.strokes.map { stroke in
                    guard sel.keys.contains(StrokeCodec.key(stroke)) else { return stroke }
                    var st = stroke
                    st.transform = stroke.transform.concatenating(shift)
                    return st
                })
                commit(after, in: v, before: start, name: "Move")
            } else {
                moveStrokes(sel.keys, from: v, start: start, to: target, shift: shift)
                context.selection?.sectionId = target.section.id
                v.showSelection()
            }
            refreshSelection(in: target)
        default:
            if let start = dragStart { v.setDrawing(start, save: false) }
            endDrag(v)
            v.showSelection()
            placeLassoCircle()
        }
    }

    /// Floats a picture of the selected ink and pictures above the page and hides them on it, for
    /// a drag or a resize to move; endDrag puts things back.
    private func liftSelection(_ v: SectionView, _ sel: InkSelection) {
        let rect = sel.box.insetBy(dx: -8, dy: -8)
        let start = v.canvas.drawing
        dragStart = start
        for f in [lassoAsk, lassoEdit] { f.close() }
        overlay.lassoCircle?.isHidden = true
        let picked = PKDrawing(strokes: start.strokes.filter { sel.keys.contains(StrokeCodec.key($0)) })
        var ink: UIImage?
        let scale = min(4, traitCollection.displayScale * scrollView.zoomScale)
        UITraitCollection(userInterfaceStyle: .light).performAsCurrent { ink = picked.picture(from: rect, scale: scale) }
        // The selected pictures float with the ink, under it.
        let pictures = v.images.filter { sel.images.contains($0.id) }
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        let image = UIGraphicsImageRenderer(size: rect.size, format: format).image { _ in
            for p in pictures {
                SectionView.image(src: p.data["src"]?.string ?? "")?.draw(in: SectionView.frame(ofImage: p).offsetBy(dx: -rect.minX, dy: -rect.minY))
            }
            ink?.draw(in: CGRect(origin: .zero, size: rect.size))
        }
        v.hiddenImages = sel.images
        let float = UIImageView(image: image)
        float.frame = rect.offsetBy(dx: v.frame.minX, dy: v.frame.minY)
        float.layer.borderColor = UIColor.systemBlue.withAlphaComponent(0.6).cgColor
        float.layer.borderWidth = 1
        float.isUserInteractionEnabled = false
        column.addSubview(float)
        dragFloat?.removeFromSuperview()
        dragFloat = float
        v.setDrawing(PKDrawing(strokes: start.strokes.filter { !sel.keys.contains(StrokeCodec.key($0)) }), save: false)
        // Still tracking the gesture; the floating copy shows where it is.
        v.selectionView.alpha = 0
    }

    /// Dragging a handle on the selection box stretches the ink and pictures, Figma style: a
    /// corner scales them in proportion from the opposite corner, a side stretches one way. Near
    /// the size it started at it snaps there (a tick on the Pencil Pro). The floating copy and a
    /// size readout follow the finger; letting go writes it as one undo step.
    private func resizeSelection(_ v: SectionView, _ h: BoxHandle, by d: CGPoint, state: UIGestureRecognizer.State) {
        guard let sel = context.selection, sel.sectionId == v.section.id else { return }
        let from = sel.box
        switch state {
        case .began:
            cancelRoll()
            liftSelection(v, sel)
            resizeTo = from
            resizeSnapped = true
        case .changed:
            guard dragStart != nil, from.width > 0, from.height > 0 else { return }
            let page = CGRect(x: 0, y: 0, width: SectionView.pageWidth, height: v.bounds.height)
            var to = BoxResize.resize(from, h, by: d, keepRatio: h.isCorner, min: 8, within: page)
            let snapped = h.isCorner && abs(to.width / from.width - 1) < 0.04
            if snapped { to = from }
            if snapped && !resizeSnapped, let float = dragFloat {
                haptics.alignmentOccurred(at: lastPencil ?? column.convert(CGPoint(x: float.frame.midX, y: float.frame.midY), to: view))
            }
            resizeSnapped = snapped
            resizeTo = to
            let t = BoxResize.map(from, to: to)
            let shown = from.insetBy(dx: -8, dy: -8).applying(t).offsetBy(dx: v.frame.minX, dy: v.frame.minY)
            dragFloat?.frame = shown
            let k = to.width / from.width
            let size = "\(Int(to.width.rounded())) × \(Int(to.height.rounded()))"
            showSizeReadout(h.isCorner ? "\(size)  ·  \(Int((k * 100).rounded()))%" : size, under: column.convert(shown, to: overlay))
        case .ended:
            guard let start = dragStart else { return }
            let to = resizeTo ?? from
            endDrag(v)
            v.setDrawing(start, save: false)
            if to != from {
                transformSelection(BoxResize.map(from, to: to), name: "Resize")
            } else {
                v.showSelection()
                placeLassoCircle()
            }
        default:
            if let start = dragStart { v.setDrawing(start, save: false) }
            endDrag(v)
            v.showSelection()
            placeLassoCircle()
        }
    }

    /// The size pill under a resizing selection (overlay coordinates).
    private func showSizeReadout(_ text: String, under r: CGRect) {
        let label = sizeReadout ?? {
            let l = UILabel()
            l.font = .monospacedDigitSystemFont(ofSize: 13, weight: .semibold)
            l.textColor = .white
            l.textAlignment = .center
            l.backgroundColor = UIColor(hex: "#3b82f6")
            l.layer.cornerRadius = 6
            l.layer.masksToBounds = true
            overlay.insertSubview(l, belowSubview: overlay.note)
            sizeReadout = l
            return l
        }()
        label.text = text
        let s = label.sizeThatFits(CGSize(width: 400, height: 40))
        let w = s.width + 16, hgt = s.height + 8
        let x = min(max(8, r.midX - w / 2), overlay.bounds.width - w - 8)
        let below = r.maxY + 8
        let y = below + hgt <= overlay.bounds.height - 8 ? below : max(overlay.safeAreaInsets.top + 8, r.minY - hgt - 8)
        label.frame = CGRect(x: x, y: y, width: w, height: hgt)
    }

    private func endDrag(_ v: SectionView) {
        sizeReadout?.removeFromSuperview()
        sizeReadout = nil
        resizeTo = nil
        v.hiddenImages = []
        dragFloat?.removeFromSuperview()
        dragFloat = nil
        dragStart = nil
        v.selectionView.alpha = 1
    }

    // MARK: Prompts

    private func pickPrompt(_ id: String, fromSelection: Bool) {
        guard var p = prompts.first(where: { $0.id == id }) else { return }
        // From the lasso, "as set in the chat" means the selection (LassoCircle's onPrompt).
        if fromSelection && p.context == .chat { p.context = .selection }
        sendPrompt(p, fromSelection: fromSelection)
    }

    private func sendPrompt(_ p: ChatPrompt, fromSelection: Bool) {
        if refused(p.voice ? .voiceAsk : fromSelection ? .lassoAsk : .prompt) { return }
        if p.voice {
            startRecording(p, fromSelection: fromSelection)
        } else if !p.send {
            let alert = UIAlertController(title: p.label, message: nil, preferredStyle: .alert)
            alert.addTextField { $0.text = p.text }
            alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
            alert.addAction(UIAlertAction(title: "Send", style: .default) { [weak self, weak alert] _ in
                let text = alert?.textFields?.first?.text ?? ""
                guard !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
                self?.deliver(p, text: text, audio: nil, fromSelection: fromSelection)
            })
            present(alert, animated: true)
        } else {
            deliver(p, text: nil, audio: nil, fromSelection: fromSelection)
        }
    }

    private func startRecording(_ p: ChatPrompt, fromSelection: Bool) {
        Task { [weak self] in
            guard let self else { return }
            do {
                try await recorder.start()
            } catch {
                note(error.localizedDescription, seconds: 3)
                return
            }
            let bar = RecorderBar(title: p.label)
            bar.center = CGPoint(x: overlay.bounds.midX, y: overlay.bounds.height - overlay.safeAreaInsets.bottom - 56)
            recorder.onInterrupted = { [weak self, weak bar] in
                bar?.removeFromSuperview()
                self?.note("Recording stopped: a call or another app took the microphone. Nothing was sent.", seconds: 4)
            }
            bar.onCancel = { [weak self, weak bar] in
                self?.recorder.cancel()
                bar?.removeFromSuperview()
            }
            bar.onSend = { [weak self, weak bar] in
                bar?.removeFromSuperview()
                guard let self, let audio = self.recorder.finish() else { return }
                self.deliver(p, text: nil, audio: audio, fromSelection: fromSelection)
            }
            overlay.addSubview(bar)
            recorderBar = bar
        }
    }

    private func deliver(_ p: ChatPrompt, text: String?, audio: Data?, fromSelection: Bool) {
        // Checked again at send: the paper may have started on another device meanwhile.
        if refused(audio != nil ? .voiceAsk : .prompt) { return }
        let selection: PromptSender.Selection?
        do { selection = fromSelection ? try selectionCrop() : nil }
        catch { return note(error.localizedDescription, seconds: 4) }
        let sender = PromptSender(notebookId: context.notebookId, title: notebookTitle(), sections: sections,
                                  currentSectionId: currentSection()?.id, database: context.database,
                                  render: { [weak self] s, i, scale, area in try await self?.renderSection(s, index: i, scale: scale, area: area) },
                                  handwriting: { [weak self] scope in await self?.handwritingNote(scope) },
                                  span: settings.settings.sectionSpan, view: screenView(), reading: notebookReading())
        Task {
            do {
                let sent = try await sender.send(p, text: text, selection: selection, audio: audio)
                context.sync.requestSync(reason: "chat")
                if sent.turn == nil { note(sent.note, seconds: 4) }
            } catch {
                note(error.localizedDescription, seconds: 3)
            }
        }
    }

    /// The handwriting in what a prompt sends, read on the iPad: the selection or this section now,
    /// the whole notebook from the search index.
    private func handwritingNote(_ scope: ChatPrompt.Context) async -> JSONValue? {
        switch scope {
        case .selection:
            guard let sel = context.selection, let v = views[sel.sectionId] else { return nil }
            let ink = PKDrawing(strokes: v.canvas.drawing.strokes.filter { sel.keys.contains(StrokeCodec.key($0)) })
            return HandwritingReader.file(await HandwritingReader.read(ink), about: "the lassoed ink")
        case .section, .chat:
            guard let s = currentSection() else { return nil }
            let ids = ScreenView.ids(sections, focused: s.id, span: settings.settings.sectionSpan, view: screenView())
            var parts: [String] = []
            for id in ids {
                var ink = views[id]?.canvas.drawing
                if ink == nil { ink = try? await context.database.writer.read { try HandwritingReader.drawing($0, sectionId: id) } }
                guard let ink else { continue }
                let lines = await HandwritingReader.read(ink)
                if ids.count == 1 { parts = lines } else if !lines.isEmpty, let i = sections.firstIndex(where: { $0.id == id }) {
                    parts.append("## Section \(i + 1)\n\(lines.joined(separator: "\n"))")
                }
            }
            return HandwritingReader.file(parts, about: ids.count == 1 ? "the ink on this section" : "the ink in each section sent")
        case .notebook:
            let ids = sections.map(\.id)
            guard let texts = try? await context.database.writer.read({ try HandwritingIndex.text($0, sectionIds: ids) }) else { return nil }
            let parts = sections.enumerated().compactMap { i, s -> String? in
                guard let t = texts[s.id], !t.isEmpty else { return nil }
                return "## Section \(i + 1)\n\(t)"
            }
            return HandwritingReader.file(parts, about: "the ink in each section (as of the last time the iPad read it)")
        case .none:
            return nil
        }
    }

    /// The selection as a picture: the section at 2× cropped to the box plus a margin.
    private func selectionCrop() throws -> PromptSender.Selection? {
        guard let sel = context.selection, let v = views[sel.sectionId] else { return nil }
        let area = sel.box.insetBy(dx: -AskSelection.pad, dy: -AskSelection.pad)
        let part = try v.promptPicture(scale: 2, area: area)
        return PromptSender.Selection(sectionId: sel.sectionId, png: part.png, width: part.width, height: part.height)
    }

    /// A section's picture for a bundle: the mounted view, or one built off screen for it.
    private func renderSection(_ s: Entity, index: Int, scale: CGFloat, area: CGRect?) async throws -> PromptSender.Picture {
        let v = views[s.id] ?? SectionView(section: s, index: index, context: context)
        defer { if views[s.id] !== v { v.teardown() } }
        await v.settle(timeout: views[s.id] == nil ? 5 : 2)
        return try v.promptPicture(scale: scale, area: area)
    }

    // MARK: Hovering Pencil

    /// A tick in a Pencil Pro, where the Pencil last was.
    private func tick() {
        haptics.alignmentOccurred(at: lastPencil ?? overlay.convert(overlay.toolCircle.center, to: view))
    }

    @objc private func hovered(_ g: UIHoverGestureRecognizer) {
        switch g.state {
        case .began, .changed:
            lastPencil = g.location(in: view)
            showHoverRing(at: g.location(in: overlay))
            rollChanged(g)
        default:
            hoverRing.hide()
            endRoll()
        }
    }

    private func showHoverRing(at p: CGPoint) {
        let kind = context.tool.kind
        // The eraser has PencilKit's own preview (its X), so nothing is added for it here.
        guard UIPencilInteraction.prefersHoverToolPreview, kind == .lasso || kind == .painter, roll?.start == nil,
              let v = views.values.first(where: { $0.bounds.contains(overlay.convert(p, to: $0)) }) else { return hoverRing.hide() }
        if kind == .painter {
            hoverRing.show(at: p, diameter: Self.paintDot, dashed: false, dot: UIColor(hex: context.tool.paintColor))
        } else {
            hoverRing.show(at: p, diameter: 18, dashed: true)
        }
    }

    // MARK: Painter

    /// The painter's tip on screen, while hovering and painting (points).
    private static let paintDot: CGFloat = 7

    /// Recolours the strokes the Pencil's tip passes over (scroll view points) to the paint colour,
    /// on screen at once; endPaint writes them as one undo step. Like the eraser it's a point: a
    /// stroke changes only where the tip crosses its line. A stroke already that colour is left alone.
    private func paint(along points: [CGPoint]) {
        guard var state = paint, let color = UIColor(hex: context.tool.paintColor) else { return }
        let hex = context.tool.paintColor.lowercased()
        // Just enough slack for a hairline to be hit; no brush width.
        let r: CGFloat = 1.5
        for p in points {
            guard let v = views.values.first(where: { $0.bounds.contains(scrollView.convert(p, to: $0)) }) else {
                state.last = nil
                continue
            }
            let q = scrollView.convert(p, to: v)
            // Points along the move a radius apart at most, so a fast stroke misses nothing.
            let from = state.last.map { scrollView.convert($0, to: v) } ?? q
            let steps = max(1, Int(ceil(hypot(q.x - from.x, q.y - from.y) / 2)))
            let path = (1...steps).map { i in CGPoint(x: from.x + (q.x - from.x) * CGFloat(i) / CGFloat(steps), y: from.y + (q.y - from.y) * CGFloat(i) / CGFloat(steps)) }
            let drawing = v.canvas.drawing
            var changed = false
            let strokes = drawing.strokes.map { stroke -> PKStroke in
                guard stroke.ink.color.hex.lowercased() != hex, Self.touches(stroke, path, radius: r) else { return stroke }
                changed = true
                var st = stroke
                st.ink = PKInk(stroke.ink.inkType, color: color)
                return st
            }
            if changed {
                if state.before[v.section.id] == nil { state.before[v.section.id] = drawing }
                v.setDrawing(PKDrawing(strokes: strokes), save: false)
            }
            state.last = p
            hoverRing.show(at: scrollView.convert(p, to: overlay), diameter: Self.paintDot, dashed: false, dot: color)
        }
        paint = state
    }

    /// Whether any of `points` (section coordinates) comes within `radius` of the stroke's line.
    private static func touches(_ stroke: PKStroke, _ points: [CGPoint], radius: CGFloat) -> Bool {
        let bounds = stroke.renderBounds.insetBy(dx: -radius, dy: -radius)
        let near = points.filter(bounds.contains)
        guard !near.isEmpty else { return false }
        for sample in stroke.path.interpolatedPoints(by: .distance(2)) {
            let at = sample.location.applying(stroke.transform)
            let reach = radius + CGFloat(StrokeCodec.width(forPointSize: Double(sample.size.width), marker: stroke.ink.inkType == .marker)) / 2
            if near.contains(where: { hypot($0.x - at.x, $0.y - at.y) <= reach }) { return true }
        }
        return false
    }

    private func endPaint(cancel: Bool) {
        guard let state = paint else { return }
        paint = nil
        hoverRing.hide()
        let changes = state.before.compactMap { id, before in views[id].map { (id, before, $0.canvas.drawing) } }
        if cancel {
            for (id, before, _) in changes { views[id]?.setDrawing(before, save: false) }
        } else if !changes.isEmpty {
            commit(changes.map { (id: $0.0, before: $0.1, after: $0.2) }, name: "Paint")
        }
    }

    /// Rolling the Pencil over the selection box turns the selection; leaving the box keeps the turn.
    private func rollChanged(_ g: UIHoverGestureRecognizer) {
        guard dragStart == nil, let sel = context.selection, let v = views[sel.sectionId],
              sel.box.insetBy(dx: -8, dy: -8).contains(g.location(in: v)) else { return endRoll() }
        let r = g.rollAngle
        guard var state = roll else {
            roll = (r, nil, 0)
            return
        }
        let delta = BarrelRoll.delta(r, from: state.base)
        if state.start == nil {
            guard abs(delta) >= BarrelRoll.threshold else { return }
            state.start = v.canvas.drawing
            hoverRing.hide()
            for f in [lassoAsk, lassoEdit] { f.close() }
            overlay.lassoCircle?.isHidden = true
        }
        let angle = BarrelRoll.angle(for: delta)
        if angle != state.angle, let start = state.start {
            if BarrelRoll.isDetent(angle) { haptics.alignmentOccurred(at: g.location(in: view)) }
            state.angle = angle
            v.setDrawing(rotated(start, by: angle, sel: sel), save: false)
            v.selectionView.transform = CGAffineTransform(rotationAngle: angle)
        }
        roll = state
    }

    private func rotated(_ drawing: PKDrawing, by angle: CGFloat, sel: InkSelection) -> PKDrawing {
        let t = BarrelRoll.rotation(angle, about: CGPoint(x: sel.box.midX, y: sel.box.midY))
        return PKDrawing(strokes: drawing.strokes.map { stroke in
            guard sel.keys.contains(StrokeCodec.key(stroke)) else { return stroke }
            var st = stroke
            st.transform = stroke.transform.concatenating(t)
            return st
        })
    }

    /// The Pencil left the box, touched down or went out of range: write the turn as one undo step.
    private func endRoll() {
        guard let state = roll else { return }
        roll = nil
        guard let start = state.start, let sel = context.selection, let v = views[sel.sectionId] else { return }
        v.selectionView.transform = .identity
        v.setDrawing(start, save: false)
        if state.angle != 0 {
            commit(rotated(start, by: state.angle, sel: sel), in: v, before: start, name: "Rotate")
        }
        refreshSelection(in: v)
    }

    private func cancelRoll() {
        guard let state = roll else { return }
        roll = nil
        guard let start = state.start, let sel = context.selection, let v = views[sel.sectionId] else { return }
        v.selectionView.transform = .identity
        v.setDrawing(start, save: false)
    }

    // MARK: Contents

    /// The Contents popover beside the tool circle. It only reads; a choice jumps or leaves.
    func showContents(tab: ContentsSheet.Tab = .contents) {
        overlay.closeFans()
        guard presentedViewController == nil else { return }
        let sections = sections, here = currentSection()?.id, db = context.database
        let docs = Array(Set(sections.compactMap { $0.data["pdf"]?["documentId"]?.string }))
        let sheet = ContentsSheet(
            notebookId: context.notebookId, title: notebookTitle(), startTab: tab,
            pageIDs: sections.map(\.id), readOnly: context.readOnly,
            onReturn: previousPlace == nil ? nil : { [weak self] in
                self?.dismiss(animated: true)
                self?.returnToPlace()
            },
            initial: NotebookContents.entries(sections: sections, pdfs: [:]),
            load: {
                var pdfs: [String: PDFContents] = [:]
                for doc in docs { pdfs[doc] = await PDFStore.shared.contents(documentId: doc) }
                return NotebookContents.entries(sections: sections, pdfs: pdfs)
            },
            currentId: { NotebookContents.current($0, sections: sections, sectionId: here) },
            recents: {
                let rows = (try? await db.writer.read { try AppDatabase.recentNotebooks($0, limit: 12) }) ?? []
                return rows.map { ContentsSheet.Recent(id: $0.id, title: $0.title, edited: $0.edited) }
            },
            onQuestionsOnly: { [weak self] on in
                guard let self, on != questionsOnly else { return }
                setQuestionsOnly(on)
            },
            onJump: { [weak self] id in
                self?.dismiss(animated: true)
                self?.jump(toSection: id)
            },
            onOpen: { [weak self] id in self?.dismiss(animated: true) { self?.onOpenNotebook(id) } },
            onLibrary: { [weak self] in self?.dismiss(animated: true) { self?.onClose() } },
            onCards: { [weak self] in self?.dismiss(animated: true) { self?.onCards() } },
            onDone: { [weak self] in self?.dismiss(animated: true) })
        presentSidePanel(sheet, width: 420)
    }

    // MARK: Questions only

    static let runBarHeight: CGFloat = 56

    struct FoldRun: Equatable { var key: String; var ids: [String]; var label: String; var open: Bool }

    /// `questionColumn`: the runs of non-question pack pages, each folded unless opened.
    private func foldedRuns() -> [FoldRun] {
        guard questionsOnly else { return [] }
        return Self.runs(sections: sections, packMap: packMap, expanded: expandedRuns)
    }

    /// The runs of pages the page map says aren't questions (pages outside the map always show),
    /// keyed by their first page, labelled by their first few documents (`runLabel`).
    nonisolated static func runs(sections: [Entity], packMap: [String: PackPage], expanded: Set<String>) -> [FoldRun] {
        var out: [FoldRun] = []
        var run: [Entity] = []
        func flush() {
            guard let first = run.first else { return }
            let docs = run.compactMap { packMap[$0.id] }.map { $0.doc.isEmpty ? ($0.chapter.isEmpty ? "Cover" : $0.chapter) : $0.doc }
            var seen: [String] = []
            for d in docs where !seen.contains(d) { seen.append(d) }
            let label = seen.count > 3 ? "\(seen.prefix(3).joined(separator: ", ")) and \(seen.count - 3) more" : seen.joined(separator: ", ")
            out.append(FoldRun(key: first.id, ids: run.map(\.id), label: label, open: expanded.contains(first.id)))
            run = []
        }
        for s in sections {
            if let p = packMap[s.id], !p.isQuestion { run.append(s) } else { flush() }
        }
        flush()
        return out
    }

    private func placeRunBars(_ runs: [FoldRun], at tops: [String: CGFloat]) {
        let keys = Set(runs.map(\.key))
        for (k, b) in runBars where !keys.contains(k) { b.removeFromSuperview(); runBars[k] = nil }
        for run in runs {
            let bar = runBars[run.key] ?? {
                var c = UIButton.Configuration.gray()
                c.cornerStyle = .large
                c.imagePadding = 10
                let b = UIButton(configuration: c)
                b.accessibilityIdentifier = "run:\(run.key)"
                b.addAction(UIAction { [weak self] _ in self?.toggleRun(run.key) }, for: .primaryActionTriggered)
                column.addSubview(b)
                runBars[run.key] = b
                return b
            }()
            var c = bar.configuration
            let n = run.ids.count
            c?.title = run.open ? "Hide \(n) page\(n == 1 ? "" : "s") · \(run.label)" : "\(n) page\(n == 1 ? "" : "s") folded · \(run.label)"
            c?.image = UIImage(systemName: run.open ? "chevron.up" : "chevron.down")
            bar.configuration = c
            bar.frame = CGRect(x: 56, y: tops[run.key] ?? 0, width: SectionView.pageWidth - 112, height: Self.runBarHeight)
        }
    }

    private func toggleRun(_ key: String) {
        if expandedRuns.contains(key) { expandedRuns.remove(key) } else { expandedRuns.insert(key) }
        layoutColumn()
    }

    /// A place inside a folded run opens the run (a link, Contents, a citation).
    private func unfold(_ sectionId: String) {
        guard folded.contains(sectionId), let run = foldedRuns().first(where: { $0.ids.contains(sectionId) }) else { return }
        expandedRuns.insert(run.key)
        layoutColumn()
    }

    func setQuestionsOnly(_ on: Bool) {
        questionsOnly = on
        UserDefaults.standard.set(on, forKey: questionsKey)
        if on { loadPackMap() } else { expandedRuns = []; layoutColumn() }
        note(on ? "Questions only" : "All pages", seconds: 1.2)
    }

    /// Each PDF section's page in its document's page map (`packPages`).
    private func loadPackMap() {
        let docs = Set(sections.compactMap { $0.data["pdf"]?["documentId"]?.string })
        let sections = sections
        Task { [weak self] in
            var pages: [String: [PackPage]] = [:]
            for d in docs { pages[d] = await PDFStore.shared.contents(documentId: d)?.pack }
            var map: [String: PackPage] = [:]
            for s in sections {
                guard let d = s.data["pdf"]?["documentId"]?.string, let p = s.data["pdf"]?["page"]?.int, let list = pages[d] ?? nil, list.indices.contains(Int(p) - 1) else { continue }
                map[s.id] = list[Int(p) - 1]
            }
            guard let self else { return }
            self.packMap = map
            self.layoutColumn()
        }
    }

    // MARK: Material

    /// The current pack page's material (plan 7.2a): answers, slides, lessons and reading, or the
    /// questions that use this page.
    func showMaterial() {
        overlay.closeFans()
        guard presentedViewController == nil, let current, let doc = current.data["pdf"]?["documentId"]?.string else { return }
        // Pack answers are in it: the exam policy decides (plan 7.4).
        if refused(.packAnswer) { return }
        let sections = sections, db = context.database, notebookId = context.notebookId
        Task { [weak self] in
            let contents = await PDFStore.shared.contents(documentId: doc) ?? PDFContents()
            guard let self, self.presentedViewController == nil else { return }
            let sheet = MaterialSheet(notebookId: notebookId, current: current, sections: sections, pack: contents, database: db,
                                      jump: { [weak self] id in self?.jump(toSection: id) },
                                      openElsewhere: { nb, s in CitationViewer.openPage(nb, s) })
            self.presentSidePanel(sheet)
        }
    }

    // MARK: Paper

    /// The paper sheet (plan 7.11): this page or every page, and what new pages get.
    func showPaper() {
        overlay.closeFans()
        guard presentedViewController == nil, !context.readOnly, let current else { return }
        let slides = PaperSlides(sections, current: current), database = context.database
        // The slide sizes are shown with what's on the page, so with the last stroke too.
        if let id = slides?.shown.id { views[id]?.saveInk() }
        let sheet = PaperSheet(paper: PaperChoice(section: current.data), pageCount: sections.count, slides: slides, picture: {
            guard let shown = slides?.shown else { return SlidePicture() }
            return await SlidePicture.page(shown, database: database)
        }) { [weak self] paper, all, resize, asDefault, half in
            self?.dismiss(animated: true)
            self?.applyPaper(paper, all: all, resize: resize, asDefault: asDefault, half: half)
        }
        presentSidePanel(sheet)
    }

    /// `setPaper` in src/lib/store.ts: the pages on the paper (PDF pages keep their size) and, with
    /// `asDefault`, the notebook's paper for new pages. With `half`, slides go on the left half of their
    /// page, or across it, with what's written on them. One undo step.
    func applyPaper(_ paper: PaperChoice, all: Bool, resize: Bool, asDefault: Bool, half: Bool? = nil) {
        guard let current else { return }
        let targets = all ? sections : [current]
        let steps = half.map { half in
            targets.filter { SlideLayout.isSlide($0.data) && SlideLayout.onLeftHalf($0.data) != half }
                .map { SlideStep($0, half: half, paper: paper.apply(to: $0.data, resize: false)) }
        } ?? []
        let resizing = Set(steps.map(\.id))
        var rows = targets.filter { !resizing.contains($0.id) }.map { s in
            var row = s
            row.data = paper.apply(to: s.data, resize: resize && s.data["pdf"] == nil)
            return row
        }
        if asDefault, var nb = try? context.database.writer.read({ [id = context.notebookId] db in try Entity.filter(key: id).fetchOne(db) }) {
            nb.data["paper"] = paper.json
            rows.append(nb)
        }
        var e = event(type: "paper_change", sectionId: targets.count == 1 ? targets[0].id : nil)
        var said: [String: JSONValue] = ["template": .string(paper.template), "color": .string(paper.color), "weight": .string(paper.weight), "size": .string(paper.size),
                                         "pages": .int(Int64(targets.count)), "asDefault": .bool(asDefault)]
        if let half, !steps.isEmpty { said["slides"] = .int(Int64(steps.count)); said["half"] = .bool(half) }
        e.data = .object(said)
        try? context.database.log(e)
        if let half, !steps.isEmpty { return resizeSlides(steps, with: rows, half: half) }
        write(rows, undoName: "Paper")
        note(all ? "Paper changed on every page" : "Paper changed", seconds: 1.5)
    }

    // MARK: Slide size (PadData.SlideStep)

    /// Slides put at another size, with the pages and paper changed along with them: what takes it back, and
    /// once taken back, what does it again.
    private final class SlideChange {
        var steps: [SlideStep], others: [Entity]
        init(steps: [SlideStep], others: [Entity]) { (self.steps, self.others) = (steps, others) }
    }

    private static let slideUndo = "Slide size"

    private func resizeSlides(_ steps: [SlideStep], with others: [Entity], half: Bool) {
        // Steps from before would put ink back where its slide no longer is.
        view.window?.undoManager?.removeAllActions()
        let change = SlideChange(steps: steps, others: others)
        let slides = steps.count == 1 ? "Slide" : "\(steps.count) slides", placed = half ? "on the left half" : "at full width"
        if steps.count > 12 { note("Changing \(slides)…", seconds: 60) }
        run(change) { [weak self] missed in
            guard let self else { return }
            guard missed == 0 else { return self.note("\(missed) of \(slides) couldn’t be changed. Try again.", seconds: 4) }
            self.overlay.note.show("\(slides) \(placed)", seconds: 5) { [weak self] in
                guard let self else { return }
                // Written since: that's the undo manager's next step, not this.
                if let undo = self.view.window?.undoManager, undo.undoActionName == Self.slideUndo { return undo.undo() }
                self.view.window?.undoManager?.removeAllActions(withTarget: self)
                self.run(change)
            }
        }
    }

    /// Does a change, the pages on screen first and the rest one at a time, and leaves it holding the way back.
    private func run(_ change: SlideChange, done: @escaping (_ missed: Int) -> Void = { _ in }) {
        clearSelection()
        let before = sliding
        sliding = Task { [weak self] in
            await before?.value
            guard let self else { return }
            let ids = change.others.map(\.id)
            let were = (try? await context.database.writer.read { db in try Entity.filter(keys: ids).fetchAll(db) }) ?? []
            // Only what this changed goes back: a page moved in the notebook since stays there.
            let rows = change.others.compactMap { row in were.first { $0.id == row.id }.map { now in
                var now = now
                for key in ["template", "paperColor", "lineWeight", "minHeight", "paper"] { now.data[key] = row.data[key] }
                return now
            } }
            if (try? context.database.save(rows)) != nil { change.others = were }

            var back = resizeShown(change.steps)
            let shown = Set(back.map(\.id)), database = context.database
            for step in change.steps where !shown.contains(step.id) {
                // Off screen, so it isn't being written on; what's still on its canvas is saved first.
                if views[step.id]?.saveInk() == false { continue }
                unmount(step.id)
                staged[step.id]?.teardown()
                staged[step.id] = nil
                guard let did = try? await Task.detached(priority: .userInitiated, operation: { try step.apply(in: database) }).value else { continue }
                forget(did.section)
                back.append(did.back)
            }
            context.sync.requestEditSync(reason: "slides")
            mountVisible()
            let missed = change.steps.count - back.count
            change.steps = back
            done(missed)
        }
        view.window?.undoManager?.registerUndo(withTarget: self) { vc in MainActor.assumeIsolated { vc.run(change) } }
        view.window?.undoManager?.setActionName(Self.slideUndo)
    }

    /// The page's height is worked out again when it's next on screen.
    private func forget(_ section: Entity) {
        if let i = sections.firstIndex(where: { $0.id == section.id }) { sections[i] = section }
        heights[section.id] = nil
        measured.remove(section.id)
        context.writingHeights[section.id] = nil
    }

    /// The pages on screen change at once, under a picture of themselves until they're drawn again.
    private func resizeShown(_ steps: [SlideStep]) -> [SlideStep] {
        let shown = steps.filter { views[$0.id]?.isOnScreen == true && views[$0.id]?.saveInk() == true }
        guard !shown.isEmpty else { return [] }
        let cover = view.window == nil ? nil : scrollView.snapshotView(afterScreenUpdates: false)
        if let cover {
            cover.frame = scrollView.frame
            view.insertSubview(cover, aboveSubview: scrollView)
        }
        var back: [SlideStep] = []
        for step in shown {
            // First, so nothing on the canvas is stored at the size that's going.
            unmount(step.id)
            guard let did = try? step.apply(in: context.database) else { continue }
            forget(did.section)
            back.append(did.back)
        }
        layoutColumn(holding: shown[0].id)
        mountAllInRange()
        guard let cover else { return back }
        Task { [weak self] in
            for _ in 0..<90 where shown.contains(where: { self?.views[$0.id]?.isSettled != true }) { try? await Task.sleep(for: .milliseconds(16)) }
            UIView.animate(withDuration: 0.25) { cover.alpha = 0 } completion: { _ in cover.removeFromSuperview() }
        }
        return back
    }

    // MARK: Page history

    /// The current page's history (FT-014): restore chosen items, with an undo step.
    func showPageHistory() {
        overlay.closeFans()
        guard presentedViewController == nil, let sectionId = current?.id else { return }
        let sheet = PageHistorySheet(
            notebookId: context.notebookId, sectionId: sectionId, database: context.database, opening: views[sectionId]?.opening,
            onRestore: { [weak self] versions in self?.restoreHistory(versions) ?? 0 },
            onDone: { [weak self] in self?.dismiss(animated: true) })
        presentSidePanel(sheet)
    }

    /// Writes the versions back (Store/History.swift) and registers undo on the window's undo manager.
    @discardableResult
    func restoreHistory(_ versions: [HistoryVersion]) -> Int {
        guard !context.readOnly, let (restored, before) = try? context.database.restore(versions) else { return 0 }
        context.sync.requestEditSync(reason: "restore")
        let ids = restored.map(\.id)
        let undoManager = view.window?.undoManager
        undoManager?.registerUndo(withTarget: self) { vc in
            MainActor.assumeIsolated {
                try? vc.context.database.unrestore(before: before, restoredIds: ids)
                vc.context.sync.requestEditSync(reason: "restore")
                vc.view.window?.undoManager?.registerUndo(withTarget: vc) { vc in MainActor.assumeIsolated { vc.restoreHistory(versions) } }
            }
        }
        undoManager?.setActionName("Restore")
        // Behind a closed line, it wouldn't be seen to come back.
        for parent in Set(restored.map(\.parentId)) { views.values.first { FoldRow.isOn(parent, section: $0.section.id) }?.open(row: parent) }
        return restored.count
    }

    /// Opens at a link's place: a section and an offset inside it (plan 5.3), now if it's here,
    /// else when it syncs (for a little while).
    func go(to target: RouteTarget) {
        if restored { rememberPlace() }
        pendingTarget = (target, .now)
        applyPendingTarget()
    }

    private func applyPendingTarget() {
        guard let (target, at) = pendingTarget else { return }
        unfold(target.sectionId)
        guard Date.now.timeIntervalSince(at) < 15 else { pendingTarget = nil; return }
        guard let i = sections.firstIndex(where: { $0.id == target.sectionId }), tops.indices.contains(i) else { return }
        pendingTarget = nil
        restored = true
        let gap = max(Self.gap, pageTopClearance / scrollView.zoomScale)
        let y = (tops[i] + CGFloat(target.offsetY) - (target.offsetY == 0 ? gap : 0)) * scrollView.zoomScale
        let bottom = max(0, scrollView.contentSize.height + scrollView.contentInset.bottom - scrollView.bounds.height)
        scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: min(max(-scrollView.contentInset.top, y), bottom)), animated: false)
        // A jump lands on a screen of new pages: all of them at once, not over several frames.
        mountAllInRange()
    }

    private func rememberPlace() {
        guard let here = currentSection() else { return }
        previousPlace = (here.id, here.offsetY, scrollView.contentOffset.x / scrollView.zoomScale, scrollView.zoomScale)
    }

    /// Keep a heading clear of the controls when jumping by page number.
    func jump(toSection id: String) {
        guard sections.contains(where: { $0.id == id }) else { return }
        rememberPlace()
        jump(toSection: id, offset: -max(Self.gap, pageTopClearance / scrollView.zoomScale))
        reportPosition()
    }

    func jump(toSection id: String, offset: CGFloat) {
        unfold(id)
        guard let i = sections.firstIndex(where: { $0.id == id }), tops.indices.contains(i) else { return }
        let y = (tops[i] + offset) * scrollView.zoomScale
        let bottom = max(0, scrollView.contentSize.height + scrollView.contentInset.bottom - scrollView.bounds.height)
        scrollView.setContentOffset(CGPoint(x: scrollView.contentOffset.x, y: min(max(-scrollView.contentInset.top, y), bottom)), animated: false)
        // A jump lands on a screen of new pages: all of them at once, not over several frames.
        mountAllInRange()
    }

    // MARK: The dial's Page ring

    private var pageStatus: PageStatus {
        let (i, count) = position
        return PageStatus(title: count > 0 ? "Page \(i + 1) of \(count)" : "Page", canMoveUp: i > 0, canMoveDown: i < count - 1,
                          canDelete: Sections.canDelete(count: count), hasPDF: current?.data["pdf"]?["documentId"]?.string != nil,
                          canPaste: Self.clipboard != nil || UIPasteboard.general.hasImages)
    }

    private func doPage(_ action: PageAction) {
        switch action {
        case .paper: showPaper()
        case .history: showPageHistory()
        case .material: showMaterial()
        case .paste: paste()
        case .moveUp: moveCurrentSection(by: -1)
        case .moveDown: moveCurrentSection(by: 1)
        case .delete:
            // No question first: its ink is kept, and the note's Undo brings the page back.
            guard let id = deleteCurrentSection() else { return }
            overlay.note.show("Page deleted", seconds: 5) { [weak self] in self?.restoreSection(id: id) }
        case .layers: break // its own menu
        }
    }
}

/// The lasso tool's Pencil: draws the loop instead of ink. A press on the selection box is the
/// box's (a drag), not a new loop.
@MainActor
final class PencilLassoRecognizer: UIGestureRecognizer {
    var onBegin: (CGPoint) -> Void = { _ in }
    var onMove: ([CGPoint]) -> Void = { _ in }
    var onEnd: (Bool) -> Void = { _ in }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard state == .possible, let t = touches.first, !PracticeContainer.owns(t.view),
              !(t.view is SelectionBoxView || t.view is HandleView || t.view is CropView) else {
            if state == .possible { state = .failed }
            return
        }
        onBegin(t.location(in: view))
        state = .began
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let t = touches.first, state == .began || state == .changed else { return }
        onMove((event.coalescedTouches(for: t) ?? [t]).map { $0.location(in: view) })
        state = .changed
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        guard state == .began || state == .changed else { return }
        onEnd(false)
        state = .ended
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        guard state == .began || state == .changed else { return }
        onEnd(true)
        state = .cancelled
    }
}

// MARK: Dialogue mode (src/lib/dialogue.ts)

extension NotebookViewController {
    /// Follows this notebook's dialogue rows: the on/off switch and each device's status.
    fileprivate func observeDialogue() {
        let id = context.notebookId, writer = context.database.writer
        let socket = context.sync.socket
        subtitles.clock = { socket?.serverNow().map(Double.init) ?? Date.now.timeIntervalSince1970 * 1000 }
        socket?.onDialogue = { [weak self] msg in self?.applyDialogueFrame(msg) }
        socket?.onCallout = { [weak self] msg in self?.showPageCallout(msg) }
        dialogueObservation = Task { [weak self] in
            let values = ValueObservation.trackingConstantRegion { db in
                // The Mac's chat focus too: its dialogue runs in that chat.
                try Entity.filter(sql: "notebookId = ? AND kind = 'presence' AND deleted = 0 AND (id LIKE 'dialogue-%' OR id LIKE 'chatfocus-%')", arguments: [id]).fetchAll(db)
            }.removeDuplicates().values(in: writer)
            do {
                for try await rows in values { self?.applyDialogue(rows) }
            } catch {}
        }
    }

    private func applyDialogue(_ rows: [Entity]) {
        dialogueRows = rows
        renderDialogue()
    }

    /// A status the device running the dialogue sent as a room frame: here a sync before its row.
    private func applyDialogueFrame(_ msg: [String: Any]) {
        guard msg["notebookId"] as? String == context.notebookId else { return }
        dialogueFrame = JSONValue(any: msg)
        renderDialogue()
    }

    private func renderDialogue() {
        let rows = dialogueRows
        let on = rows.first { $0.id == "dialogue-on-\(context.notebookId)" }?.data["on"]?.bool == true
        let now = Date.now.timeIntervalSince1970 * 1000
        // The freshest status from a device in the dialogue (latestDialogueStatus).
        var status = rows
            .filter { $0.id.hasPrefix("dialogue-status-") && $0.data["phase"]?.string != "off" && now - ($0.data["at"]?.double ?? 0) < 120_000 }
            .max { ($0.data["at"]?.double ?? 0) < ($1.data["at"]?.double ?? 0) }?.data
        // Or the frame, when it is newer (freshestDialogueStatus).
        if let frame = dialogueFrame, let at = frame["at"]?.double, now - at < 120_000, at > status?["at"]?.double ?? 0 {
            status = frame["phase"]?.string == "off" ? (status?["device"]?.string != frame["device"]?.string ? status : nil) : frame
        }
        let phase = status?["phase"]?.string ?? (on ? "listening" : "off")
        dialogue = (on, phase)
        overlay.setDialogue(on: on, phase: phase)
        let mac = MacChat.openFocus(rows, notebookId: context.notebookId, device: context.database.device)
        let isMac = mac != nil && status?["device"]?.string == mac?.device
        subtitles.show(on: on, macOpen: mac != nil, status: status.map { s in
            let voice = s["voice"].flatMap { v in v["startAt"]?.double.flatMap { start in v["durationMs"]?.double.map { (startAt: start, durationMs: $0) } } }
            return DialogueSubtitleView.Status(phase: phase, caption: s["caption"]?.string ?? "", isMac: isMac, voice: voice, pending: s["pending"]?.bool == true)
        })
    }

    /// Whether a computer has this notebook's chat open now (MacChat).
    func macChatOpen() -> Bool {
        let id = context.notebookId
        let rows = (try? context.database.writer.read { db in
            try Entity.filter(sql: "notebookId = ? AND kind = 'presence' AND deleted = 0 AND id LIKE 'chatfocus-%'", arguments: [id]).fetchAll(db)
        }) ?? []
        return MacChat.openFocus(rows, notebookId: id, device: context.database.device) != nil
    }

    /// The circle: turn dialogue on, cut the AI off while it speaks, or turn it off (pressDialogue).
    fileprivate func pressDialogue() {
        if !dialogue.on, refused(.dialogue) { return }
        let db = context.database
        let on = !dialogue.on || dialogue.phase == "speaking"
        var data: [String: JSONValue] = ["deviceKind": .string("dialogue"), "on": .bool(on), "by": .string(db.device),
                                         "at": .int(Int64(Date.now.timeIntervalSince1970 * 1000))]
        if dialogue.on && dialogue.phase == "speaking" { data["interrupt"] = .int(Int64(Date.now.timeIntervalSince1970 * 1000)) }
        let row = Entity(id: "dialogue-on-\(context.notebookId)", kind: .presence, notebookId: context.notebookId, parentId: "",
                         data: .object(data), hlc: "", deleted: false, dirty: true)
        _ = try? db.save([row])
        context.sync.requestSync(reason: "dialogue")
        let macOpen = macChatOpen()
        overlay.note.show(on ? (dialogue.on ? "Interrupted" : MacChat.dialogueOn(macOpen: macOpen)) : "Dialogue off",
                          seconds: on && !dialogue.on && !macOpen ? 3 : 1.5)
    }
}

/// Dialogue mode's subtitles (DialogueSubtitles.tsx): what the AI is saying, in a translucent pill
/// at the bottom that lets every touch through. A sentence shows whole as soon as it is known, unlit,
/// and each word lights up as the Mac's voice says it (karaoke).
final class DialogueSubtitleView: UIView {
    /// A listening device's status: its caption and, for karaoke, when the caption's voice plays.
    struct Status {
        var phase: String
        var caption: String
        var isMac: Bool
        /// When the voice starts (the sync room's clock, ms) and how long it lasts.
        var voice: (startAt: Double, durationMs: Double)?
        /// The voice is on its way: the words wait unlit.
        var pending: Bool
    }

    /// Now on the sync room's clock (ms), which the caption's `startAt` is on.
    var clock: () -> Double = { Date.now.timeIntervalSince1970 * 1000 }

    private let pill = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterialDark))
    private let label = UILabel()
    private var nobody: Timer?
    private var text = ""
    private var words: [(range: NSRange, at: Double)] = []
    private var voice: (startAt: Double, durationMs: Double)?
    /// Words lit now; nil shows them all lit (a caption without a voice to follow).
    private var lit: Int?
    private var ticker: CADisplayLink?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        pill.layer.cornerRadius = 18
        pill.clipsToBounds = true
        pill.isHidden = true
        // Every line of it: a long sentence or question was cut off at three.
        label.numberOfLines = 0
        label.lineBreakMode = .byWordWrapping
        label.textAlignment = .center
        label.textColor = .white
        label.font = .preferredFont(forTextStyle: .title3)
        pill.contentView.addSubview(label)
        addSubview(pill)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// `macOpen`: a computer has this notebook's chat open, where its dialogue mic runs. Without
    /// one, nothing can listen, so that shows at once rather than after waiting for a status.
    func show(on: Bool, macOpen: Bool, status: Status?) {
        nobody?.invalidate()
        guard on else { stopTicking(); pill.isHidden = true; return }
        if let status, !status.caption.isEmpty {
            set(status.caption, dim: false, voice: status.voice, pending: status.pending)
        } else if let status {
            set(MacChat.phaseLabel(status.phase, isMac: status.isMac), dim: true)
        } else if !macOpen {
            set(MacChat.dialogueWaiting(macOpen: false), dim: true)
        } else {
            set(MacChat.dialogueWaiting(macOpen: true), dim: true)
            nobody = Timer.scheduledTimer(withTimeInterval: 6, repeats: false) { [weak self] _ in
                MainActor.assumeIsolated { self?.set("The Mac isn’t listening. Check its dialogue mic is on for this notebook.", dim: true) }
            }
        }
    }

    private func set(_ text: String, dim: Bool, voice: (startAt: Double, durationMs: Double)? = nil, pending: Bool = false) {
        let changed = text != self.text
        self.text = text
        if changed { words = Self.wordStarts(text) }
        self.voice = voice
        label.alpha = dim ? 0.8 : 1
        pill.isHidden = false
        lit = voice != nil || pending ? 0 : nil
        render(force: true)
        if voice != nil, ticker == nil {
            let link = CADisplayLink(target: self, selector: #selector(tick))
            link.preferredFrameRateRange = CAFrameRateRange(minimum: 15, maximum: 30)
            link.add(to: .main, forMode: .common)
            ticker = link
        } else if voice == nil {
            stopTicking()
        }
        if changed { setNeedsLayout() }
    }

    @objc private func tick() { render(force: false) }

    /// Lights the words the voice has said by now; stops once it has said them all.
    private func render(force: Bool) {
        var count = lit
        if let voice {
            let progress = min(1, max(0, (clock() - voice.startAt) / max(1, voice.durationMs)))
            count = words.filter { $0.at < progress }.count
            if progress >= 1 { stopTicking() }
        }
        if !force, count == lit, label.attributedText?.string == text { return }
        lit = count
        let shown = NSMutableAttributedString(string: text, attributes: [.foregroundColor: UIColor.white, .font: label.font!])
        if let count {
            for (i, w) in words.enumerated() where i >= count {
                shown.addAttribute(.foregroundColor, value: UIColor.white.withAlphaComponent(0.4), range: w.range)
            }
        }
        label.attributedText = shown
    }

    private func stopTicking() {
        ticker?.invalidate()
        ticker = nil
    }

    /// When each word is said, as a fraction of the voice: by length, with the pauses a comma or a
    /// full stop makes (wordStarts in src/lib/dialogue.ts; the two must agree).
    static func wordStarts(_ text: String) -> [(range: NSRange, at: Double)] {
        let ns = text as NSString
        let found = (try? NSRegularExpression(pattern: "\\S+"))?.matches(in: text, range: NSRange(location: 0, length: ns.length)) ?? []
        let closers = CharacterSet(charactersIn: "\"')]")
        func weight(_ word: String) -> Double {
            let letters = word.unicodeScalars.filter { CharacterSet.letters.contains($0) || CharacterSet.decimalDigits.contains($0) }.count
            let bare = word.trimmingCharacters(in: closers)
            let pause: Double = bare.last.map { ".!?".contains($0) ? 7 : ",;:\u{2014}\u{2013}".contains($0) ? 4 : 0 } ?? 0
            return Double(letters) + 2 + pause
        }
        let weights = found.map { weight(ns.substring(with: $0.range)) }
        let total = max(1, weights.reduce(0, +))
        var sum = 0.0
        return zip(found, weights).map { m, w in
            defer { sum += w }
            return (m.range, sum / total)
        }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let maxW = min(720, bounds.width - 48)
        let maxH = max(80, bounds.height * 0.4)
        // A very long caption (what you said, at length) steps down a size rather than being cut.
        for style in [UIFont.TextStyle.title3, .body, .footnote] {
            label.font = .preferredFont(forTextStyle: style)
            if label.sizeThatFits(CGSize(width: maxW - 40, height: .greatestFiniteMagnitude)).height + 20 <= maxH { break }
        }
        render(force: true)
        let s = label.sizeThatFits(CGSize(width: maxW - 40, height: .greatestFiniteMagnitude))
        let w = min(maxW, s.width + 40), h = min(maxH, s.height + 20)
        pill.frame = CGRect(x: (bounds.width - w) / 2, y: bounds.height - safeAreaInsets.bottom - 24 - h, width: w, height: h)
        label.frame = pill.bounds.insetBy(dx: 20, dy: 10)
    }
}

// MARK: Handwriting layers (src/lib/layers.ts, FT-037)

extension NotebookViewController {
    /// Follows the notebook row's layers; with this iPad's view, they decide what each canvas holds.
    fileprivate func observeLayers() {
        let id = context.notebookId, writer = context.database.writer
        layerObservation = Task { [weak self] in
            let values = ValueObservation.trackingConstantRegion { db in
                try Entity.fetchOne(db, key: id)?.data["layers"]
            }.removeDuplicates().values(in: writer)
            do {
                for try await raw in values {
                    guard let self else { return }
                    let layers = InkLayers.layers(notebook: raw.map { .object(["layers": $0]) })
                    self.inkLayers = layers
                    let view = (try? self.context.database.layerView(notebookId: id, layers: layers)) ?? InkLayers.View()
                    self.setLayerView(view, persist: false)
                }
            } catch {}
        }
    }

    /// Shows the notebook's ink by `view`: each page's canvas holds the active layer's.
    func setLayerView(_ view: InkLayers.View, persist: Bool = true) {
        let layered = inkLayers.count > 1
        let normalized = InkLayers.normalize(view.json, layers: inkLayers)
        if normalized.activeLayerId != context.layers.activeLayerId || layered != context.layered {
            views.values.forEach { $0.finishWriting() }
        }
        if persist { try? context.database.setLayerView(normalized, notebookId: context.notebookId) }
        guard normalized != context.layers || layered != context.layered else { return }
        // A selection on the old layer is let go.
        if normalized.activeLayerId != context.layers.activeLayerId { clearSelection() }
        context.layers = normalized
        context.layered = layered
        views.values.forEach { $0.layersChanged() }
    }

    fileprivate func layersMenu() -> UIMenu {
        let v = context.layers
        let rows: [UIMenuElement] = inkLayers.map { layer in
            let role = InkLayers.role(layer.id, in: v)
            var children: [UIMenuElement] = [
                UIAction(title: "Write on this", image: UIImage(systemName: "pencil"), state: role == .active ? .on : .off) { [weak self] _ in
                    var next = v
                    next.activeLayerId = layer.id
                    next.hiddenLayerIds.removeAll { $0 == layer.id }
                    next.overlayLayerIds.removeAll { $0 == layer.id }
                    self?.setLayerView(next)
                },
            ]
            if role != .active {
                children.append(UIAction(title: role == .hidden ? "Show" : "Hide", image: UIImage(systemName: role == .hidden ? "eye" : "eye.slash")) { [weak self] _ in
                    var next = v
                    next.overlayLayerIds.removeAll { $0 == layer.id }
                    if role == .hidden { next.hiddenLayerIds.removeAll { $0 == layer.id } } else { next.hiddenLayerIds.append(layer.id) }
                    self?.setLayerView(next)
                })
                children.append(UIAction(title: "Faint, to compare", image: UIImage(systemName: "circle.lefthalf.filled"), state: role == .overlay ? .on : .off) { [weak self] _ in
                    var next = v
                    next.hiddenLayerIds.removeAll { $0 == layer.id }
                    if role == .overlay { next.overlayLayerIds.removeAll { $0 == layer.id } } else { next.overlayLayerIds.append(layer.id) }
                    self?.setLayerView(next)
                })
            }
            if layer.id != InkLayers.defaultLayer {
                children.append(UIAction(title: "Delete layer", image: UIImage(systemName: "trash"), attributes: .destructive) { [weak self] _ in
                    guard let self else { return }
                    _ = try? self.context.database.deleteLayer(notebookId: self.context.notebookId, layerId: layer.id)
                    self.context.sync.requestEditSync(reason: "layer")
                })
            }
            return UIMenu(title: layer.name + (role == .active ? " ✎" : role == .hidden ? " (hidden)" : role == .overlay ? " (faint)" : ""), children: children)
        }
        let add: [UIMenuElement] = [
            UIAction(title: "New attempt", image: UIImage(systemName: "plus")) { [weak self] _ in self?.addLayer(kind: "attempt") },
            UIAction(title: "Corrections", image: UIImage(systemName: "checkmark.circle")) { [weak self] _ in self?.addLayer(kind: "correction") },
        ]
        return UIMenu(title: "Handwriting layers", image: UIImage(systemName: "square.3.layers.3d"), children: rows + [UIMenu(options: .displayInline, children: add)])
    }

    /// A new attempt starts fresh (the others hidden); corrections go over what's there.
    func addLayer(kind: String) {
        guard !context.readOnly, let made = try? context.database.addLayer(notebookId: context.notebookId, kind: kind) else { return }
        context.sync.requestEditSync(reason: "layer")
        inkLayers.append(made)
        var next = context.layers
        next.activeLayerId = made.id
        if kind == "attempt" { next.hiddenLayerIds = inkLayers.map(\.id).filter { $0 != made.id }; next.overlayLayerIds = [] }
        setLayerView(next)
    }
}

/// CADisplayLink's target for the mount queue; weak, so the link never keeps the editor alive.
@MainActor
private final class MountTick: NSObject {
    weak var owner: NotebookViewController?
    init(_ owner: NotebookViewController) { self.owner = owner }
    @objc func tick() { owner?.mountTick() }
}
