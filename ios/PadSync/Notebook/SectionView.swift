import SwiftUI
import GRDB
import PencilKit
import UIKit

/// What every section of an open notebook shares.
@MainActor
final class EditorContext {
    let notebookId: String
    let database: AppDatabase
    let sync: SyncEngine
    // A job may finish after its section has scrolled out of the view pool.
    var practiceSets: [String: QuestionPractice] = [:]
    /// Canvases with the Pencil down; sync holds off while any is.
    var inking = Set<ObjectIdentifier>()
    /// Extra paper survives scrolling a section off screen, and goes away on reopening the notebook.
    /// Heights are in closed-page coordinates so opening a hint doesn't leave a gap when it closes.
    var writingHeights: [String: CGFloat] = [:]
    /// When the Pencil last came up from a canvas.
    var liftedAt = Date.distantPast
    /// A word to the person from a page (NotebookViewController.note).
    var onNote: (String) -> Void = { _ in }
    /// A photo (true) or voice note (false) from the iPhone landed on this section (P-46, H-024).
    var onCaptureLanded: ((_ sectionId: String, _ photo: Bool) -> Void)?
    /// The current tool, colours and sizes (the web's `padsync.tool`).
    var tool: ToolState
    /// The text tool: taps add and edit text boxes instead of the canvas taking input.
    var textMode: Bool { !readOnly && tool.kind == .text }
    /// The iPhone's reader: the notebook as it is, nothing on it takes input.
    let readOnly: Bool
    /// Why an answer surface is refused now (the exam policy, plan 3.12), or nil.
    var refusal: (Exam.Action) -> String? = { _ in nil }
    /// The selection a section shows (its dashed box), and how it reports a drag of it.
    var selection: InkSelection?
    /// Waiting for a tap to paste copied ink: the Pencil doesn't draw meanwhile.
    var pasting = false
    var onSelectionDrag: (SectionView, CGPoint, UIGestureRecognizer.State) -> Void = { _, _, _ in }
    /// A handle on the selection box dragged by (section units) so far.
    var onSelectionResize: (SectionView, BoxHandle, CGPoint, UIGestureRecognizer.State) -> Void = { _, _, _, _ in }
    /// The picture whose crop frame is open: its frame stands in for the selection box.
    var cropping: String?
    /// Handwriting layers (FT-037): which one the canvas writes on, which are hidden or faint.
    /// Sections put only the active layer's ink on their canvas, so PencilKit's eraser and lasso
    /// reach nothing else; the notebook sets it (NotebookViewController.setLayerView).
    var layers = InkLayers.View()
    /// Whether the notebook has more than one layer (with one, nothing is filtered).
    var layered = false

    /// Every write the editor makes (ink, text boxes) goes through here; tests make it fail.
    var save: @Sendable ([Entity]) throws -> [Entity]

    init(notebookId: String, database: AppDatabase, sync: SyncEngine, tool: ToolState = ToolState(), readOnly: Bool = false) {
        self.notebookId = notebookId
        self.save = { try database.save($0) }
        self.database = database
        self.sync = sync
        self.tool = tool
        self.readOnly = readOnly
    }
}

/// A canvas without PencilKit's own edit menu ("Select All | Insert Space"), which pops up on a
/// tap or hold; the notebook has its own lasso and page menu. Undo and redo still go through.
final class QuietCanvasView: PKCanvasView {
    override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
        let name = NSStringFromSelector(action)
        return name == "undo:" || name == "redo:" ? super.canPerformAction(action, withSender: sender) : false
    }

    override func addInteraction(_ interaction: UIInteraction) {
        guard !(interaction is UIEditMenuInteraction) else { return }
        super.addInteraction(interaction)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window != nil { suppressEditMenu(in: self) }
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard let hit = super.hitTest(point, with: event) else { return nil }
        // Catch interactions PencilKit installs after mounting, before the touch reaches them.
        if event == nil || event?.type == .touches { suppressEditMenu(in: self) }
        return hit
    }

    /// PencilKit puts the menu and its selection gestures on separate inner views, neither
    /// necessarily the one hit. Page controls and the notebook's lasso live outside the canvas.
    private func suppressEditMenu(in view: UIView) {
        for case let menu as UIEditMenuInteraction in view.interactions { view.removeInteraction(menu) }
        for child in view.subviews {
            for gesture in child.gestureRecognizers ?? [] where gesture.isEnabled {
                if gesture is UITapGestureRecognizer || gesture is UILongPressGestureRecognizer {
                    gesture.isEnabled = false
                }
            }
            suppressEditMenu(in: child)
        }
    }
}

/// Fresh canvases made ahead, one at a time in frames with time to spare, so mounting a page
/// doesn't pay for one in the frame it appears (plan 13.2: about 2 ms of a 10 ms mount on an iPhone
/// 16 Pro). Never reused: a canvas that has shown a page keeps PencilKit state (undo, its drawing)
/// that must not reach another page, so an unmounted page's canvas goes with it.
@MainActor
enum CanvasPool {
    private static var spare: [QuietCanvasView] = []
    static let size = 2
    static var wantsMore: Bool { spare.count < size }
    static func take() -> QuietCanvasView { spare.popLast() ?? QuietCanvasView() }
    static func makeOne() { spare.append(QuietCanvasView()) }
    static func drain() { spare.removeAll() }
}

/// One section of the notebook in section coordinates (1376 wide, like the web's PAGE_WIDTH):
/// paper, PDF page, title, text boxes and a PencilKit canvas. Drawing changes become entity
/// writes; rows that arrive from sync redraw the canvas.
@MainActor
final class SectionView: UIView, PKCanvasViewDelegate, UIGestureRecognizerDelegate {
    nonisolated static let pageWidth: CGFloat = 1376

    private(set) var section: Entity
    let context: EditorContext
    /// Asks the notebook to lay out again after the section's height changed.
    var onHeightChange: () -> Void = {}

    private let paper = PaperView()
    private let pdfView = UIImageView()
    private let pdfStatus = UILabel()
    private let titleLabel = UILabel()
    /// The header and blocks, rendered by the web's components (BlockRenderer), until the page
    /// has its canonical artifact (plan 4.3), which `artifactView` draws instead.
    private let blocksView = UIImageView()
    private var blocksTask: Task<Void, Never>?
    private var contentHeight: CGFloat = 0
    /// The page's layout as drawn: `page`, with its open lines opened (`opening`).
    private var artifactView: ArtifactView?
    private(set) var artifact: LayoutArtifact?
    /// The layout revision's own artifact, its drop-downs closed.
    private(set) var page: LayoutArtifact?
    /// Stands in for a page of HTML until its layout is fetched or made (`showSkeleton`).
    private var skeleton: PageSkeleton?
    private var wordsTask: Task<Void, Never>?
    /// How long before a page still waiting shows its bare words instead.
    private static let wordsAfter: Duration = .seconds(8)
    private var adoptTask: Task<Void, Never>?
    /// The revision this device's layout was offered for (once per revision).
    private var adoptedRevision: String?
    /// Position in the notebook, for the "Section N" fallback title.
    let index: Int
    private var textViews: [TextBoxView] = []
    private var editor: TextBoxEditor?
    private let textTap = UITapGestureRecognizer()
    private let actionTap = UITapGestureRecognizer()
    private let spacingPan = UIPanGestureRecognizer(), spacingFit = UITapGestureRecognizer()
    private let spacingGuide = UIView()
    private var draggingSpace: PageOpening.Divider?
    private var pendingSpace: (PageOpening.Divider, Double)?
    let canvas: QuietCanvasView
    /// Other handwriting layers shown under the canvas (FT-037): as written, and faint for comparison.
    /// Drawn, never edited: they aren't on the canvas, so PencilKit can't erase or lasso them.
    let visibleInk = UIImageView(), faintInk = UIImageView()
    private var underStrokes: [Entity] = []
    /// Every live stroke's clock on this page, all layers (the canvas holds only the active one's).
    private var seenStrokes: [String: String] = [:]
    private lazy var inkWrites = InkWrites()
    private var writingKeys = Set<StrokeCodec.Key>()
    private var penGesture = false
    private var layoutAfterLift = false
    /// Last drawing accounted for, including inserts still on the writer.
    private var trackedStrokes: [PKStroke] = []
    /// The stroke being drawn, sent live to other devices (LiveInk).
    private let liveWatcher = LiveInkWatcher(target: nil, action: nil)
    let selectionView = SelectionBoxView()
    /// Whether the ink, blocks and PDF page have loaded, for drawing the section off screen.
    private(set) var strokesLoaded = false
    private var blocksSettled = false
    private var pdfSettled = false

    /// Live strokes as last written or read: id → hlc. Matching the store means nothing to redraw.
    private var known: [String: String] = [:]
    /// Strokes on the canvas by key, so a drawing change can be told apart from the last one.
    private var idsByKey: [StrokeCodec.Key: [String]] = [:]
    /// Each stroke's transform and colour as built, to spot a lasso move without comparing to
    /// stored strings (a web colour written another way must not count as a change).
    private var transforms: [String: CGAffineTransform] = [:]
    private var colors: [String: String] = [:]
    /// Erased this session, so an undo brings the same entity back instead of a copy.
    private var erased: [StrokeCodec.Key: Entity] = [:]
    /// Strokes saved as erased while the eraser passed (eraserMoved), until PencilKit's own change
    /// at the lift confirms it. A gesture that ends with no change (a near miss, a cancelled touch)
    /// leaves them on the canvas: reconcileProvisionalErases brings them back in the store.
    private var provisionalErased: [StrokeCodec.Key: Entity] = [:]
    private var reconcileTask: Task<Void, Never>?
    /// Ids given to new strokes whose save failed: the retry writes them under the same ids.
    private var pendingIds: [StrokeCodec.Key: [String]] = [:]
    /// The canvas holds ink the store doesn't (a save failed); a retry is scheduled and shown.
    private(set) var unsavedInk = false
    private var inkRetry: Task<Void, Never>?
    private var inkRetryDelay: TimeInterval = 1
    /// "Not saved · Retry", while ink or a text box couldn't be written.
    private lazy var saveWarning: UIButton = {
        var config = UIButton.Configuration.filled()
        config.baseBackgroundColor = .systemRed
        config.cornerStyle = .capsule
        config.image = UIImage(systemName: "exclamationmark.triangle.fill")
        config.imagePadding = 6
        config.title = "Not saved · Retry"
        let b = UIButton(configuration: config, primaryAction: UIAction { [weak self] _ in self?.retryUnsaved() })
        b.isHidden = true
        b.accessibilityIdentifier = "section-save-warning"
        addSubview(b)
        return b
    }()
    /// A problem page's controls (FT-035, FT-027): Reveal solution, Compare with an earlier
    /// correction and a delayed check's record, floating over the page's top right above the
    /// canvas (SolutionOverlay). Nothing there moves the page or its ink; revealing is never saved.
    private var solutionHost: UIHostingController<SolutionOverlay>?
    private var practiceControls: [PracticeControls] = []
    private(set) var practiceView: PracticeContainer?
    private var practiceKey: String?

    /// The text box draft whose save failed: kept in its editor until a retry or discard.
    private var failedDraft: UIView?
    /// The eraser's last point while the Pencil is down (eraserMoved).
    private var eraserAt: CGPoint?
    private var entities: [String: Entity] = [:]
    private var textboxes: [Entity] = []
    /// Pictures on the page (kind "image", src/lib/page-images.ts), under the ink.
    private(set) var images: [Entity] = []
    /// Both as they're kept, those on closed drop-downs too: `textboxes` and `images`, like the ink on the
    /// canvas, are where they show with the page's lines open as they are (`shown`).
    private var keptBoxes: [Entity] = [], keptImages: [Entity] = []
    private let imageLayer = UIView()
    private var imageViews: [String: UIImageView] = [:]
    /// The src each view shows, by its hash, so a move doesn't decode again.
    private var shownSrc: [String: Int] = [:]
    private var imagesLoaded = false
    /// Pictures being dragged: drawn in the floating copy instead.
    var hiddenImages: Set<String> = [] { didSet { imageViews.forEach { $0.value.isHidden = hiddenImages.contains($0.key) } } }
    private var applying = false
    private var pendingRemote = false
    private var observation: Task<Void, Never>?
    private var pdfTask: Task<Void, Never>?
    /// The page the PDF view shows, and the one being rendered: a render is skipped only for the
    /// very page, size and scale already shown or under way.
    struct PDFRenderKey: Equatable {
        let documentId: String
        let page: Int
        let width: CGFloat
        let height: CGFloat
        let scale: CGFloat
        func samePage(as other: PDFRenderKey?) -> Bool {
            other.map { $0.documentId == documentId && $0.page == page && $0.width == width && $0.height == height } ?? false
        }
    }
    private(set) var displayedPDF: PDFRenderKey?
    private var requestedPDF: PDFRenderKey?
    /// The PDF view's image and the status line (tests).
    var pdfImage: UIImage? { pdfView.image }
    var pdfStatusText: String? { pdfStatus.text }

    private(set) var height: CGFloat

    init(section: Entity, index: Int, context: EditorContext) {
        self.section = section
        self.index = index
        self.context = context
        canvas = CanvasPool.take()
        self.height = Self.baseHeight(section, index: index)
        super.init(frame: CGRect(x: 0, y: 0, width: Self.pageWidth, height: height))
        backgroundColor = .white
        clipsToBounds = true
        // Paper is always light (`.paper { color-scheme: light }`); in dark mode PencilKit would
        // otherwise invert the ink to near-white.
        overrideUserInterfaceStyle = .light

        addSubview(paper)
        pdfView.contentMode = .scaleToFill
        addSubview(pdfView)
        pdfStatus.font = .preferredFont(forTextStyle: .footnote)
        pdfStatus.textColor = .secondaryLabel
        addSubview(pdfStatus)
        titleLabel.font = .systemFont(ofSize: 26, weight: .semibold)
        titleLabel.textColor = UIColor(hex: "#0f172a")
        titleLabel.numberOfLines = 0
        addSubview(titleLabel)
        addSubview(blocksView)
        imageLayer.isUserInteractionEnabled = false
        NotificationCenter.default.addObserver(forName: PrintedContent.replaced_, object: nil, queue: .main) { [weak self] note in
            let revs = note.userInfo?["revisions"] as? [String] ?? []
            MainActor.assumeIsolated {
                guard let self, let rev = self.page?.revision else { return }
                if revs.contains(rev) {
                    self.dropArtifact()
                    self.renderBlocks()
                } else if revs.contains(FoldSheet.revision(of: rev)) {
                    self.takeSheet()
                    self.turn(now: false)
                }
            }
        }
        marksView.isUserInteractionEnabled = false
        marksView.layer.addSublayer(marks)
        addSubview(marksView)
        addSubview(imageLayer)

        canvas.backgroundColor = .clear
        canvas.isOpaque = false
        canvas.isScrollEnabled = false
        canvas.contentInsetAdjustmentBehavior = .never
        canvas.drawingPolicy = Tools.drawingPolicy
        canvas.scrollsToTop = false
        canvas.delegate = self
        liveWatcher.ink = LiveInk(context: context, sectionId: section.id)
        liveWatcher.onPencil = { [weak self] points in self?.eraserMoved(points) }
        canvas.addGestureRecognizer(liveWatcher)
        for v in [faintInk, visibleInk] {
            v.isUserInteractionEnabled = false
            v.contentMode = .topLeft
            v.isHidden = true
            addSubview(v)
        }
        // The canvas joins the page with its first ink (placeInk).
        selectionView.isHidden = true
        selectionView.onDrag = { [weak self] d, state in
            guard let self else { return }
            self.context.onSelectionDrag(self, d, state)
        }
        selectionView.onResize = { [weak self] h, d, state in
            guard let self else { return }
            self.context.onSelectionResize(self, h, d, state)
        }
        addSubview(selectionView)

        textTap.addTarget(self, action: #selector(addTextBox(_:)))
        textTap.delegate = self
        addGestureRecognizer(textTap)
        // A finger on a reveal, link or fold of the printed page (plan 7.1); the Pencil keeps writing.
        actionTap.addTarget(self, action: #selector(tapAction(_:)))
        actionTap.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
        actionTap.delegate = self
        addGestureRecognizer(actionTap)
        if !context.readOnly {
            spacingPan.maximumNumberOfTouches = 1
            spacingPan.addTarget(self, action: #selector(dragSpacing(_:)))
            spacingFit.numberOfTapsRequired = 2
            spacingFit.addTarget(self, action: #selector(fitSpacing(_:)))
            for g in [spacingPan, spacingFit] as [UIGestureRecognizer] {
                g.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
                g.delegate = self
                addGestureRecognizer(g)
            }
            spacingGuide.backgroundColor = .systemIndigo
            spacingGuide.isUserInteractionEnabled = false
        }
        applyTool()

        apply(section: section)
        observe()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    /// Stops observing; the notebook calls this before dropping an off-screen section.
    func teardown() {
        finishWriting()
        observation?.cancel()
        pdfTask?.cancel()
        blocksTask?.cancel()
        wordsTask?.cancel()
        sheetTask?.cancel()
        turnTask?.cancel()
        tileCheck?.cancel()
        TileTurns.leave(self)
        editor?.resignFirstResponder()
        context.inking.remove(ObjectIdentifier(canvas))
    }

    // MARK: Section data

    func apply(section: Entity) {
        self.section = section
        let data = section.data
        paper.template = data["template"]?.string ?? "plain"
        paper.color = data["paperColor"]?.string
        paper.weight = data["lineWeight"]?.string
        if let pdf = data["pdf"] {
            titleLabel.isHidden = true
            pdfView.isHidden = false
            let shows = PDFRenderKey(documentId: pdf["documentId"]?.string ?? "", page: Int(pdf["page"]?.int ?? 0),
                                     width: CGFloat(pdf["width"]?.double ?? Self.pageWidth), height: CGFloat(pdf["height"]?.double ?? 0), scale: 0)
            // Another page (or document) than the one shown: clear it and say it's loading. The same
            // page (a reorder, a title edit) keeps its image and needs no new render.
            if !shows.samePage(as: displayedPDF) || pdfView.image == nil {
                pdfTask?.cancel()
                displayedPDF = nil
                requestedPDF = nil
                pdfView.image = nil
                pdfSettled = false
                pdfStatus.text = "PDF page \(shows.page) · loading"
            }
        } else {
            pdfTask?.cancel()
            displayedPDF = nil
            requestedPDF = nil
            pdfView.image = nil
            pdfView.isHidden = true
            pdfStatus.text = nil
            pdfSettled = true
            titleLabel.isHidden = false
            titleLabel.text = data["title"]?.string
        }
        renderBlocks()
        relayout()
        applySolution()
    }

    /// The problem page's controls, when the page has a solution, an earlier correction or a check.
    private func applySolution() {
        let d = section.data
        let wanted = (d["kind"]?.string == "problem" && d["solution"]?.string != nil) || (d["priorCorrection"] != nil && d["priorCorrection"] != .null)
            || (d["followUp"] != nil && d["followUp"] != .null)
        guard wanted, !context.readOnly || d["solution"] != nil else {
            solutionHost?.view.removeFromSuperview()
            solutionHost = nil
            return
        }
        let overlay = SolutionOverlay(section: section, attempted: { [weak self] in
            guard let self else { return false }
            return !self.canvas.drawing.strokes.isEmpty || !self.textboxes.isEmpty
        }, refusal: { [weak self] in self?.context.refusal($0) }, database: context.database) { [weak self] size in
            self?.placeSolution(size)
        }
        if let host = solutionHost {
            host.rootView = overlay
        } else {
            let host = UIHostingController(rootView: overlay)
            host.view.backgroundColor = .clear
            host.sizingOptions = [.intrinsicContentSize]
            addSubview(host.view)
            solutionHost = host
        }
        placeSolution(solutionHost!.view.intrinsicContentSize)
    }

    private func placeSolution(_ size: CGSize) {
        guard let v = solutionHost?.view, size.width > 0 else { return }
        v.frame = CGRect(x: Self.pageWidth - size.width - 12, y: 12, width: size.width, height: size.height)
        bringSubviewToFront(v)
    }

    /// The section's height before ink: its minimum, or the rendered content + 80 (SectionView.tsx).
    /// Before the first render, about what a page of HTML will take, or room for the title.
    static func baseHeight(_ section: Entity, index: Int) -> CGFloat {
        let content = PrintedContent.hasContent(section)
            ? (PrintedContent.cachedContentHeight(section, index: index) ?? PrintedContent.outline(section, index: index).map { CGFloat($0.height) }).map { $0 + 80 } ?? 136
            : 136
        return CGFloat(max(section.data["minHeight"]?.double ?? 0, content))
    }

    /// Renders the header and blocks behind the canvas. A page of HTML shows its skeleton until its
    /// layout is here; for any other the plain title label stands in, and stays if the renderer fails.
    private func renderBlocks() {
        blocksTask?.cancel()
        guard PrintedContent.hasContent(section) else {
            blocksView.image = nil
            dropArtifact()
            endSkeleton()
            contentHeight = 0
            blocksSettled = true
            return
        }
        let section = section, index = index
        let rev = PrintedContent.revision(section, index: index)
        // The same revision already drawn from its artifact: nothing moves.
        if page?.revision == rev, artifactView != nil, !showingOwn {
            blocksSettled = true
            return
        }
        if page != nil, page?.revision != rev { dropArtifact() }
        // Kept on this device: drawn at once, before any await, so a page never flashes.
        if let here = LayoutArtifacts.cached(rev), show(here) { return }
        let html = PrintedContent.makesHere(section)
        if page?.revision != rev {
            if html {
                showSkeleton(rev)
            } else if let own = PrintedContent.nativeOwn(section, index: index, rev: rev) {
                // The native layout: this device's own, drawn now, until a canonical one exists.
                show(own, own: true)
            }
        }
        blocksTask = Task { [weak self] in
            if let fetched = await PrintedContent.artifact(rev) {
                guard let self, !Task.isCancelled else { return }
                // A page already written on in this device's own layout keeps it; adopting offers it.
                if !self.showingOwn || !self.hasInk, self.show(fetched) { return }
            }
            // No device has laid it out yet: this one does, and tries once more if it couldn't (the app
            // may have no window yet).
            guard html, !Task.isCancelled else { return }
            var made = await PrintedContent.make(section, index: index, urgent: true)
            if made == nil {
                try? await Task.sleep(for: .milliseconds(500))
                guard !Task.isCancelled else { return }
                made = await PrintedContent.make(section, index: index, urgent: true)
            }
            guard let self, !Task.isCancelled else { return }
            guard let made else { return self.showWords(rev) }
            guard self.showingOwn || self.page == nil else { return }
            self.show(made)
        }
    }

    /// The page's shape, where the page will be, while its layout is on its way.
    private func showSkeleton(_ rev: String) {
        titleLabel.isHidden = true
        blocksSettled = false
        guard skeleton?.revision != rev, let outline = PrintedContent.outline(section, index: index) else { return }
        endSkeleton()
        let shape = PageSkeleton(outline, revision: rev)
        insertSubview(shape, aboveSubview: blocksView)
        skeleton = shape
        wordsTask = Task { [weak self] in
            try? await Task.sleep(for: Self.wordsAfter)
            if !Task.isCancelled { self?.showWords(rev) }
        }
    }

    private func endSkeleton() {
        wordsTask?.cancel()
        skeleton?.leave(fading: isOnScreen)
        skeleton = nil
    }

    /// The words of a page whose layout can't be made, or is long in coming, so it can be read.
    private func showWords(_ rev: String) {
        guard skeleton?.revision == rev, page == nil, let own = PrintedContent.nativeOwn(section, index: index, rev: rev) else { return }
        show(own, own: true)
    }

    /// Whether the page's skeleton shows (tests).
    var showsSkeleton: Bool { skeleton != nil }

    /// Draws the revision's canonical artifact in place of this device's own layout.
    @discardableResult
    private func show(_ art: LayoutArtifact, own: Bool = false) -> Bool {
        guard ArtifactView.Document.open(art.pdf) != nil else { return false }
        page = art
        showingOwn = own
        blocksView.image = nil
        titleLabel.isHidden = true
        takeSheet()
        // Over its skeleton, what's on screen is drawn first, so the page comes in whole.
        turn(now: skeleton == nil || !isOnScreen)
        return true
    }

    private func dropArtifact() {
        practiceKey = nil
        practiceView?.removeFromSuperview()
        practiceView = nil
        turnTask?.cancel()
        sheetTask?.cancel()
        artifactView?.removeFromSuperview()
        artifactView = nil
        showingOwn = false
        page = nil
        sheet = nil
        if artifact != nil { artifact = nil; onArtifactChange(nil) }
        // What was written shows where it's kept until the page has a layout again.
        if opening != nil { apply(nil, drawn: nil) }
    }

    /// Puts a layout of the page on screen: its own, or with lines open.
    private func draw(_ art: LayoutArtifact, cover: (area: CGRect, image: UIImage)? = nil) {
        let size = CGSize(width: Self.pageWidth, height: max(1, art.geometry.snapshotHeight))
        artifactView?.removeFromSuperview()
        artifactView = ArtifactView(url: art.pdf, size: size, cover: cover)
        if let artifactView { insertSubview(artifactView, aboveSubview: blocksView) }
        endSkeleton()
        artifact = art
        contentHeight = art.geometry.contentHeight
        if let page { PrintedContent.note(height: contentHeight, for: page.revision) }
    }

    // MARK: Drop-downs, opened in the page (PadData.PageOpening)

    /// The page laid out with all its drop-downs open, which each one's contents are cut out of.
    private var sheet: LayoutArtifact?
    private var sheetTask: Task<Void, Never>?
    /// Lines tapped before the sheet was here. They're open, with a skeleton in the room (`guess`).
    private var tappedEarly: [Int] = []
    /// `sheetTask` is getting the sheet now, for lines that are open.
    private var hurrying = false
    /// The sheet couldn't be had: the page shows with its lines closed until one is tapped again.
    private var sheetless = false
    /// The page's drop-downs as its HTML has them, and what those opened hold, for `guess`.
    private var outlined: (rev: String, folds: [PageOutline.Fold], held: [Int: PageOutline])?
    /// By the line whose contents they stand in for.
    private(set) var lineSkeletons: [Int: PageSkeleton] = [:]
    /// Which are open, synced between devices; and the stamps of the rows read.
    private var foldRows: [FoldRow] = []
    private var foldStamps: [String: String]?
    /// The page as it shows. Nil: as laid out (all closed), and what its lines hold isn't here yet.
    private(set) var opening: PageOpening?
    /// What `opening` was made of, so the same again only draws.
    private struct Turned: Equatable { var key: String; var rows: [FoldRow] }
    private var turned: Turned?
    /// Counts the times the page opened or closed a line, for work begun before one.
    private var turns = 0
    private var turnTask: Task<Void, Never>?
    /// The page is to change, once the Pencil is up and its ink stored.
    private var turnWaits = false
    /// The line just tapped: what's under it slides (NotebookViewController.turn).
    private var tapped: (cut: CGFloat, opens: Bool)?
    /// A text box is being typed in, or one that couldn't be stored is still here.
    var isTyping: Bool { editor != nil || textSaveFailed }
    /// Every drop-down's line, where it shows, and the marks on them.
    private(set) var lines: [PageOpening.Line] = []
    private(set) var hiding: Set<Int> = []
    private let marksView = UIView()
    private let marks = PageLinesLayer()
    private var marksScale: CGFloat = 2
    /// Drop-downs with ink on them, by their rows' ids (`hiding`).
    private var inkOn: Set<String> = []
    /// Wraps the change when a line opens or closes, so the notebook holds the place being read.
    var onTurn: (_ tapped: (cut: CGFloat, opens: Bool)?, _ change: () -> Void) -> Void = { _, change in change() }

    /// A row of this page as it shows, nil while it's on a closed drop-down; another page's as it is.
    func shown(_ row: Entity) -> Entity? {
        guard FoldRow.isOn(row.parentId, section: section.id) else { return row }
        guard let opening else { return row.parentId == section.id ? row : nil }
        return opening.shown(row, section: section.id)
    }

    /// The other way: a row as edited here, as it's kept.
    func stored(_ row: Entity) -> Entity { opening?.stored(row, section: section.id) ?? row }

    /// Every write of what's on this page: kept where it belongs, and given back as it shows.
    private func save(_ rows: [Entity]) throws -> [Entity] {
        let saved = try context.save(rows.map(stored))
        for row in saved where row.kind == .stroke {
            seenStrokes[row.id] = row.deleted ? nil : row.hlc
        }
        return saved.map { shown($0) ?? $0 }
    }

    /// The page's fold sheet: kept here, or fetched. One no device has made is made here, ahead of the first
    /// tap once the page has been stopped at, so a line opens at once.
    private func takeSheet() {
        sheetTask?.cancel()
        (sheetless, hurrying, tappedEarly) = (false, false, [])
        guard let page, !showingOwn else { sheet = nil; return }
        if foldStamps == nil, FoldSheet.column(of: section.data) > 0 { readFolds() }
        guard FoldSheet.needed(page.geometry) else { sheet = nil; return }
        let rev = FoldSheet.revision(of: page.revision)
        sheet = LayoutArtifacts.cached(rev)
        guard sheet == nil else { return }
        if foldRows.contains(where: \.open) { return hurrySheet() }
        let section = section, index = index
        sheetTask = Task { [weak self] in
            var got = await PrintedContent.artifact(rev)
            if got == nil {
                if !Task.isCancelled { self?.blocksSettled = true }
                try? await Task.sleep(for: .milliseconds(1500))
                guard !Task.isCancelled else { return }
                got = await PrintedContent.make(section, index: index, sheet: true, urgent: false)
            }
            guard let self, !Task.isCancelled, self.page?.revision == page.revision else { return }
            self.sheet = got
            if got == nil { self.blocksSettled = true } else { self.turn(now: false) }
        }
    }

    /// Lines are open before what they hold is here, `n` just tapped: that comes before anything else, and goes
    /// in the room they opened. If it can't be had, those tapped close again.
    private func hurrySheet(for n: Int? = nil) {
        guard let page else { return }
        if let n { tappedEarly.append(n) }
        guard !hurrying else { return }
        hurrying = true
        let rev = FoldSheet.revision(of: page.revision), section = section, index = index
        sheetTask?.cancel()
        sheetTask = Task { [weak self] in
            var got = await PrintedContent.artifact(rev)
            if got == nil { got = await PrintedContent.make(section, index: index, sheet: true, urgent: true) }
            guard let self, !Task.isCancelled, self.page?.revision == page.revision else { return }
            let early = self.tappedEarly
            (self.hurrying, self.tappedEarly) = (false, [])
            self.sheet = got
            if got != nil {
                // The page goes on from under the room, which was only about as tall.
                if let line = self.lines.last(where: { $0.open && early.contains($0.n) }), !line.isReply { self.tapped = (line.top + line.height, true) }
            } else {
                self.sheetless = true
                // By what's stored: the room may not have been drawn yet.
                let open = PageOpening(closed: page.geometry, sheet: self.guess(page).geometry, rows: self.foldRows, column: FoldSheet.column(of: section.data))
                for line in open.lines() where line.open && early.contains(line.n) {
                    guard let row = open.toggled(line.n, section: section.id, ink: [], column: FoldSheet.column(of: section.data)) else { continue }
                    _ = self.saveOpening(row, paper: open.roomForToggle(line.n, section: section.id), tap: line.isReply ? nil : (line.y + line.h, false))
                }
                if !early.isEmpty { self.context.onNote("This line couldn\u{2019}t be opened. Try again.") }
            }
            self.turn(now: false)
        }
    }

    /// Stands in for the sheet until it's here: the page's own layout with room under its open lines.
    private func guess(_ page: LayoutArtifact) -> LayoutArtifact {
        let html = section.data["html"], body = html?["body"]?.string ?? "", css = html?["css"]?.string ?? ""
        if outlined?.rev != page.revision { outlined = (page.revision, PageOutline.folds(in: body), [:]) }
        let folds = outlined?.folds ?? [], actions = page.geometry.actions.filter { $0.kind == "fold" }
        let keys = PageOpening.keys(actions.map { $0.data["text"]?.string ?? "" }), open = Set(foldRows.filter(\.open).map(\.key))
        for (n, key) in keys.enumerated() where open.contains(key) && outlined?.held[n] == nil && actions[n].h > 0 {
            // HTML that doesn't match the layout: a few lines, whatever it holds.
            outlined?.held[n] = folds.count == actions.count
                ? PageOutline(folds[n], of: body, css: css, width: actions[n].w, rows: section.data["compactRows"]?.bool != true)
                : PageOutline(body: "<p>\(String(repeating: "word ", count: 40))</p>", css: css, column: actions[n].w)
        }
        let heights = (outlined?.held ?? [:]).filter { open.contains(keys[$0.key]) }.mapValues(\.height)
        return FoldGuess.sheet(of: page, folds: folds, open: heights)
    }

    private func readFolds() {
        let id = section.id
        guard let rows = try? context.database.writer.read({ try Entity.fetchAll($0, sql: "SELECT * FROM entity WHERE parentId = ? AND kind = 'fold' AND deleted = 0", arguments: [id]) }) else { return }
        foldStamps = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0.hlc) })
        foldRows = rows.compactMap(FoldRow.init)
    }

    /// Shows the page with its lines open as their rows say. `now`: its place at once and its drawing as
    /// soon as it's made (a page coming on screen); else it stays as it is until then.
    private func turn(now: Bool) {
        turnTask?.cancel()
        guard let page else { return }
        let folds = !showingOwn && FoldSheet.needed(page.geometry)
        // A page rewritten without the lines that were opened still has what was written on them.
        let waits = folds && sheet == nil && !sheetless && foldRows.contains(where: \.open)
        let from = folds ? sheet ?? (waits || (opening?.isGuess == true && !sheetless) ? guess(page) : nil) : showingOwn || (foldRows.isEmpty && FoldSheet.column(of: section.data) == 0) ? nil : page
        let next = from.map { sheet in
            let column = FoldSheet.column(of: section.data)
            let base = PageOpening(closed: page.geometry, sheet: sheet.geometry, rows: foldRows, column: column)
            guard let practiceKey, let line = base.lines().first(where: { $0.key == practiceKey }),
                  let extra = PracticeFrame(line: line, opening: base).extraPaper(section: section.id) else { return base }
            return PageOpening(closed: page.geometry, sheet: sheet.geometry,
                               rows: foldRows.filter { $0.key != extra.key } + [extra], column: column)
        }
        let plan = next.map { OpenedPage.planned(page, opening: $0) } ?? (page: page, drawn: true)
        // Open lines whose contents are on their way count as not drawn yet (settle).
        blocksSettled = plan.drawn && !waits
        if now || (plan.drawn && !isOnScreen) { apply(next, drawn: plan.page) }
        guard !now || !plan.drawn else { return }
        guard isOnScreen || !plan.drawn else { return }
        if artifactView == nil { blocksSettled = false }
        let sheet = from
        // What's on screen comes ready drawn, so the words don't blur while the tiles catch up.
        let area = isOnScreen ? inView.map { CGRect(x: 0, y: max(0, $0.top), width: Self.pageWidth, height: min($0.bottom, plan.page.geometry.snapshotHeight) - max(0, $0.top)) } : nil
        let pixels = inView?.pixels ?? 2
        turnTask = Task { [weak self] in
            let made = await Task.detached(priority: .userInitiated) { () -> (page: LayoutArtifact, cover: (area: CGRect, image: UIImage)?)? in
                guard let next, let sheet else { return (page, Self.cover(page.pdf, area, pixels)) }
                guard let art = OpenedPage.artifact(page, sheet: sheet, opening: next) else { return nil }
                return (art, Self.cover(art.pdf, area, pixels))
            }.value
            guard let self, !Task.isCancelled, self.page?.revision == page.revision else { return }
            self.blocksSettled = !waits
            guard let made else { self.context.onNote("This page couldn\u{2019}t be drawn with that line open."); return }
            self.apply(next, drawn: made.page, cover: made.cover)
        }
    }

    nonisolated private static func cover(_ pdf: URL, _ area: CGRect?, _ pixels: CGFloat) -> (area: CGRect, image: UIImage)? {
        guard let doc = ArtifactView.Document.open(pdf) else { return nil }
        _ = doc.underlay()
        guard let area, area.height > 1 else { return nil }
        return (area, doc.render(area, scale: min(pixels, 4)))
    }

    /// The page as it shows from now on, and everything written on it put where it is on that.
    private func apply(_ next: PageOpening?, drawn: LayoutArtifact?, cover: (area: CGRect, image: UIImage)? = nil) {
        let made = next.map { _ in Turned(key: drawn?.revision ?? "", rows: foldRows) }
        if made == turned, turned != nil || opening == nil {
            // The same lines open: only what's drawn, or that it's drawn at all.
            if let drawn { draw(drawn, cover: cover); refreshPage() }
            return
        }
        guard opening?.isOpen == true || next?.isOpen == true || !foldRows.isEmpty else {
            // What the lines hold is here, and nothing was ever opened: no ink to move.
            opening = next
            turned = made
            if let drawn, artifactView == nil || artifact?.revision != drawn.revision { draw(drawn, cover: cover) }
            refreshPage()
            return
        }
        // A text box being typed in is stored where the page has it now.
        editor?.resignFirstResponder()
        // The Pencil's stroke, and ink the store doesn't have yet, are where the page is now too.
        guard editor == nil, !context.inking.contains(ObjectIdentifier(canvas)), provisionalErased.isEmpty, saveInk() else {
            turnWaits = true
            if artifact == nil, let page { draw(page); refreshPage() }
            return
        }
        turnWaits = false
        let line = tapped
        tapped = nil
        onTurn(line) {
            opening = next
            turned = made
            turns += 1
            if let drawn { draw(drawn, cover: cover) }
            // An erase undone would bring a stroke back where it was; PencilKit forgets those undos too.
            erased = [:]
            underLayersSig = ""
            textboxes = keptBoxes.compactMap(shown)
            images = keptImages.compactMap(shown)
            layoutTextboxes()
            layoutImages()
            if strokesLoaded { try? merge(turned: true) }
            refreshPage()
        }
    }

    /// The page's height, marks and what VoiceOver finds on it, after its drawing changed.
    private func refreshPage() {
        lines = showingOwn ? [] : opening?.lines() ?? page.map { PageOpening.closedLines($0.geometry) } ?? []
        if opening?.isGuess == true {
            // The page is drawn from its own layout, markers and all; a line inside another isn't known yet.
            lines = lines.filter { $0.w > 0 }.map { var l = $0; l.bare = false; l.wide = false; return l }
        }
        placeLineSkeletons()
        mark()
        relayout()
        onArtifactChange(artifact)
    }

    /// The shape of what each open line holds, in its room, until that's here.
    private func placeLineSkeletons() {
        let waiting = opening?.isGuess == true ? lines.filter { $0.open && $0.height > 0 } : []
        for (n, old) in lineSkeletons where !waiting.contains(where: { $0.n == n }) {
            old.leave(fading: isOnScreen)
            lineSkeletons[n] = nil
        }
        for line in waiting {
            guard let held = outlined?.held[line.n], let page else { continue }
            let frame = CGRect(x: 0, y: line.top, width: Self.pageWidth, height: line.height)
            if let here = lineSkeletons[line.n] { here.frame = frame; continue }
            let wide = outlined?.folds.indices.contains(line.n) == true && outlined?.folds[line.n].wide == true
            let shape = PageSkeleton(held: held, revision: page.revision, frame: frame, x: wide ? 0 : line.x)
            // Under the ink: it can be written beside meanwhile, and that stays by the line.
            insertSubview(shape, aboveSubview: artifactView ?? blocksView)
            lineSkeletons[line.n] = shape
        }
    }

    /// Dots after each closed line, in ink where something is written behind it.
    private func mark() {
        let written = inkOn.union((keptBoxes + keptImages).map(\.parentId))
        hiding = opening.map { o in Set(lines.map(\.n).filter { o.hides($0, written: written) }) } ?? []
        marks.showDividers(dividers, column: FoldSheet.column(of: section.data), width: Self.pageWidth)
        marks.show(lines, hiding: hiding, column: FoldSheet.column(of: section.data), scale: marksScale)
    }

    /// Opens a drop-down in the page, or closes it, on every device.
    @discardableResult
    func toggle(_ n: Int) -> Bool {
        guard !showingOwn, let line = lines.first(where: { $0.n == n }) else { return false }
        if opening == nil, let page {
            // What it holds isn't here yet: the line opens all the same, with room for that.
            sheetless = false
            apply(PageOpening(closed: page.geometry, sheet: guess(page).geometry, rows: foldRows, column: FoldSheet.column(of: section.data)), drawn: nil)
            // Opened before, when its sheet couldn't be had: it only has to show.
            if let line = lines.first(where: { $0.n == n }), line.open { hurrySheet(for: n); turn(now: false); return true }
        }
        guard let opening else { return false }
        // Decided by the ink as it is on the page: what runs past the line stays by it.
        guard saveInk() else { return false }
        let written = PageOpening.boxes(Array(entities.values) + underStrokes + textboxes + images)
        guard let row = opening.toggled(n, section: section.id, ink: written, column: FoldSheet.column(of: section.data)) else { return false }
        if opening.isGuess {
            if row.open { hurrySheet(for: n) } else { tappedEarly.removeAll { $0 == n } }
        }
        // The sliding snapshot spans the entire screen, including the stationary pad.
        return saveOpening(row, paper: opening.roomForToggle(n, section: section.id), tap: line.isReply ? nil : (line.y + line.h, row.open))
    }

    private func saveOpening(_ row: FoldRow, paper: FoldRow? = nil, tap: (CGFloat, Bool)? = nil) -> Bool {
        let updates = [paper, row].compactMap { $0 }
        let entities = updates.map { Entity(id: $0.id, kind: .fold, notebookId: context.notebookId, parentId: section.id, data: $0.data, hlc: "", deleted: false, dirty: true) }
        guard let saved = try? context.save(entities), saved.count == updates.count else { return false }
        foldRows = foldRows.filter { old in !updates.contains { $0.id == old.id } } + updates
        foldStamps = (foldStamps ?? [:]).merging(saved.map { ($0.id, $0.hlc) }) { _, b in b }
        context.sync.requestEditSync(reason: "drop-down")
        tapped = tap
        turn(now: false)
        return true
    }

    // MARK: Writing room between lesson blocks

    var dividers: [PageOpening.Divider] {
        guard !context.readOnly, FoldSheet.column(of: section.data) > 0 else { return [] }
        return opening?.dividers ?? []
    }

    func divider(at p: CGPoint) -> PageOpening.Divider? {
        if let practiceView, practiceView.frame.insetBy(dx: 0, dy: -24).contains(p) { return nil }
        let column = FoldSheet.column(of: section.data)
        guard !context.pasting, context.selection == nil, abs(p.x - column - 18) <= 24 else { return nil }
        return dividers.first { abs(p.y - $0.y) <= 23 }
    }

    /// Claim a one-finger drag only when it began on a grip. All other pans scroll.
    func gestureRecognizer(_ g: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool {
        g === spacingPan && other === (other.view as? UIScrollView)?.panGestureRecognizer
    }

    @objc private func dragSpacing(_ g: UIPanGestureRecognizer) {
        guard let d = draggingSpace else { return }
        let line = paper.writingLineHeight
        let delta = max(-d.space, (g.translation(in: self).y / line).rounded() * line)
        switch g.state {
        case .began, .changed:
            spacingGuide.frame = CGRect(x: 0, y: d.y + delta - 1, width: Self.pageWidth, height: 2)
            if spacingGuide.superview == nil { addSubview(spacingGuide) }
        default:
            spacingGuide.removeFromSuperview()
            draggingSpace = nil
            if g.state == .ended, delta != 0 { resizeSpace(d, delta: delta) }
        }
    }

    @objc private func fitSpacing(_ g: UITapGestureRecognizer) {
        if let d = divider(at: g.location(in: self)) { resizeSpace(d, delta: nil) }
    }

    @discardableResult
    func resizeSpace(_ d: PageOpening.Divider, delta: Double?) -> Bool {
        guard context.inking.isEmpty, dividers.contains(d), saveInk() else { return false }
        let ink = PageOpening.boxes(Array(entities.values) + underStrokes + textboxes + images)
        let row = d.resized(section: section.id, ink: ink, column: FoldSheet.column(of: section.data), line: paper.writingLineHeight, delta: delta)
        if row.space == d.space + d.used && Set(row.keep) == Set(d.keep) { return true }
        guard saveOpening(row) else {
            context.onNote("Couldn’t save the writing space. Try again.")
            return false
        }
        return true
    }

    /// Only pen strokes on the pad can move the next block, including beside an answer.
    /// PencilKit can notify before or after lift.
    private func offerSpace(for stroke: PKStroke) {
        guard stroke.ink.inkType == .pen, !dividers.isEmpty,
              stroke.renderBounds.minX >= FoldSheet.column(of: section.data),
              UserDefaults.standard.object(forKey: "padsync.autoLessonSpace") as? Bool != false,
              let first = stroke.path.first?.location.applying(stroke.transform) else { return }
        let line = paper.writingLineHeight
        guard let d = opening?.nearbyDivider(start: first.y, bottom: stroke.renderBounds.maxY, line: line, x: first.x) else { return }
        pendingSpace = (d, max(3, ceil((stroke.renderBounds.maxY - d.y) / line) + 2) * line)
        if context.inking.isEmpty { Task { [weak self] in self?.expandAfterLift() } }
    }

    private func expandAfterLift() {
        guard context.inking.isEmpty, let (d, delta) = pendingSpace else { return }
        pendingSpace = nil
        resizeSpace(d, delta: delta)
    }

    /// Opens the lines that what's kept under a `fold` row is behind, outermost first (page history).
    func open(row: String) {
        guard row != section.id else { return }
        Task { [weak self] in
            for _ in 0..<8 {
                guard let self, let n = self.opening?.nextToOpen(row), self.toggle(n) else { return }
                for _ in 0..<100 where self.opening?.nextToOpen(row) == n { try? await Task.sleep(for: .milliseconds(30)) }
            }
        }
    }

    /// Where a place on the page is among what's kept, to find it again after a line opens or closes.
    func mark(at y: CGFloat) -> (owner: String, y: Double) {
        opening?.locate(y) ?? ("", y)
    }

    /// That place as the page shows now; the line it's behind, when it's folded away.
    func place(of mark: (owner: String, y: Double)) -> CGFloat {
        guard let opening else { return mark.owner.isEmpty ? mark.y : 0 }
        return opening.place(mark.owner, mark.y) ?? lines.last { FoldRow.id(section: section.id, key: $0.key) == mark.owner }?.y ?? 0
    }

    /// "Work on it on its sheet" on a Reference page's problems that a sheet has (plan 7.5).
    private var sheetLinks: [UIButton] = []
    private var linksTask: Task<Void, Never>?

    private func placeSheetLinks(_ art: LayoutArtifact?) {
        linksTask?.cancel()
        sheetLinks.forEach { $0.removeFromSuperview() }
        sheetLinks = []
        guard let art, art.geometry.actions.contains(where: { $0.kind == "problem" }), !context.readOnly else { return }
        let db = context.database, notebookId = context.notebookId, actions = art.geometry.actions
        linksTask = Task { [weak self] in
            let found = (try? await db.writer.read { try ReferenceSheets.origins($0, notebookId: notebookId, actions: actions) }) ?? []
            guard let self, !Task.isCancelled else { return }
            for (action, origin) in found {
                var config = UIButton.Configuration.bordered()
                config.title = "Work on it on its sheet"
                config.cornerStyle = .capsule
                config.baseForegroundColor = UIColor(hex: "#1d4ed8")
                config.baseBackgroundColor = .white
                config.contentInsets = NSDirectionalEdgeInsets(top: 3, leading: 10, bottom: 3, trailing: 10)
                config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = .systemFont(ofSize: 14, weight: .medium); return a }
                let b = UIButton(configuration: config, primaryAction: UIAction { _ in
                    // The sheet's page, through the one route (plan 5.3), even in this notebook.
                    if let url = URL(string: "padsync://notebook/\(origin.notebookId)?section=\(origin.sectionId)") { UIApplication.shared.open(url) }
                })
                b.accessibilityLabel = "Work on \(action.data["title"]?.string ?? "this problem") on its sheet"
                b.sizeToFit()
                // In the problem's top right corner, as .origin-link sits on the web: nothing moves.
                b.frame.origin = CGPoint(x: action.x + action.w - b.frame.width, y: action.y)
                self.insertOverInk(b)
                self.sheetLinks.append(b)
            }
        }
    }

    /// The sheet links shown, with their frames (tests).
    var sheetLinkFrames: [CGRect] { sheetLinks.map(\.frame) }

    /// The artifact's tap regions and text changed.
    // MARK: Practice within a question

    func practise(_ key: String, action: PracticeControls.Action) {
        if let why = context.refusal(.prompt) ?? context.refusal(.reply) { context.onNote(why); return }
        guard !context.readOnly, context.inking.isEmpty, saveInk(), let opening, !opening.isGuess,
              let line = lines.first(where: { $0.key == key }),
              let source = PracticeSource.find(line, opening: opening, section: section) else {
            context.onNote("Couldn’t read this question and answer.")
            return
        }
        let model: QuestionPractice
        do {
            model = try context.practiceSets[source.key] ?? QuestionPractice(source: source, section: section.id, context: context)
        } catch {
            context.onNote("Couldn’t open the saved practice for this question.")
            return
        }
        context.practiceSets[source.key] = model
        if !model.working {
            switch action {
            case .step:
                model.select("original")
                model.chooseStep()
            case .new:
                model.select("original")
                model.generate()
            case .open:
                if model.isOriginal { model.select(model.book.versions.last?.id ?? "original") }
            }
        }
        practiceKey = key
        practiceView?.removeFromSuperview()
        practiceView = PracticeContainer(PracticeWorkspace(model: model, column: FoldSheet.column(of: section.data), tool: context.tool) { [weak self] in
            self?.closePractice()
        })
        turn(now: false)
    }

    func closePractice() {
        guard practiceView != nil else { return }
        practiceView?.removeFromSuperview()
        practiceView = nil
        practiceKey = nil
        turn(now: false)
    }

    private func placePractice(_ art: LayoutArtifact?) {
        practiceControls.forEach { $0.removeFromSuperview() }
        practiceControls = []
        guard art != nil, !context.readOnly, FoldSheet.column(of: section.data) > 0,
              let opening, !opening.isGuess else { return }
        if let practiceKey, let practiceView, let line = lines.first(where: { $0.key == practiceKey }) {
            let block = PracticeFrame(line: line, opening: opening)
            practiceView.frame = CGRect(x: 0, y: block.top, width: Self.pageWidth, height: block.bottom - block.top)
            addSubview(practiceView)
        }
        let folds = opening.closed.actions.filter { $0.kind == "fold" }
        for line in lines where PracticeSource.eligible(line) && line.w > 275 && line.h >= 34 {
            guard folds.indices.contains(line.n), folds[line.n].h > 0,
                  practiceView?.frame.contains(CGPoint(x: line.x, y: line.y)) != true else { continue }
            let row = PracticeControls(line: line) { [weak self] action in self?.practise(line.key, action: action) }
            addSubview(row)
            practiceControls.append(row)
        }
    }

    private func onArtifactChange(_ art: LayoutArtifact?) {
        accessibilityElements = nil
        placeSheetLinks(art)
        placePractice(art)
        if practiceView != nil { relayout() }
        guard let art else { return }
        var elements: [Any] = []
        // A pipeline page reads piece by piece from its semantic tree (plan 4.7): its words, whose
        // they are, and its folds and sources as part of them. Its other controls follow.
        var covered: [ArtifactGeometry.Action] = []
        if let semantic = section.data["html"]?["semantic"], semantic["version"]?.int == 1 {
            for piece in PageReading.pieces(semantic: semantic, geometry: art.geometry) {
                let e = PageActionElement(accessibilityContainer: self)
                if let r = piece.rect { e.accessibilityFrameInContainerSpace = r.insetBy(dx: -4, dy: -4) }
                e.accessibilityLabel = piece.label
                e.accessibilityTraits = piece.header ? .header : piece.action == nil ? .staticText : [.staticText, .button]
                if let action = piece.action {
                    covered.append(action)
                    if action.kind == "fold" { e.accessibilityValue = line(of: action)?.open == true ? "Open" : "Closed" }
                    e.activate = { [weak self] in self?.perform(action) ?? false }
                }
                elements.append(e)
            }
            covered += art.geometry.actions.filter { $0.kind == "source" }
        }
        // What's inside a closed drop-down was measured too, with no size: it's reached once it's open.
        for action in art.geometry.actions where Self.taps.contains(action.kind) && action.w > 0 && action.h > 0 && !covered.contains(action) {
            let e = PageActionElement(accessibilityContainer: self)
            e.accessibilityFrameInContainerSpace = action.rect.insetBy(dx: -6, dy: -6)
            e.accessibilityLabel = action.spokenLabel
            e.accessibilityTraits = action.kind == "link" ? .link : .button
            if action.kind == "fold" { e.accessibilityValue = line(of: action)?.open == true ? "Open" : "Closed" }
            e.activate = { [weak self] in self?.perform(action) ?? false }
            elements.append(e)
        }
        // What an open line holds, after it: its words (a slide or a book's page is a picture).
        for line in lines where line.open {
            let words = art.geometry.text.filter { $0.y + $0.h / 2 > line.top && $0.y + $0.h / 2 < line.top + line.height }.map(\.t).joined(separator: " ")
            let e = PageActionElement(accessibilityContainer: self)
            e.accessibilityFrameInContainerSpace = CGRect(x: line.x, y: line.top, width: line.wide ? Self.pageWidth - 2 * line.x : line.w, height: line.height)
            e.accessibilityLabel = opening?.isGuess == true ? "Loading \(InlineText.spoken(line.title))" : InlineText.spoken(words.isEmpty ? "Picture from \(line.title)" : words)
            e.accessibilityTraits = .staticText
            elements.insert(e, at: elements.firstIndex { ($0 as? PageActionElement).map { $0.accessibilityFrameInContainerSpace.minY > line.top } ?? false } ?? elements.count)
        }
        for (i, d) in dividers.enumerated() {
            let e = PageActionElement(accessibilityContainer: self)
            e.accessibilityFrameInContainerSpace = CGRect(x: FoldSheet.column(of: section.data) - 4, y: d.y - 22, width: 44, height: 44)
            e.accessibilityLabel = "Fit writing space after block \(i + 1)"
            e.accessibilityTraits = .button
            e.activate = { [weak self] in self?.resizeSpace(d, delta: nil) ?? false }
            e.accessibilityCustomActions = [-1, 1].map { step in
                UIAccessibilityCustomAction(name: step > 0 ? "Add a line" : "Remove a line") { [weak self] _ in
                    guard let self else { return false }
                    return self.resizeSpace(d, delta: CGFloat(step) * self.paper.writingLineHeight)
                }
            }
            elements.append(e)
        }
        // The canvas and text boxes stay reachable after the page's own controls.
        if let practiceView {
            elements.removeAll { element in
                guard let rect = (element as? UIAccessibilityElement)?.accessibilityFrameInContainerSpace else { return false }
                return practiceView.frame.contains(CGPoint(x: rect.midX, y: rect.midY))
            }
            elements.append(practiceView)
        }
        elements.append(contentsOf: practiceControls)
        accessibilityElements = elements.isEmpty ? nil : elements + subviews.filter { !$0.isHidden && $0.isAccessibilityElement }
    }

    /// What a finger does something on: a source's words are already the page's.
    private static let taps: Set = ["reveal", "link", "fold", "clip"]

    /// The tap region under a finger at `p` (section units), with some slack: chips are small, and a drop-down's
    /// line takes a fingertip's height (44 points) on screen however far out the page is zoomed.
    func action(at p: CGPoint) -> ArtifactGeometry.Action? {
        let finger = 44 / max(0.2, convert(CGRect(x: 0, y: 0, width: 1, height: 1), to: nil).width)
        let near = (artifact?.geometry.actions ?? []).compactMap { a -> (action: ArtifactGeometry.Action, away: CGFloat)? in
            guard Self.taps.contains(a.kind), a.w > 0, a.h > 0 else { return nil }
            let r = a.rect, tall = a.kind == "fold" ? max(8, (finger - r.height) / 2) : 8
            guard r.insetBy(dx: -8, dy: -tall).contains(p) else { return nil }
            return (a, max(0, r.minX - p.x, p.x - r.maxX) + max(0, r.minY - p.y, p.y - r.maxY))
        }
        // The one the finger is in or nearest to; a link in a drop-down's title before the title.
        return near.min { ($0.away, $0.action.w * $0.action.h) < ($1.away, $1.action.w * $1.action.h) }?.action
    }

    /// The drop-down's line a fold's tap region is.
    func line(of action: ArtifactGeometry.Action) -> PageOpening.Line? {
        lines.first { abs($0.x - action.x) < 1 && abs($0.y - action.y) < 1 }
    }

    @objc private func tapAction(_ g: UITapGestureRecognizer) {
        guard let action = action(at: g.location(in: self)) else { return }
        _ = perform(action)
    }

    /// Does what a tap region does. Answers are asked of the exam policy first (7.4).
    @discardableResult
    func perform(_ action: ArtifactGeometry.Action) -> Bool {
        switch action.kind {
        case "reveal":
            if let why = context.refusal(.gatedBlock) { present(title: "Not now", markdown: why, at: action.rect); return true }
            let blocks = section.data["blocks"]?.array ?? []
            guard let block = action.data["block"]?.int, let n = action.data["n"]?.int,
                  let content = PageReveal.content(blocks: blocks, block: Int(block), n: Int(n)) else { return false }
            present(title: content.title, markdown: content.markdown, at: action.rect)
        case "fold":
            return line(of: action).map { toggle($0.n) } ?? false
        case "clip":
            if let why = context.refusal(.citation) { present(title: "Not now", markdown: why, at: action.rect); return true }
            present(title: "Recording", markdown: action.data["text"]?.string ?? "", at: action.rect)
        case "link":
            guard let href = action.data["href"]?.string, let url = URL(string: href, relativeTo: Server.url("/")) else { return false }
            if url.scheme == "padsync" || url.scheme == "https" || url.scheme == "http" { UIApplication.shared.open(url.absoluteURL) }
        default:
            return false
        }
        return true
    }

    /// The card by the chip; the page under it stays as it is.
    private func present(title: String, markdown: String, at rect: CGRect) {
        guard let host = window?.rootViewController.map({ top($0) }) else { return }
        let card = UIHostingController(rootView: PageActionCard(title: title, markdown: markdown))
        card.modalPresentationStyle = .popover
        card.preferredContentSize = CGSize(width: 480, height: 260)
        card.sizingOptions = [.preferredContentSize]
        card.popoverPresentationController?.sourceView = self
        card.popoverPresentationController?.sourceRect = rect
        card.popoverPresentationController?.permittedArrowDirections = [.up, .down]
        host.present(card, animated: true)
        lastPresentedAction = title
    }

    private func top(_ vc: UIViewController) -> UIViewController { vc.presentedViewController.map(top) ?? vc }

    /// The last card shown (tests).
    private(set) var lastPresentedAction: String?

    /// A page drawn from this device's own layout that has ink on it makes that layout the
    /// revision's artifact (once), so the ink stays put on every device from now on.
    private func adoptIfAnnotated() {
        guard drawsOwnLayout, adoptTask == nil, hasInk else { return }
        let section = section, index = index
        let rev = PrintedContent.revision(section, index: index)
        guard adoptedRevision != rev else { return }
        adoptedRevision = rev
        adoptTask = Task { [weak self] in
            let art = await PrintedContent.adopt(section, index: index, rev: rev)
            guard let self else { return }
            self.adoptTask = nil
            guard let art, self.drawsOwnLayout, PrintedContent.revision(self.section, index: self.index) == rev else { return }
            self.show(art)
        }
    }

    /// Whether this page shows this device's own layout (no artifact yet).
    var drawsOwnLayout: Bool { (blocksView.image != nil && artifactView == nil) || showingOwn }
    /// The canonical artifact drawn, not this device's own layout.
    var canonicalArtifact: LayoutArtifact? { showingOwn ? nil : artifact }
    /// The artifact drawn is this device's own layout (native), not yet the page's canonical one.
    private var showingOwn = false
    private var hasInk: Bool { !entities.isEmpty || !underStrokes.isEmpty || !textboxes.isEmpty || !images.isEmpty }

    /// Memory warning: the artifact's drawn tiles go; they draw again as they're seen.
    func purgeArtifactTiles() { artifactView?.purge() }

    // The canvas is a window onto the page, not the whole page: about two and a half screens
    // tall, sliding along the section as it scrolls, with the page's ink as its content.
    // - Changing a PKCanvasView's height makes PencilKit build every tile again, and until it
    //   has, the ink blinks, thickens and jumps; sliding it and changing its content size don't
    //   (probed in the simulator, 2026-11-28). So the page growing as you write leaves its size be.
    // - A canvas much over 8,000 pixels tall on screen draws all its ink (and the Pencil's hover
    //   and new strokes) enlarged towards the bottom right until it's made again: seen with a
    //   page-height canvas plus room, and a window kept tall while zooming in. So its height on
    //   screen is capped at maxPixels, whatever the zoom or the page's length.
    // - It joins the page only once the page's first ink is on it, already in its place, and while no
    //   other page's canvas is being built: PencilKit loses tiles when builds overlap (InkTiles).

    /// The tallest the canvas may be on screen, in pixels.
    static let maxPixels: CGFloat = 6000

    /// The canvas has its first ink, or there is none to wait for.
    private var inkReady = false
    /// The canvas is on the page; before that it may be waiting for its turn.
    private var canvasJoined = false
    private var canvasWaits = false

    private func placeInk() {
        inkReady = true
        offerCanvas()
    }

    /// The canvas joins the page once it has its ink and the page has its place (one made ahead of
    /// being shown hasn't).
    private func offerCanvas() {
        guard inkReady, inView != nil, !canvasJoined, !canvasWaits else { return }
        // A blank page has no ink to lose, and PencilKit never says it's done with one: it's ready to
        // be written on at once.
        guard !canvas.drawing.strokes.isEmpty else { return joinCanvas() }
        canvasWaits = true
        TileTurns.take(self) { [weak self] in
            self?.joinCanvas()
            return true
        }
    }

    private func joinCanvas() {
        canvasWaits = false
        canvasJoined = true
        placeCanvas()
        insertSubview(canvas, aboveSubview: visibleInk)
    }

    /// Puts `view` over the ink, whether or not the canvas has joined the page yet.
    private func insertOverInk(_ view: UIView) {
        insertSubview(view, aboveSubview: canvas.superview === self ? canvas : visibleInk)
    }

    /// Whether any of this page is on the screen (TileTurns).
    var isOnScreen: Bool { inView.map { $0.top < height && $0.bottom > 0 } ?? false }

    /// The part of this section on screen (section units) and how many pixels one unit is.
    private var inView: (top: CGFloat, bottom: CGFloat, pixels: CGFloat)?

    /// Places the canvas over the part of the section on screen, with room around it. It moves
    /// only when the screen nears its edge, and never under the Pencil (a move then waits for the
    /// lift); its height changes only with the zoom, in steps, and at once if over the cap.
    func showCanvas(top: CGFloat, bottom: CGFloat, pixelsPerUnit: CGFloat) {
        inView = (top, bottom, max(pixelsPerUnit, 0.01))
        offerCanvas()
        placeCanvas()
    }

    private func placeCanvas() {
        guard let shown = inView, canvasJoined else { return }
        let screen = max(1, shown.bottom - shown.top)
        let cap = Self.maxPixels / shown.pixels
        var f = canvas.frame
        // Over the cap even mid-stroke: a canvas that tall is what goes wrong.
        let tooTall = f.height > cap
        guard tooTall || !context.inking.contains(ObjectIdentifier(canvas)) else { return }
        let resize = tooTall || f.height < min(cap, screen * 1.6)
        if resize { f.size.height = floor(min(cap, screen * 2.5)) }
        let room = max(0, f.height - screen) / 6
        if resize || f.width != Self.pageWidth || (f.minY > 0 && shown.top < f.minY + room) || shown.bottom > f.maxY - room {
            f.origin.y = max(0, (shown.top - (f.height - screen) / 2).rounded())
        }
        f.origin.x = 0
        f.size.width = Self.pageWidth
        if f != canvas.frame {
            canvas.frame = f
            canvas.contentOffset = CGPoint(x: 0, y: f.minY)
            watchTiles()
        }
        canvas.contentSize = CGSize(width: Self.pageWidth, height: max(height, f.maxY))
    }

    // MARK: Lost tiles (InkTiles)

    /// Counts the times PencilKit was set to build this canvas's tiles by us, so a look at one build
    /// never judges the next.
    private var tileBuild = 0
    private var tilesUnchecked = false
    #if DEBUG
    private(set) var tileWatchDone = false
    #endif
    private var looking = false
    private var tileCheck: Task<Void, Never>?
    private var tileMends = 0
    /// How many times this page's tiles were mended (the harness's check).
    private(set) var mended = 0
    /// A tile to mend was found under the Pencil: it's mended after the lift.
    private var mendWaits = false
    /// Enough to get past a tile lost again; a canvas that can't be mended isn't rebuilt for ever.
    private static let maxTileMends = 3
    #if DEBUG
    /// Injectable delay before checking tiles for blanks (default matches production 2 s).
    static var tileWatchDelay: Duration = .seconds(2)
    /// Injectable delay for reconciling provisional erases after the Pencil lifts (default 80 ms).
    static var eraseReconcileDelay: Duration = .milliseconds(80)
    #endif

    /// The canvas was given ink or moved, so PencilKit is building tiles: they're looked over when it
    /// says it's done, and once more when it surely is (after a new height it doesn't always say).
    private func watchTiles() {
        tileMends = 0
        lookOverTiles()
    }

    private func lookOverTiles() {
        tileBuild += 1
        tilesUnchecked = true
        #if DEBUG
        tileWatchDone = false
        #endif
        mendWaits = false
        tileCheck?.cancel()
        // A mend is a new height, which PencilKit often says nothing after: looked at sooner.
        #if DEBUG
        let waits: [Duration] = tileMends > 0 ? [.milliseconds(350), .milliseconds(1650)] : [Self.tileWatchDelay]
        #else
        let waits: [Duration] = tileMends > 0 ? [.milliseconds(350), .milliseconds(1650)] : [.seconds(2)]
        #endif
        tileCheck = Task { [weak self] in
            for wait in waits {
                try? await Task.sleep(for: wait)
                guard !Task.isCancelled else { return }
                let last = wait == waits.last
                self?.tilesUnchecked = !last
                await self?.mendTiles()
                #if DEBUG
                if last { self?.tileWatchDone = true }
                #endif
            }
        }
    }

    func canvasViewDidFinishRendering(_ canvasView: PKCanvasView) {
        TileTurns.finished(self)
        // One look at a time: a lasso drag finishes a build every frame, and the last check covers it.
        guard tilesUnchecked, !looking else { return }
        looking = true
        Task { [weak self] in
            await self?.mendTiles()
            self?.looking = false
        }
    }

    /// Has PencilKit build the canvas's tiles again if one is missing its ink. Only a new height does
    /// that: setting the same drawing or asking for a redraw leaves the tile blank.
    private func mendTiles() async {
        let build = tileBuild
        let lost = await lostTiles()
        guard !lost.isEmpty else { return }
        // Still blank a moment later: not one it was only just drawing.
        try? await Task.sleep(for: .milliseconds(150))
        let still = await lostTiles()
        guard build == tileBuild, still.contains(where: lost.contains), tileMends < Self.maxTileMends else { return }
        TileTurns.take(self) { [weak self] in
            // Something else had the canvas built again meanwhile: that build gets its own look.
            guard let self, build == self.tileBuild else { return false }
            guard !self.context.inking.contains(ObjectIdentifier(self.canvas)) else {
                self.mendWaits = true
                return false
            }
            self.tileMends += 1
            self.mended += 1
            self.canvas.frame.size.height += self.tileMends.isMultiple(of: 2) ? 1 : -1
            self.lookOverTiles()
            return true
        }
    }

    private func lostTiles() async -> [CGRect] {
        guard window != nil else { return [] }
        let empty = InkTiles.empty(in: canvas), drawing = canvas.drawing
        guard !empty.isEmpty else { return [] }
        return await Task.detached(priority: .utility) { InkTiles.lost(empty, drawing: drawing) }.value
    }

    private var bottomCache: [String: (hlc: String, bottom: Double)] = [:]
    private var underLayersSig: String = ""

    private func cachedBottom(_ e: Entity) -> Double {
        if let hit = bottomCache[e.id], hit.hlc == e.hlc { return hit.bottom }
        let b = StrokeCodec.bottom(e.data)
        bottomCache[e.id] = (e.hlc, b)
        return b
    }

    /// Check only new Pencil strokes so reopening or editing old ink never adds another six lines.
    /// Use the displayed stroke so a busy SQLite writer doesn't delay the extra paper.
    @discardableResult
    private func reserveWritingRoom(for stroke: PKStroke) -> Bool {
        offerSpace(for: stroke)
        let line = paper.writingLineHeight, bottom = stroke.renderBounds.maxY
        guard bottom.isFinite, bottom >= height - 2 * line else { return false }
        let step = 6 * line
        // A long stroke can continue across the old edge before the Pencil lifts.
        let steps = max(1, ceil((bottom + line - height) / step))
        let closedHeight = height + steps * step - (opening?.padGrowth ?? 0)
        context.writingHeights[section.id] = max(context.writingHeights[section.id] ?? 0, closedHeight)
        return true
    }

    private func relayout() {
        // PencilKit can deliver the drawing change on either side of the lift.
        guard !context.inking.contains(ObjectIdentifier(canvas)) else {
            layoutAfterLift = true
            return
        }
        var inkBottom = 0.0
        for e in entities.values {
            let b = cachedBottom(e)
            if b > inkBottom { inkBottom = b }
        }
        for e in underStrokes {
            let b = cachedBottom(e)
            if b > inkBottom { inkBottom = b }
        }
        if bottomCache.count > entities.count + underStrokes.count + 200 {
            bottomCache.removeAll(keepingCapacity: true)
        }
        let textBottom = textboxes.map { ($0.data["y"]?.double ?? 0) + 120 }.max() ?? 0
        let imageBottom = images.map { Self.frame(ofImage: $0).maxY + 200 }.max() ?? 0
        let printed = blocksView.image != nil || artifact != nil
        let content = !printed ? Self.baseHeight(section, index: index) : max(CGFloat(section.data["minHeight"]?.double ?? 0), contentHeight + 80)
        let pdfHeight = CGFloat(section.data["pdf"]?["height"]?.double ?? 0)
        let writingHeight = context.writingHeights[section.id].map { $0 + (opening?.padGrowth ?? 0) } ?? 0
        let inkHeight = inkBottom + (context.readOnly ? 360 : paper.writingLineHeight)
        let next = ceil(max(360, content, pdfHeight, inkHeight, writingHeight, textBottom + 200, imageBottom, practiceView?.frame.maxY ?? 0))
        paper.frame = CGRect(x: 0, y: 0, width: Self.pageWidth, height: next)
        // A PDF read as a book is narrower, with the notes margin beside it (pdfWidth in pdf-meta.ts).
        let pdfWidth = CGFloat(section.data["pdf"]?["width"]?.double ?? Self.pageWidth)
        pdfView.frame = CGRect(x: 0, y: 0, width: pdfWidth, height: pdfHeight)
        pdfStatus.frame = CGRect(x: 24, y: 24, width: Self.pageWidth - 48, height: 20)
        let titleSize = titleLabel.sizeThatFits(CGSize(width: Self.pageWidth - 112, height: .greatestFiniteMagnitude))
        titleLabel.frame = CGRect(x: 56, y: 32, width: Self.pageWidth - 112, height: titleSize.height)
        if let image = blocksView.image {
            blocksView.frame = CGRect(x: 0, y: 0, width: Self.pageWidth, height: image.size.height * Self.pageWidth / max(image.size.width, 1))
        }
        if let artifactView, let art = artifact {
            artifactView.frame = CGRect(x: 0, y: 0, width: Self.pageWidth, height: max(1, art.geometry.snapshotHeight))
        }
        canvas.contentSize = CGSize(width: Self.pageWidth, height: max(next, canvas.frame.maxY))
        imageLayer.frame = CGRect(x: 0, y: 0, width: Self.pageWidth, height: next)
        marksView.frame = imageLayer.frame
        if next != height {
            height = next
            // The frame, not the bounds: resizing the bounds keeps the centre, so the page would
            // jump up by half the growth until the column placed it again.
            frame.size.height = next
            onHeightChange()
        }
        adoptIfAnnotated()
    }

    // MARK: PDF page

    /// Renders the page for the notebook's zoom, at most once per pixel density.
    func renderPDF(zoom: CGFloat, displayScale: CGFloat) {
        // The marks on its lines, as sharp (never softer than at 1:1, so a pinch out leaves them be).
        let sharp = max(displayScale, (displayScale * zoom).rounded(.up))
        if sharp != marksScale { marksScale = sharp; mark() }
        guard let pdf = section.data["pdf"], let documentId = pdf["documentId"]?.string, let page = pdf["page"]?.int,
              let pageHeight = pdf["height"]?.double else {
            pdfSettled = true
            return
        }
        // Quarter steps between half and full screen density per page point, like pdfDensity.
        let scale = min(displayScale * 2, max(displayScale / 2, (displayScale * zoom * 4).rounded(.up) / 4))
        let size = CGSize(width: CGFloat(pdf["width"]?.double ?? Self.pageWidth), height: pageHeight)
        let key = PDFRenderKey(documentId: documentId, page: Int(page), width: size.width, height: size.height, scale: scale)
        if key == displayedPDF {
            pdfStatus.text = nil
            pdfSettled = true
            return
        }
        if key == requestedPDF { return }
        requestedPDF = key
        pdfTask?.cancel()
        // A sharper render of the page shown keeps it in view meanwhile; another page says loading.
        if !key.samePage(as: displayedPDF) {
            pdfView.image = nil
            pdfSettled = false
            pdfStatus.text = "PDF page \(page) · loading"
        }
        pdfTask = Task { [weak self] in
            let store = PDFStore.shared
            if self?.pdfView.image == nil, let quick = await store.cachedImage(documentId: documentId, page: Int(page), size: size, scales: [0.5, 1, 1.5, 2, 2.5, 3, 4]) {
                guard !Task.isCancelled, self?.requestedPDF == key else { return }
                self?.pdfView.image = quick
            }
            do {
                let image = try await store.image(documentId: documentId, page: Int(page), size: size, scale: scale)
                guard !Task.isCancelled else { return }
                self?.showPDF(image, key: key)
            } catch {
                guard !Task.isCancelled, let self, self.requestedPDF == key else { return }
                // Not shown, and not in flight: the next renderPDF tries again.
                self.requestedPDF = nil
                self.pdfSettled = true
                self.pdfStatus.text = "PDF page \(page) · \(error.localizedDescription)"
            }
        }
    }

    private func showPDF(_ image: UIImage, key: PDFRenderKey) {
        // A render for a page that has since been replaced never covers the new one.
        guard requestedPDF == key else { return }
        displayedPDF = key
        pdfView.image = image
        pdfStatus.text = nil
        pdfSettled = true
    }

    // MARK: Store → canvas

    private func observe() {
        let id = section.id, writer = context.database.writer
        observation = Task { [weak self] in
            // Each update is a complete snapshot. GRDB can coalesce them on a pool reader
            // instead of running a query per mounted page inside every stroke commit.
            let versions = ValueObservation.trackingConstantRegion { db in
                try PageVersions(db, section: id)
            }.removeDuplicates().values(in: writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await rows in versions {
                    guard let self else { return }
                    // An iPhone capture that wasn't here when the page loaded: marked where it lands.
                    let known = Set(self.keptImages.map(\.id) + self.keptBoxes.map(\.id))
                    let arrived = self.imagesLoaded ? (rows.boxes + rows.pictures).filter { ($0.id.hasPrefix("capture-img-") || $0.id.hasPrefix("capture-voice-")) && !known.contains($0.id) } : []
                    let boxes = rows.boxes
                    if boxes.map(\.hlc) != self.keptBoxes.map(\.hlc) || boxes.map(\.id) != self.keptBoxes.map(\.id) {
                        self.keptBoxes = try await writer.read { db in try Entity.fetchAll(db, keys: boxes.map(\.id)) }
                        self.textboxes = self.keptBoxes.compactMap(self.shown)
                        self.layoutTextboxes()
                    }
                    let pictures = rows.pictures
                    if pictures.map(\.hlc) != self.keptImages.map(\.hlc) || pictures.map(\.id) != self.keptImages.map(\.id) {
                        self.keptImages = try await writer.read { db in try Entity.fetchAll(db, keys: pictures.map(\.id)) }
                        self.images = self.keptImages.compactMap(self.shown)
                        self.layoutImages()
                    }
                    // A line opened or closed on another device.
                    if rows.folds != self.foldStamps ?? [:] {
                        self.readFolds()
                        self.turn(now: false)
                    }
                    self.imagesLoaded = true
                    for r in arrived { self.markArrival(r.id, photo: r.kind == "image") }
                    // The observation and the save callback race each other. A burst of local
                    // strokes can also overtake an observation of its first few letters.
                    if !self.writingKeys.isEmpty {
                        await self.inkWrites.settle()
                        self.finishWriting(wait: false)
                    }
                    if rows.strokes == self.seenStrokes {
                        if self.inkOn != rows.parents {
                            self.inkOn = rows.parents
                            if !self.lines.isEmpty { self.mark() }
                        }
                        if !self.strokesLoaded {
                            self.strokesLoaded = true
                            self.placeInk()
                        }
                        continue
                    }
                    if self.strokesLoaded {
                        let latest = try await writer.read { try PageVersions($0, section: id).strokes }
                        guard latest == rows.strokes, latest != self.seenStrokes else { continue }
                    }
                    // Held back while the Pencil is down, and while an erase is still provisional
                    // (its reconcile reloads after): a reload then would drop a stroke PencilKit kept.
                    if !self.context.inking.contains(ObjectIdentifier(self.canvas)), self.provisionalErased.isEmpty {
                        try await self.reload()
                    } else {
                        self.pendingRemote = true
                    }
                }
            } catch {
                // Its ink can't be read, but the page can still be written on.
                if !Task.isCancelled { self?.placeInk() }
            }
        }
    }

    private struct VersionRow: Equatable, Sendable {
        let id: String, hlc: String, kind: String
    }

    /// Split the page's small version rows on the reader, before returning to UIKit.
    private struct PageVersions: Equatable, Sendable {
        var strokes: [String: String] = [:], folds: [String: String] = [:]
        var boxes: [VersionRow] = [], pictures: [VersionRow] = []
        var parents = Set<String>()

        init(_ db: Database, section: String) throws {
            let rows = try Row.fetchCursor(db, sql: """
                SELECT id, hlc, kind, parentId FROM entity INDEXED BY entity_parent
                WHERE \(FoldRow.onPage) AND deleted = 0 AND kind IN ('stroke', 'textbox', 'image', 'fold')
                """, arguments: StatementArguments(FoldRow.onPage(section)))
            while let r = try rows.next() {
                let row = VersionRow(id: r["id"], hlc: r["hlc"], kind: r["kind"])
                switch row.kind {
                case "stroke":
                    strokes[row.id] = row.hlc
                    parents.insert(r["parentId"])
                case "textbox": boxes.append(row)
                case "image": pictures.append(row)
                default: folds[row.id] = row.hlc
                }
            }
        }
    }

    /// Brings the canvas up to date with the store. New strokes are appended to the drawing, which
    /// keeps PencilKit's undo for this canvas; a removed or changed stroke redraws it, which clears
    /// that undo (InkMerge).
    private func reload() async throws {
        while !writingKeys.isEmpty {
            await inkWrites.settle()
            finishWriting(wait: false)
        }
        // Setting the canvas's drawing while the Pencil is down throws away the stroke being
        // drawn, and an erase still provisional would be undone by the merge: wait for the lift
        // (canvasViewDidEndUsingTool and the erase reconcile reload then). Callers check this
        // too, but a reload they queued can run after the Pencil has come down again.
        guard !context.inking.contains(ObjectIdentifier(canvas)), provisionalErased.isEmpty else {
            pendingRemote = true
            return
        }
        // Ink on the canvas the store doesn't have yet (a failed save, or a stroke whose drawing
        // change hasn't been delivered) would be wiped by the merge: save it first.
        if !saveInk() {
            pendingRemote = true
            placeInk()
            return
        }
        // A page mounting with an empty canvas (scrolling into it): its ink is read and decoded
        // off the main thread, so mounting doesn't hold up a frame (13.2: this was the main cost of
        // scrolling, measured on the iPad Pro). It applies only if the canvas is still empty and
        // no Pencil is down after the wait: then there is no ink of its own the merge could lose.
        if canvas.drawing.strokes.isEmpty, known.isEmpty, idsByKey.isEmpty {
            let id = section.id, writer = context.database.writer
            let layered = context.layered, layers = context.layers, opening = opening, turn = turns
            let prepared = try await Task.detached(priority: .userInitiated) { () throws -> (stamps: [String: String], on: Set<String>, rows: [Entity], under: [Entity], strokes: [(String, PKStroke)]) in
                let kept = try writer.read { db in try HandwritingReader.rows(db, sectionId: id) }
                let all = opening.map { o in kept.compactMap { o.shown($0, section: id) } } ?? kept.filter { $0.parentId == id }
                let rows = layered ? all.filter { InkLayers.layer(of: $0.data) == layers.activeLayerId } : all
                let under = layered ? all.filter { InkLayers.role(InkLayers.layer(of: $0.data), in: layers) != .active } : []
                let ordered = rows.sorted { a, b in
                    let ah = a.data["tool"]?.string == "highlighter", bh = b.data["tool"]?.string == "highlighter"
                    return ah != bh ? ah : (a.data["t0"]?.double ?? 0) < (b.data["t0"]?.double ?? 0)
                }
                return (Dictionary(uniqueKeysWithValues: kept.map { ($0.id, $0.hlc) }), Set(kept.map(\.parentId)), rows, under, ordered.compactMap { r in StrokeCodec.stroke(id: r.id, data: r.data).map { (r.id, $0) } })
            }.value
            if canvas.drawing.strokes.isEmpty, known.isEmpty, idsByKey.isEmpty, context.layers == layers, context.layered == layered, turns == turn,
               !context.inking.contains(ObjectIdentifier(canvas)), provisionalErased.isEmpty {
                seenStrokes = prepared.stamps
                inkOn = prepared.on
                underStrokes = prepared.under
                entities = Dictionary(uniqueKeysWithValues: prepared.rows.map { ($0.id, $0) })
                known = entities.mapValues(\.hlc)
                transforms = [:]
                colors = [:]
                for (id, stroke) in prepared.strokes { track(stroke, id: id) }
                if !prepared.strokes.isEmpty {
                    applying = true
                    trackedStrokes = prepared.strokes.map(\.1)
                    canvas.drawing = PKDrawing(strokes: trackedStrokes)
                    applying = false
                    watchTiles()
                }
                pendingRemote = false
                strokesLoaded = true
                placeInk()
                mark()
                relayout()
                drawUnderLayers()
                return
            }
            // The empty-page read yielded. A stroke may have begun or finished while
            // it was running, so repeat the same safety checks before merging.
            guard !context.inking.contains(ObjectIdentifier(canvas)), provisionalErased.isEmpty,
                  writingKeys.isEmpty, saveInk() else {
                pendingRemote = true
                return
            }
        }
        try merge(turned: false)
    }

    /// Reads the page's ink and puts it on the canvas. `turned`: a line opened or closed, so ink whose row
    /// is the same may still be somewhere else.
    private func merge(turned: Bool) throws {
        // Read synchronously: nothing can change the canvas between this read and the merge
        // below. Across an await, a stroke saved meanwhile is missing from the read, the merge
        // takes it for one the store doesn't know and redraws without it, and a Pencil that came
        // down meanwhile loses its stroke to that redraw.
        let id = section.id
        let writer = context.database.writer
        let kept = try { () throws -> [Entity] in
            try writer.read { db in try HandwritingReader.rows(db, sectionId: id) }
        }()
        seenStrokes = Dictionary(uniqueKeysWithValues: kept.map { ($0.id, $0.hlc) })
        inkOn = Set(kept.map(\.parentId))
        let all = kept.compactMap(shown)
        // Only the active layer's ink goes on the canvas; the rest is drawn underneath, if shown.
        let rows = context.layered ? all.filter { InkLayers.layer(of: $0.data) == context.layers.activeLayerId } : all
        underStrokes = context.layered ? all.filter { InkLayers.role(InkLayers.layer(of: $0.data), in: context.layers) != .active } : []
        // Highlighter first so pen ink stays on top, then by start time (paintStrokes).
        let ordered = rows.sorted { a, b in
            let ah = a.data["tool"]?.string == "highlighter", bh = b.data["tool"]?.string == "highlighter"
            return ah != bh ? ah : (a.data["t0"]?.double ?? 0) < (b.data["t0"]?.double ?? 0)
        }
        // The id each canvas stroke was drawn or read as.
        var unclaimed = idsByKey
        let current: [String?] = canvas.drawing.strokes.map { stroke in
            let key = StrokeCodec.key(stroke)
            guard var ids = unclaimed[key], !ids.isEmpty else { return nil }
            let id = ids.removeFirst()
            unclaimed[key] = ids
            return id
        }
        let plan = turned ? .redraw : InkMerge.plan(current: current, known: known, rows: ordered.map {
            InkMerge.Row(id: $0.id, hlc: $0.hlc, highlighter: $0.data["tool"]?.string == "highlighter")
        })
        let before = entities
        entities = Dictionary(uniqueKeysWithValues: rows.map { ($0.id, $0) })
        // The same rows, elsewhere on the page.
        if turned { bottomCache = [:] }
        known = entities.mapValues(\.hlc)
        var drawing = canvas.drawing, moved = !turned
        switch plan {
        case .none:
            break
        case .append(let ids):
            var strokes: [PKStroke] = []
            for id in ids {
                guard let row = entities[id], let stroke = StrokeCodec.stroke(id: id, data: row.data) else { continue }
                strokes.append(stroke)
                track(stroke, id: id)
            }
            if !strokes.isEmpty { drawing.append(PKDrawing(strokes: strokes)) }
        case .redraw:
            var strokes: [PKStroke] = []
            // Ink a line only pushed down the page is moved, not decoded again.
            var here: [String: PKStroke] = [:]
            if turned { for (id, stroke) in zip(current, canvas.drawing.strokes) { if let id { here[id] = stroke } } }
            let start = { (e: Entity) in e.data["pts"]?.array.flatMap { $0.count > 1 ? $0[1].double : nil } }
            idsByKey = [:]
            transforms = [:]
            colors = [:]
            for row in ordered {
                var stroke: PKStroke?
                if let was = here[row.id], let old = before[row.id], old.hlc == row.hlc, let from = start(old), let to = start(row) {
                    // Made anew, so PencilKit paints it again (repaintable).
                    if abs(to - from) >= 0.005 { moved = true }
                    stroke = abs(to - from) < 0.005 ? was : PKStroke(ink: was.ink, path: was.path, transform: was.transform.concatenating(.init(translationX: 0, y: to - from)), mask: was.mask, randomSeed: was.randomSeed)
                }
                else { moved = true }
                guard let stroke = stroke ?? StrokeCodec.stroke(id: row.id, data: row.data) else { continue }
                strokes.append(stroke)
                track(stroke, id: row.id)
            }
            drawing = PKDrawing(strokes: strokes)
            if strokes.count != current.count { moved = true }
        }
        // Opening a line under all the ink leaves the canvas (and its undo) alone.
        if plan != .none, moved {
            applying = true
            canvas.drawing = drawing
            applying = false
            watchTiles()
        }
        trackedStrokes = canvas.drawing.strokes
        pendingRemote = false
        strokesLoaded = true
        placeInk()
        mark()
        relayout()
        drawUnderLayers()
    }

    /// The stroke's data as the canvas has it, on the layer being written (every canvas stroke is on it).
    private func inkData(_ stroke: PKStroke) -> JSONValue {
        StrokeCodec.data(for: stroke, device: context.database.device, layerId: context.layered ? context.layers.activeLayerId : nil)
    }

    /// Paints the shown, non-active layers into the views under the canvas.
    private func drawUnderLayers() {
        let size = CGSize(width: Self.pageWidth, height: height)
        let scale = window?.screen.scale ?? 2
        // Every part of the layer view that decides a stroke's role: showing or overlaying a layer
        // alone (the active one unchanged) must redraw too.
        let v = context.layers
        let sig = "\(Int(height))|\(scale)|\(v.activeLayerId)|\(v.overlayOpacity)|\(v.hiddenLayerIds.sorted())|\(v.overlayLayerIds.sorted())|"
            + underStrokes.map { "\($0.id):\($0.hlc)" }.joined(separator: ",")
        if sig == underLayersSig {
            faintInk.alpha = context.layers.overlayOpacity
            return
        }
        underLayersSig = sig
        for (view, role) in [(visibleInk, InkLayers.Role.visible), (faintInk, .overlay)] {
            let strokes = underStrokes.filter { InkLayers.role(InkLayers.layer(of: $0.data), in: context.layers) == role }
                .compactMap { StrokeCodec.stroke(id: $0.id, data: $0.data) }
            view.isHidden = strokes.isEmpty
            view.image = strokes.isEmpty ? nil : PKDrawing(strokes: strokes).picture(from: CGRect(origin: .zero, size: size), scale: scale)
            view.frame = CGRect(origin: .zero, size: size)
        }
        faintInk.alpha = context.layers.overlayOpacity
    }

    /// The notebook's layer view changed: the canvas takes the new active layer's ink.
    func layersChanged() {
        Task { try? await reload() }
    }

    private func track(_ stroke: PKStroke, id: String) {
        idsByKey[StrokeCodec.key(stroke), default: []].append(id)
        transforms[id] = stroke.transform
        colors[id] = stroke.ink.color.hex
    }

    // MARK: Canvas → store

    func canvasViewDidBeginUsingTool(_ canvasView: PKCanvasView) {
        penGesture = context.tool.kind == .pen || context.tool.kind == .highlighter
        context.inking.insert(ObjectIdentifier(canvasView))
    }

    func canvasViewDidEndUsingTool(_ canvasView: PKCanvasView) {
        context.inking.remove(ObjectIdentifier(canvasView))
        context.liftedAt = .now
        expandAfterLift()
        if layoutAfterLift {
            layoutAfterLift = false
            relayout()
        }
        // Provisional erases are settled before a held-back reload, which would otherwise take a
        // stroke PencilKit kept off the canvas to match the store.
        if !provisionalErased.isEmpty { scheduleEraseReconcile() }
        else {
            if turnWaits { turn(now: false) }
            if pendingRemote { Task { try? await reload() } }
        }
        // A move held back while the Pencil was down.
        placeCanvas()
        if mendWaits { lookOverTiles() }
    }

    func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) {
        guard !applying else { return }
        #if DEBUG
        PencilOutcomeRecorder.shared.drawingDidChange()
        LatencyProbe.shared.saved()
        #endif
        defer { penGesture = false }
        if penGesture || !writingKeys.isEmpty {
            let strokes = canvasView.drawing.strokes
            if appendWhileWriting(strokes) { return }
        }
        saveInk()
    }

    /// PencilKit can also report an undo, a replaced drawing or a repeated notification.
    /// Only an unchanged prefix followed by one fresh stroke is safe to queue as an insert.
    private func appendWhileWriting(_ strokes: [PKStroke]) -> Bool {
        guard !unsavedInk, provisionalErased.isEmpty,
              strokes.count == trackedStrokes.count || strokes.count == trackedStrokes.count + 1 else { return false }
        for (old, new) in zip(trackedStrokes, strokes) {
            if old as PKStrokeReference === new as PKStrokeReference { continue }
            guard StrokeCodec.key(old) == StrokeCodec.key(new), old.transform == new.transform,
                  old.ink.inkType == new.ink.inkType, old.ink.color == new.ink.color else { return false }
        }
        guard strokes.count > trackedStrokes.count, let stroke = strokes.last else { return true }
        let key = StrokeCodec.key(stroke)
        guard idsByKey[key] == nil, erased[key] == nil, writingKeys.insert(key).inserted else { return false }
        trackedStrokes = strokes
        inkWrites.append(stroke, preview: liveWatcher.ink?.previewID, notebook: context.notebookId,
                         section: section.id, device: context.database.device,
                         layer: context.layered ? context.layers.activeLayerId : nil,
                         opening: opening, save: context.save) { [weak self] in
            self?.finishWriting(wait: false)
        }
        if reserveWritingRoom(for: stroke) { relayout() }
        return true
    }

    /// A tool change, a reload, or closing the notebook needs the committed ids.
    /// Normal writing only takes completed inserts and never waits on SQLite.
    func finishWriting(wait: Bool = true) {
        guard !writingKeys.isEmpty else { return }
        var added = false
        for write in inkWrites.take(wait: wait) {
            let key = StrokeCodec.key(write.stroke)
            writingKeys.remove(key)
            guard let saved = write.saved else {
                pendingIds[key, default: []].append(write.id)
                inkSaveFailed()
                continue
            }
            let row = shown(saved) ?? saved
            track(write.stroke, id: row.id)
            entities[row.id] = row
            known[row.id] = row.hlc
            seenStrokes[row.id] = row.hlc
            added = true
            if write.preview == liveWatcher.ink?.previewID { liveWatcher.ink?.saved(row.id) }
        }
        if added {
            context.sync.requestSync()
            adoptIfAnnotated()
        }
        if pendingRemote, writingKeys.isEmpty, !wait, !unsavedInk, context.inking.isEmpty {
            Task { [weak self] in
                if self?.pendingRemote == true { try? await self?.reload() }
            }
        }
    }

    /// Writes the canvas's changes since the last save: new strokes, erases, undone erases, lasso
    /// moves and recolours. The tracking state moves on only once the store has them, so a failed
    /// save is retried whole (new strokes keeping their ids) by the next change or `retryUnsaved`.
    @discardableResult
    func saveInk() -> Bool {
        finishWriting()
        var unmatched = idsByKey
        var nextKeys: [StrokeCodec.Key: [String]] = [:]
        var nextTransforms = transforms, nextColors = colors, nextErased = erased
        var unusedPending = pendingIds
        var nextPending: [StrokeCodec.Key: [String]] = [:]
        var writes: [Entity] = []
        var drawn: String?
        // Erased, moved, recoloured or brought back: sent after the "Erase and move" delay, not the send delay.
        var edited = false
        let strokes = canvas.drawing.strokes
        for stroke in strokes {
            let key = StrokeCodec.key(stroke)
            if var ids = unmatched[key], !ids.isEmpty {
                let id = ids.removeFirst()
                unmatched[key] = ids
                nextKeys[key, default: []].append(id)
                // Saved erased as the eraser passed (eraserMoved), but PencilKit kept it.
                if entities[id] == nil, var back = nextErased[key], back.id == id {
                    nextErased[key] = nil
                    back.deleted = false
                    back.data = inkData(stroke)
                    writes.append(back)
                    edited = true
                }
                // Moved with the lasso (or recoloured): same path, new transform or ink.
                let color = stroke.ink.color.hex
                if nextTransforms[id] != stroke.transform || nextColors[id] != color, var e = entities[id] {
                    e.data = inkData(stroke)
                    writes.append(e)
                    edited = true
                }
                nextTransforms[id] = stroke.transform
                nextColors[id] = color
            } else if var restored = nextErased.removeValue(forKey: key) {
                // Undo of an erase: the same entity comes back.
                restored.deleted = false
                restored.data = inkData(stroke)
                writes.append(restored)
                edited = true
                nextKeys[key, default: []].append(restored.id)
                nextTransforms[restored.id] = stroke.transform
                nextColors[restored.id] = stroke.ink.color.hex
            } else {
                // A new stroke, or one whose save failed before: the same id again if so.
                var id = newId()
                if var ids = unusedPending[key], !ids.isEmpty {
                    id = ids.removeFirst()
                    unusedPending[key] = ids
                } else if penGesture {
                    reserveWritingRoom(for: stroke)
                }
                nextPending[key, default: []].append(id)
                let e = Entity(id: id, kind: .stroke, notebookId: context.notebookId, parentId: section.id,
                               data: inkData(stroke), hlc: "", deleted: false, dirty: true)
                writes.append(e)
                drawn = drawn ?? e.id
                nextKeys[key, default: []].append(e.id)
                nextTransforms[e.id] = stroke.transform
                nextColors[e.id] = stroke.ink.color.hex
            }
        }
        for (key, ids) in unmatched {
            for id in ids {
                guard var e = entities[id] else { continue }
                e.deleted = true
                writes.append(e)
                edited = true
                nextErased[key] = e
                nextTransforms[id] = nil
                nextColors[id] = nil
            }
        }
        let saved: [Entity]
        do {
            // Synchronous, so `known` matches before the store's observation reports this write.
            saved = writes.isEmpty ? [] : try save(writes)
        } catch {
            // Nothing moves on: the next change, or the scheduled retry, writes all of it again.
            pendingIds = nextPending
            inkSaveFailed()
            return false
        }
        idsByKey = nextKeys
        trackedStrokes = strokes
        transforms = nextTransforms
        colors = nextColors
        erased = nextErased
        pendingIds = [:]
        for e in saved {
            if e.deleted {
                entities[e.id] = nil
                known[e.id] = nil
            } else {
                entities[e.id] = e
                known[e.id] = e.hlc
            }
        }
        // The stroke the Pencil just drew, now stored: the live copy elsewhere waits for this one.
        if let drawn { liveWatcher.ink?.saved(drawn) }
        // PencilKit has said what it erased: what the eraser wrote ahead of it is settled now.
        provisionalErased.removeAll()
        if unsavedInk { inkSaved() }
        guard !writes.isEmpty else { return true }
        if edited { context.sync.requestEditSync() } else { context.sync.requestSync() }
        relayout()
        return true
    }

    private func inkSaveFailed() {
        unsavedInk = true
        showSaveWarning()
        inkRetry?.cancel()
        let delay = inkRetryDelay
        inkRetryDelay = min(inkRetryDelay * 2, 30)
        inkRetry = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(delay))
            guard let self, !Task.isCancelled, self.unsavedInk, !self.applying else { return }
            self.saveInk()
        }
    }

    private func inkSaved() {
        unsavedInk = false
        inkRetry?.cancel()
        inkRetry = nil
        inkRetryDelay = 1
        showSaveWarning()
        // Not from inside the save: whoever saved is about to go on with the page as it is.
        if turnWaits { Task { turn(now: false) } }
        if pendingRemote { Task { try? await reload() } }
    }

    /// The warning's Retry: unsaved ink, then a failed text box draft.
    func retryUnsaved() {
        if unsavedInk { saveInk() }
        if failedDraft != nil { retryDraft() }
        showSaveWarning()
    }

    private func showSaveWarning() {
        let show = unsavedInk || textSaveFailed
        guard show || !saveWarning.isHidden else { return }
        saveWarning.isHidden = !show
        guard show else { return }
        saveWarning.sizeToFit()
        saveWarning.frame.origin = CGPoint(x: bounds.width - saveWarning.bounds.width - 16, y: 16)
        bringSubviewToFront(saveWarning)
    }

    /// Saves the strokes the eraser passes over as erased straight away. PencilKit reports an erase
    /// only when the Pencil lifts, and other devices should see each stroke go as the eraser
    /// passes. The canvas's change at the lift still decides: a stroke it kept comes back, and one
    /// missed here is erased then.
    func eraserMoved(_ points: [CGPoint]?) {
        guard let points, !points.isEmpty, context.tool.kind == .eraser, !context.readOnly else {
            // The Pencil lifted or the touch was cancelled.
            if eraserAt != nil { scheduleEraseReconcile() }
            eraserAt = nil
            return
        }
        finishWriting()
        let r = max(CGFloat(context.tool.eraserSize) / 2, 1)
        // The path since the last call, in steps short enough not to jump over a stroke.
        var along: [CGPoint] = []
        var from = eraserAt ?? points[0]
        for p in points {
            let steps = max(1, Int((hypot(p.x - from.x, p.y - from.y) / r).rounded(.up)))
            for k in 1...steps {
                let t = CGFloat(k) / CGFloat(steps)
                along.append(CGPoint(x: from.x + (p.x - from.x) * t, y: from.y + (p.y - from.y) * t))
            }
            from = p
        }
        eraserAt = from
        let swept = along.reduce(CGRect.null) { $0.union(CGRect(origin: $1, size: .zero)) }.insetBy(dx: -r, dy: -r)

        var writes: [Entity] = []
        var keys: [String: StrokeCodec.Key] = [:]
        for stroke in canvas.drawing.strokes where stroke.renderBounds.intersects(swept) {
            let key = StrokeCodec.key(stroke)
            guard let id = idsByKey[key]?.first(where: { entities[$0] != nil }), var e = entities[id] else { continue }
            let touched = stroke.path.interpolatedPoints(by: .distance(max(r / 2, 2))).contains { pt in
                let q = pt.location.applying(stroke.transform)
                let reach = r + pt.size.width / 2
                let reachSq = reach * reach
                return along.contains {
                    let dx = $0.x - q.x
                    let dy = $0.y - q.y
                    return dx * dx + dy * dy <= reachSq
                }
            }
            guard touched else { continue }
            e.deleted = true
            writes.append(e)
            keys[e.id] = key
        }
        guard !writes.isEmpty else { return }
        do {
            for e in try save(writes) {
                entities[e.id] = nil
                known[e.id] = nil
                if let key = keys[e.id] {
                    erased[key] = e
                    provisionalErased[key] = e
                    #if DEBUG
                    PencilOutcomeRecorder.shared.provisionallyErased(e.id)
                    #endif
                }
            }
            context.sync.requestEditSync()
        } catch {
            // The lift's drawing change erases them instead.
        }
    }

    /// After the gesture, once PencilKit has had its turn to report a change (a normal erase), the
    /// strokes still erased only provisionally are checked against the canvas.
    private func scheduleEraseReconcile() {
        guard !provisionalErased.isEmpty else { return }
        reconcileTask?.cancel()
        #if DEBUG
        let delay = Self.eraseReconcileDelay
        #else
        let delay: Duration = .milliseconds(80)
        #endif
        reconcileTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self else { return }
            self.reconcileProvisionalErases()
            if self.turnWaits { self.turn(now: false) }
            if self.pendingRemote, self.context.inking.isEmpty { try? await self.reload() }
        }
    }

    /// Strokes the eraser saved as erased that PencilKit kept on the canvas come back in the store
    /// (as they look now). Ones a remote erase or the drawing change took care of are left alone.
    func reconcileProvisionalErases() {
        guard !provisionalErased.isEmpty else { return }
        let device = context.database.device
        var writes: [Entity] = []
        var restoredKeys: [StrokeCodec.Key] = []
        for stroke in canvas.drawing.strokes {
            let key = StrokeCodec.key(stroke)
            guard var back = provisionalErased[key], entities[back.id] == nil else { continue }
            back.deleted = false
            back.data = inkData(stroke)
            writes.append(back)
            restoredKeys.append(key)
        }
        provisionalErased.removeAll()
        guard !writes.isEmpty, let saved = try? save(writes) else { return }
        for (e, key) in zip(saved, restoredKeys) {
            entities[e.id] = e
            known[e.id] = e.hlc
            erased[key] = nil
        }
        context.sync.requestEditSync()
    }

    // MARK: Tools and selection

    /// Puts the current tool on the canvas: ink tools draw, the lasso and text tools take the
    /// Pencil away from PencilKit.
    func applyTool() {
        practiceView?.setTool(context.tool)
        if context.readOnly {
            canvas.drawingGestureRecognizer.isEnabled = false
            canvas.isUserInteractionEnabled = false
            textTap.isEnabled = false
            return
        }
        let tool = Tools.canvasTool(for: context.tool)
        if let tool { canvas.tool = tool }
        canvas.drawingGestureRecognizer.isEnabled = tool != nil && !context.pasting
        setTextMode(context.textMode)
        showSelection()
    }

    /// The dashed box when the selection is in this section.
    func showSelection() {
        guard let sel = context.selection, sel.sectionId == section.id, context.cropping == nil else {
            selectionView.isHidden = true
            return
        }
        // A fixed distance on screen whatever the zoom; NotebookViewController calls this again as it zooms.
        let pad = SelectionBoxView.padding / max(HandleView.screenScale(of: self), 0.01)
        selectionView.frame = sel.box.insetBy(dx: -pad, dy: -pad)
        selectionView.showsHandles = !sel.keys.isEmpty || !sel.images.isEmpty
        selectionView.setNeedsLayout()
        selectionView.isHidden = false
        bringSubviewToFront(selectionView)
    }

    /// Replaces the canvas's strokes. `save` writes the change (with the usual diff); without it
    /// the canvas only shows it, as during a drag.
    // MARK: Entity-level edits (the lasso, the Painter, paste; NotebookViewController.commit)

    /// The stored id of each stroke of `drawing`, matching by key the way the canvas was tracked
    /// (nil for a stroke never stored, such as a fresh copy).
    func strokeIds(_ drawing: PKDrawing) -> [String?] {
        finishWriting()
        var pool = idsByKey
        return drawing.strokes.map { stroke in
            let key = StrokeCodec.key(stroke)
            guard var ids = pool[key], !ids.isEmpty else { return nil }
            let id = ids.removeFirst()
            pool[key] = ids
            return entities[id] != nil ? id : nil
        }
    }

    /// The live stored row of a stroke.
    func storedStroke(_ id: String) -> Entity? { entities[id] }

    /// The rows an edit from `before` (what the canvas holds, as stored) to `after` writes: strokes
    /// gone are deleted, strokes changed get their new data, new strokes get new rows. Only those
    /// strokes: anything else in the section (another device's ink) is never touched.
    func strokeChanges(from before: PKDrawing, to after: PKDrawing) -> (before: [Entity], after: [(Entity, StrokeCodec.Key)]) {
        let device = context.database.device
        let beforeIds = strokeIds(before)
        var beforeById: [String: PKStroke] = [:]
        for (id, stroke) in zip(beforeIds, before.strokes) { if let id { beforeById[id] = stroke } }
        var pool: [StrokeCodec.Key: [String]] = [:]
        for (id, stroke) in zip(beforeIds, before.strokes) { if let id { pool[StrokeCodec.key(stroke), default: []].append(id) } }
        var old: [Entity] = [], new: [(Entity, StrokeCodec.Key)] = []
        var kept = Set<String>()
        for stroke in after.strokes {
            let key = StrokeCodec.key(stroke)
            if var ids = pool[key], !ids.isEmpty {
                let id = ids.removeFirst()
                pool[key] = ids
                kept.insert(id)
                guard let was = beforeById[id], let row = entities[id],
                      was.transform != stroke.transform || was.ink.color.hex != stroke.ink.color.hex || was.ink.inkType != stroke.ink.inkType else { continue }
                var next = row
                next.data = inkData(stroke)
                old.append(row)
                new.append((next, key))
            } else {
                let row = Entity(id: newId(), kind: .stroke, notebookId: context.notebookId, parentId: section.id,
                                 data: inkData(stroke), hlc: "", deleted: false, dirty: true)
                var gone = row
                gone.deleted = true
                old.append(gone)
                new.append((row, key))
            }
        }
        for (id, stroke) in zip(beforeIds, before.strokes) {
            guard let id, !kept.contains(id), let row = entities[id] else { continue }
            var gone = row
            gone.deleted = true
            old.append(row)
            new.append((gone, StrokeCodec.key(stroke)))
        }
        return (old, new)
    }

    /// Shows `drawing` and takes `saved` (each with its stroke's key) as what the store now holds
    /// for this section, so the next drawing change diffs against it. Rows that left the section
    /// (deleted, or moved to another) are forgotten here.
    func adopt(_ drawing: PKDrawing, saved: [(Entity, StrokeCodec.Key)]) {
        let drawing = Self.repaintable(drawing, over: canvas.drawing)
        applying = true
        canvas.drawing = drawing
        applying = false
        watchTiles()
        var claimed: [StrokeCodec.Key: [String]] = [:]
        for (e, key) in saved {
            if e.deleted || e.parentId != section.id {
                entities[e.id] = nil
                known[e.id] = nil
                transforms[e.id] = nil
                colors[e.id] = nil
            } else {
                entities[e.id] = e
                known[e.id] = e.hlc
                claimed[key, default: []].append(e.id)
            }
        }
        let savedIds = Set(saved.map(\.0.id))
        var pool = idsByKey.mapValues { $0.filter { !savedIds.contains($0) && entities[$0] != nil } }
        var next: [StrokeCodec.Key: [String]] = [:]
        for stroke in drawing.strokes {
            let key = StrokeCodec.key(stroke)
            let id: String?
            if var ids = claimed[key], !ids.isEmpty { id = ids.removeFirst(); claimed[key] = ids }
            else if var ids = pool[key], !ids.isEmpty { id = ids.removeFirst(); pool[key] = ids }
            else { id = nil }
            guard let id else { continue }
            next[key, default: []].append(id)
            transforms[id] = stroke.transform
            colors[id] = stroke.ink.color.hex
        }
        idsByKey = next
        trackedStrokes = drawing.strokes
        relayout()
    }

    /// `drawing` with each stroke that `shown` also holds, but moved, resized or recoloured, made
    /// anew. A PKStroke copy keeps the original's identity inside PencilKit, and the canvas
    /// repaints by that identity: given the same stroke with only a new transform or ink, it can
    /// keep painting it as it was, so a lasso move showed only after the notebook was reopened.
    /// A stroke made anew (same path and seed, so the same StrokeCodec key) is painted afresh.
    static func repaintable(_ drawing: PKDrawing, over shown: PKDrawing) -> PKDrawing {
        var before: [StrokeCodec.Key: [PKStroke]] = [:]
        for s in shown.strokes { before[StrokeCodec.key(s), default: []].append(s) }
        var changed = false
        let strokes = drawing.strokes.map { s -> PKStroke in
            let key = StrokeCodec.key(s)
            guard var olds = before[key], !olds.isEmpty else { return s }
            let old = olds.removeFirst()
            before[key] = olds
            guard old.transform != s.transform || old.ink.color.hex != s.ink.color.hex || old.ink.inkType != s.ink.inkType else { return s }
            changed = true
            return PKStroke(ink: s.ink, path: s.path, transform: s.transform, mask: s.mask, randomSeed: s.randomSeed)
        }
        return changed ? PKDrawing(strokes: strokes) : drawing
    }

    /// Reads this section's strokes from the store again (after an undo wrote them).
    func reloadStrokes() async {
        try? await reload()
    }

    func setDrawing(_ drawing: PKDrawing, save: Bool) {
        let drawing = Self.repaintable(drawing, over: canvas.drawing)
        applying = true
        canvas.drawing = drawing
        applying = false
        watchTiles()
        if save { canvasViewDrawingDidChange(canvas) }
    }

    /// Its ink and layout are on it.
    var isSettled: Bool { strokesLoaded && blocksSettled && pdfSettled && imagesLoaded }

    /// Waits (up to `timeout`) for the ink, blocks and PDF page, for drawing off screen.
    func settle(timeout: TimeInterval = 5) async {
        renderPDF(zoom: 1, displayScale: 2)
        let end = Date.now.addingTimeInterval(timeout)
        while Date.now < end, !isSettled {
            try? await Task.sleep(for: .milliseconds(50))
        }
        // A picture of the page has its words, if its layout still isn't here.
        if let skeleton, !isOnScreen { showWords(skeleton.revision) }
    }

    /// Round outwards at the requested resolution, before drawing. A screen-sized crop shouldn't
    /// require encoding and decoding a 16,384-pixel-tall lesson just to discard most of it.
    func promptPicture(scale requested: CGFloat, area: CGRect?) throws -> PromptSender.Picture {
        let region = (area ?? bounds).intersection(bounds)
        guard !region.isEmpty else { throw PromptSender.Failure.bundle("The page moved. Ask again from the part you want to send.") }
        let scale = AskSelection.scale(for: region.size, asked: requested)
        for factor in [scale, scale / 2] {
            let pixels = region.applying(CGAffineTransform(scaleX: factor, y: factor)).integral
            let shown = pixels.applying(CGAffineTransform(scaleX: 1 / factor, y: 1 / factor))
            let picture: PromptSender.Picture? = autoreleasepool {
                let image = snapshot(scale: factor, area: shown)
                guard let cg = image.cgImage, !Self.isBlack(cg), let png = image.pngData() else { return nil }
                return (png, cg.width, cg.height)
            }
            if let picture { return picture }
        }
        throw PromptSender.Failure.bundle("The page picture came out black. Nothing was sent. Try a smaller selection.")
    }

    /// A failed render can still be a valid PNG. Check the composite before sending it.
    private static func isBlack(_ image: CGImage) -> Bool {
        var pixels = [UInt8](repeating: 0, count: 32 * 32)
        pixels.withUnsafeMutableBytes { bytes in
            let ctx = CGContext(data: bytes.baseAddress, width: 32, height: 32, bitsPerComponent: 8,
                                bytesPerRow: 32, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue)
            ctx?.interpolationQuality = .high
            ctx?.draw(image, in: CGRect(x: 0, y: 0, width: 32, height: 32))
        }
        return !pixels.contains { $0 != 0 }
    }

    /// The section as shown (paper, PDF, blocks, text boxes and ink, no selection box) at `scale`
    /// pixels per page unit, or only the part in `area`. Composed from its parts so it works off
    /// screen too.
    func snapshot(scale: CGFloat, area: CGRect? = nil) -> UIImage {
        let shown = area ?? CGRect(origin: .zero, size: bounds.size)
        let format = UIGraphicsImageRendererFormat()
        format.scale = scale
        format.opaque = true
        format.preferredRange = .standard
        return UIGraphicsImageRenderer(size: shown.size, format: format).image { ctx in
            let cg = ctx.cgContext
            cg.translateBy(x: -shown.minX, y: -shown.minY)
            UIColor.white.setFill()
            ctx.fill(shown)
            // Use the lesson PDF directly in its place in the stack. Screen tiles and their
            // masked underlay are transient, and neither belongs in an exported picture.
            for view in subviews where !view.isHidden && view !== canvas && view !== selectionView && view !== skeleton && view.frame.intersects(shown) {
                cg.saveGState()
                cg.translateBy(x: view.frame.minX, y: view.frame.minY)
                if let page = view as? ArtifactView { page.drawPage(in: cg) }
                else { view.layer.render(in: cg) }
                cg.restoreGState()
            }
            canvas.drawing.draw(shown, scale: scale)
        }
    }

    // MARK: Pictures

    /// Where a picture sits on the page.
    /// A quiet outline round a capture that just arrived, gone after a few seconds (P-46). Only its
    /// opacity changes; nothing on the page moves.
    private func markArrival(_ id: String, photo: Bool) {
        guard let e = (images + textboxes).first(where: { $0.id == id }) else { return }
        var r = Self.frame(ofImage: e)
        if r.height == 0 { r.size.height = 44 }
        let ring = CAShapeLayer()
        ring.path = UIBezierPath(roundedRect: r.insetBy(dx: -6, dy: -6), cornerRadius: 8).cgPath
        ring.fillColor = UIColor.clear.cgColor
        ring.strokeColor = UIColor(hex: "#4f46e5")!.cgColor
        ring.lineWidth = 2
        imageLayer.layer.addSublayer(ring)
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) {
            CATransaction.begin()
            CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
            let fade = CABasicAnimation(keyPath: "opacity")
            fade.fromValue = 1
            fade.toValue = 0
            fade.duration = 0.4
            ring.opacity = 0
            ring.add(fade, forKey: "fade")
            CATransaction.commit()
        }
        context.onCaptureLanded?(section.id, photo)
    }

    static func frame(ofImage e: Entity) -> CGRect {
        CGRect(x: e.data["x"]?.double ?? 0, y: e.data["y"]?.double ?? 0, width: e.data["w"]?.double ?? 0, height: e.data["h"]?.double ?? 0)
    }

    /// Decoded pictures by src, shared by every section (a duplicate decodes once).
    private static let decoded = NSCache<NSString, UIImage>()

    static func image(src: String) -> UIImage? {
        if let hit = decoded.object(forKey: src as NSString) { return hit }
        guard let comma = src.firstIndex(of: ","), src.hasPrefix("data:image/"),
              let data = Data(base64Encoded: String(src[src.index(after: comma)...])), let image = UIImage(data: data) else { return nil }
        decoded.setObject(image, forKey: src as NSString)
        return image
    }

    /// Shows image rows just written here (as they're kept) before the store reports them: added, moved
    /// in, moved out or deleted.
    func mergeImages(_ rows: [Entity]) {
        for r in rows {
            keptImages.removeAll { $0.id == r.id }
            if FoldRow.isOn(r.parentId, section: section.id) && !r.deleted { keptImages.append(r) }
        }
        images = keptImages.compactMap(shown)
        layoutImages()
    }

    private func layoutImages() {
        let live = Set(images.map(\.id))
        for (id, v) in imageViews where !live.contains(id) {
            v.removeFromSuperview()
            imageViews[id] = nil
            shownSrc[id] = nil
        }
        for e in images {
            let v = imageViews[e.id] ?? {
                let v = UIImageView()
                v.contentMode = .scaleToFill
                imageLayer.addSubview(v)
                imageViews[e.id] = v
                return v
            }()
            let src = e.data["src"]?.string ?? ""
            if shownSrc[e.id] != src.hashValue {
                v.image = Self.image(src: src)
                shownSrc[e.id] = src.hashValue
            }
            v.frame = Self.frame(ofImage: e)
            v.isHidden = hiddenImages.contains(e.id)
        }
        relayout()
    }

    // MARK: Text boxes

    /// Text boxes sit above the canvas but take touches only with the text tool, when the canvas
    /// takes none; the canvas's own input is off then, so the Pencil can't draw by mistake.
    func setTextMode(_ on: Bool) {
        canvas.isUserInteractionEnabled = !on && !context.readOnly
        textTap.isEnabled = on
        textViews.forEach { $0.interactive = on }
        if !on { editor?.resignFirstResponder() }
    }

    private func layoutTextboxes() {
        var old = Dictionary(uniqueKeysWithValues: textViews.map { ($0.box.id, $0) })
        textViews = textboxes.map { box in
            let view = old.removeValue(forKey: box.id) ?? makeTextView(box)
            if view.box != box { view.update(box) }
            // The open editor stands in for its box.
            view.isHidden = editor?.box.id == box.id
            return view
        }
        old.values.forEach { $0.removeFromSuperview() }
        relayout()
    }

    /// Taps on a box or the editor are theirs; only taps on the paper add a box.
    override func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
        if g === actionTap { return action(at: g.location(in: self)) != nil }
        // A tap on a page control opens it, never a text box under it.
        if g === textTap, action(at: g.location(in: self)) != nil { return false }
        return super.gestureRecognizerShouldBegin(g)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        if PracticeContainer.owns(touch.view) { return false }
        if gestureRecognizer === spacingPan || gestureRecognizer === spacingFit {
            guard let d = divider(at: touch.location(in: self)), context.inking.isEmpty else { return false }
            if gestureRecognizer === spacingPan { draggingSpace = d }
            return true
        }
        if touch.type == .direct && divider(at: touch.location(in: self)) != nil { return false }
        return !(touch.view is TextBoxView || touch.view?.superview is TextBoxView || touch.view is TextBoxEditor)
    }

    private func makeTextView(_ box: Entity) -> TextBoxView {
        let view = TextBoxView(box: box)
        view.interactive = context.textMode
        let id = box.id
        view.onEdit = { [weak self] in self?.editText(id) }
        view.onMove = { [weak self] dx, dy in self?.saveText(id) { TextBoxes.moved($0, dx: dx, dy: dy) } }
        view.onResize = { [weak self] w in self?.saveText(id) { TextBoxes.resized($0, width: w) } }
        view.onDelete = { [weak self] in self?.deleteText(id) }
        insertOverInk(view)
        return view
    }

    /// The text tool's tap on empty paper: a new box there, opened for typing (onTextCreate).
    @objc private func addTextBox(_ g: UITapGestureRecognizer) {
        guard editor == nil else {
            editor?.resignFirstResponder()
            return
        }
        let p = g.location(in: self)
        let box = Entity(id: newId(), kind: .textbox, notebookId: context.notebookId, parentId: section.id,
                         data: TextBoxes.newData(x: p.x.rounded(), y: p.y.rounded()), hlc: "", deleted: false, dirty: true)
        guard let saved = try? context.save([stored(box)]).first else {
            // Nothing typed yet, so nothing is lost; say so, and the next tap tries again.
            flashTextFailure()
            return
        }
        logText("text_create", data: ["id": .string(saved.id)])
        context.sync.requestEditSync()
        keep(saved)
        editText(saved.id)
    }

    /// The open text box editor, if any (tests).
    var openEditor: TextBoxEditor? { editor }

    func editText(_ id: String) {
        // Tapping another box while editing saves the open one first.
        editor?.resignFirstResponder()
        guard editor == nil, let box = textboxes.first(where: { $0.id == id }) else { return }
        let editor = TextBoxEditor(box: box)
        editor.onDone = { [weak self, weak editor] text in
            guard let self, let editor else { return }
            if self.finishEdit(box.id, text: text) {
                self.closeEditor(editor)
            } else {
                // The draft stays exactly as typed, with Retry and Discard, until it's stored.
                self.draftFailed(editor)
            }
        }
        self.editor = editor
        addSubview(editor)
        layoutTextboxes()
        editor.becomeFirstResponder()
    }

    private func closeEditor(_ editor: TextBoxEditor) {
        editor.removeFromSuperview()
        if self.editor === editor { self.editor = nil }
        failedDraft?.removeFromSuperview()
        failedDraft = nil
        showSaveWarning()
        layoutTextboxes()
        if turnWaits { Task { turn(now: false) } }
    }

    private var textSaveFailed: Bool { failedDraft != nil || textFailureShown }
    private var textFailureShown = false

    private func flashTextFailure() {
        textFailureShown = true
        showSaveWarning()
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .seconds(4))
            self?.textFailureShown = false
            self?.showSaveWarning()
        }
    }

    private func draftFailed(_ editor: TextBoxEditor) {
        editor.reopen()
        editor.layer.borderColor = UIColor.systemRed.cgColor
        if failedDraft == nil {
            let bar = UIStackView()
            bar.axis = .horizontal
            bar.spacing = 8
            let label = UILabel()
            label.text = "Not saved"
            label.textColor = .systemRed
            label.font = .preferredFont(forTextStyle: .footnote)
            var retry = UIButton.Configuration.filled()
            retry.title = "Retry"
            retry.baseBackgroundColor = .systemRed
            var discard = UIButton.Configuration.bordered()
            discard.title = "Discard"
            bar.addArrangedSubview(label)
            bar.addArrangedSubview(UIButton(configuration: retry, primaryAction: UIAction { [weak self] _ in self?.retryDraft() }))
            bar.addArrangedSubview(UIButton(configuration: discard, primaryAction: UIAction { [weak self] _ in self?.discardDraft() }))
            bar.accessibilityIdentifier = "textbox-save-failed"
            addSubview(bar)
            failedDraft = bar
        }
        if let bar = failedDraft {
            bar.frame.size = bar.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
            bar.frame.origin = CGPoint(x: editor.frame.minX, y: editor.frame.maxY + 6)
        }
        showSaveWarning()
    }

    /// Saves the failed draft again, against the newest copy of its box.
    func retryDraft() {
        guard let editor, failedDraft != nil else { return }
        if finishEdit(editor.box.id, text: editor.text) { closeEditor(editor) } else { draftFailed(editor) }
    }

    func discardDraft() {
        guard let editor else { return }
        closeEditor(editor)
    }

    /// Saves the edit against the newest copy of the box, so a move from another device survives.
    /// False if it couldn't be stored (nothing is logged then).
    func finishEdit(_ id: String, text: String) -> Bool {
        guard let box = textboxes.first(where: { $0.id == id }) else { return true }
        let next = TextBoxes.edited(box, text: text)
        guard next.deleted || next.data != box.data else { return true }
        guard write(next) else { return false }
        if next.deleted { logText("text_delete", data: ["id": .string(id)]) }
        else { logText("text_edit", data: ["id": .string(id), "length": .int(Int64(text.count))]) }
        return true
    }

    private func saveText(_ id: String, _ change: (JSONValue) -> JSONValue) {
        guard var box = textboxes.first(where: { $0.id == id }) else { return }
        box.data = change(box.data)
        if !write(box) { flashTextFailure() }
    }

    private func deleteText(_ id: String) {
        guard var box = textboxes.first(where: { $0.id == id }) else { return }
        box.deleted = true
        guard write(box) else { return flashTextFailure() }
        logText("text_delete", data: ["id": .string(id)])
    }

    /// Writes a box and shows it at once, ahead of the store's observation. False if the store
    /// refused it; the box shows as it was.
    @discardableResult
    private func write(_ box: Entity) -> Bool {
        guard let saved = try? context.save([stored(box)]).first else {
            layoutTextboxes()
            return false
        }
        context.sync.requestEditSync()
        keep(saved)
        return true
    }

    /// Takes a box as the store has it now, and shows it.
    private func keep(_ saved: Entity) {
        if saved.deleted { keptBoxes.removeAll { $0.id == saved.id } }
        else if let i = keptBoxes.firstIndex(where: { $0.id == saved.id }) { keptBoxes[i] = saved }
        else { keptBoxes.append(saved) }
        textboxes = keptBoxes.compactMap(shown)
        layoutTextboxes()
    }

    private func logText(_ type: String, data: [String: JSONValue]) {
        try? context.database.log(PadEvent(id: newId(), notebookId: context.notebookId, sectionId: section.id, type: type,
                                           t: Int64(Date.now.timeIntervalSince1970 * 1000), device: context.database.device,
                                           data: .object(data), synced: false))
    }
}

/// A page's paper (src/lib/paper.ts, Paper.swift): its colour, the pattern as a tiled fill, and any
/// whole-page rules (a margin, a Cornell summary line).
final class PaperView: UIView {
    private(set) var writingLineHeight: CGFloat = 36
    var template = "plain" {
        didSet { if template != oldValue { updatePattern() } }
    }
    /// `paperColor`; nil: white.
    var color: String? {
        didSet { if color != oldValue { backgroundColor = Paper.paperColor(color) } }
    }
    /// `lineWeight`; nil: normal.
    var weight: String? {
        didSet { if weight != oldValue { updatePattern() } }
    }
    private let pattern = UIView()
    private var decorViews: [UIView] = []

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        isUserInteractionEnabled = false
        backgroundColor = Paper.paperColor(nil)
        addSubview(pattern)
        updatePattern()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    override func layoutSubviews() {
        super.layoutSubviews()
        // A pattern tiles from its view's origin, so shift the view by CSS's background-position
        // (less one period, to cover the top-left edge).
        let tile = Paper.pattern(template).tile
        let period = tile?.size ?? CGSize(width: 28, height: 28), offset = tile?.offset ?? .zero
        pattern.frame = CGRect(x: offset.x - period.width, y: offset.y - period.height,
                               width: bounds.width + 2 * period.width, height: bounds.height + 2 * period.height)
        for (view, decor) in zip(decorViews, Paper.pattern(template).decor) {
            switch decor {
            case let .vline(x, width, _):
                view.frame = CGRect(x: x ?? (bounds.width - width) / 2, y: 0, width: width, height: bounds.height)
            case let .hlineBottom(fromBottom, width, _):
                view.frame = CGRect(x: 0, y: bounds.height - fromBottom, width: bounds.width, height: width)
            }
        }
    }

    private func updatePattern() {
        pattern.backgroundColor = Paper.patternColor(template, weight: weight) ?? .clear
        let spec = Paper.pattern(template)
        // A graph tile spans five rows. Use standard ruling for blank paper and grouped guides.
        writingLineHeight = switch template {
        case "graph": 20
        case "music", "handwriting": 36
        default: spec.tile?.size.height ?? 36
        }
        decorViews.forEach { $0.removeFromSuperview() }
        decorViews = spec.decor.map { decor in
            let v = UIView()
            switch decor {
            case let .vline(_, _, role), let .hlineBottom(_, _, role): v.backgroundColor = Paper.lineColor(role, weight: weight)
            }
            addSubview(v)
            return v
        }
        setNeedsLayout()
    }
}
