import UIKit

/// The page on screen, for the dial's Page ring: its name there, and what can be done with it.
struct PageStatus: Equatable {
    var title = "Page"
    var canMoveUp = false
    var canMoveDown = false
    /// The notebook's only page stays.
    var canDelete = false
    /// It's a PDF's page, which can have material.
    var hasPDF = false
    /// Something was copied, here or in another app.
    var canPaste = false
}

/// What the notebook gives the controls: its tool, history, prompts and page actions.
@MainActor
struct ControlsActions {
    var tool: () -> ToolState
    var setTool: (ToolState) -> Void
    var undo: () -> Void
    var redo: () -> Void
    var canUndo: () -> Bool
    var canRedo: () -> Bool
    var prompts: () -> [ChatPrompt]
    /// A prompt picked from the dial or a gesture (not the lasso's Ask AI).
    var sendPrompt: (ChatPrompt) -> Void
    var close: () -> Void
    /// The Contents popover: this notebook's contents, recent notebooks, the library and cards.
    var contents: () -> Void
    /// Why edits aren't reaching the server, or nil while they are.
    var syncTrouble: () -> String?
    /// A blank page after this one.
    var newPage: () -> Void
    var page: () -> PageStatus
    var doPage: (PageAction) -> Void
    var layersMenu: () -> UIMenu
    /// How much a section prompt sends.
    var sectionSpan: () -> SectionSpan
    var setSectionSpan: (SectionSpan) -> Void
    /// The dial's lasso item: switches the held finger's lasso shape, keeping the Pencil's tool.
    var switchLassoShape: () -> Void
    /// The dial's Dialogue: turn dialogue mode on or off, or cut the AI off while it speaks.
    var pressDialogue: () -> Void
}

/// Everything that floats over the page: the one tool circle and the dial it grows into (Dial.swift),
/// the gestures' fans, the hold ring, gesture notes, and the lasso's loop, lens and circle. Touches
/// that miss a control fall through to the page.
@MainActor
final class ControlsOverlay: UIView {
    let actions: ControlsActions
    private(set) var rail: RailLayout

    let toolCircle = PressView()
    let dialPress = DialPress()
    private(set) var dialView: DialView?
    /// More's ring shows what Page opens into.
    private var pageOpen = false
    /// Dialogue mode's state (src/lib/dialogue.ts), which the circle wears as a ring: on, and the phase.
    private var dialogue: (on: Bool, phase: String) = (false, "off")
    private let toolIcon = UIImageView()
    weak var locator: ReaderBar? { didSet { note.locator = locator } }
    private let inkSample = CAShapeLayer()
    private var fanViews: [ObjectIdentifier: RadialFanView] = [:]
    let holdRing = HoldRingView()
    let note = NoteView()
    let loop = CAShapeLayer()
    var lens: LassoLensView?
    var lassoCircle: LassoCircleView?
    /// A sticky fan's press handler, to close it on a press elsewhere.
    private var stickyOwners: [FanPress] = []

    init(actions: ControlsActions, rail: RailLayout) {
        self.actions = actions
        self.rail = rail
        super.init(frame: .zero)
        overrideUserInterfaceStyle = .light

        loop.strokeColor = UIColor(hex: "#3b82f6")!.cgColor
        loop.fillColor = UIColor(hex: "#3b82f6")!.withAlphaComponent(0.06).cgColor
        loop.lineWidth = 1.5
        loop.lineDashPattern = [6, 4]
        layer.addSublayer(loop)

        let d = rail.diameter(.tools), v = toolCircle
        v.bounds = CGRect(x: 0, y: 0, width: d, height: d)
        v.layer.cornerRadius = d / 2
        v.backgroundColor = UIColor.white.withAlphaComponent(0.92)
        v.layer.shadowColor = UIColor.black.cgColor
        v.layer.shadowOpacity = 0.16
        v.layer.shadowRadius = 10
        v.layer.shadowOffset = CGSize(width: 0, height: 4)
        // A shadow with no path is drawn from the layer's alpha in an offscreen pass, every
        // frame the page under it moves; with one it isn't (iPhone hitches, plan 13.2).
        v.layer.shadowPath = UIBezierPath(ovalIn: v.bounds).cgPath
        v.space = self
        v.isAccessibilityElement = true
        v.accessibilityTraits = .button
        addSubview(v)
        toolIcon.contentMode = .center
        toolCircle.addSubview(toolIcon)
        inkSample.fillColor = nil
        inkSample.lineCap = .round
        toolCircle.layer.addSublayer(inkSample)

        toolCircle.press = dialPress
        dialPress.open = { [weak self] in
            guard let self else { return nil }
            return (ToolCircleSwipe.colors ? self.colorDial() : nil) ?? self.dial(shown: nil, sticky: false)
        }
        dialPress.onTap = { [weak self] in
            guard let self else { return }
            // While the AI speaks the circle is its stop button: that can't wait for a second tap.
            if self.speaking { return self.actions.pressDialogue() }
            self.openDial()
        }
        dialPress.onStay = { [weak self] in self?.openDial() }
        dialPress.onPick = { [weak self] item, option in self?.picked(option ?? item, in: option == nil ? nil : item) }
        dialPress.present = { [weak self] d in self?.show(d) }

        holdRing.isHidden = true
        addSubview(holdRing)
        addSubview(note)

        refreshTool()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    // MARK: Layout

    func setRail(_ next: RailLayout) {
        let resized = next.size != rail.size
        rail = next
        if resized {
            // Sizes only change in the web settings; rebuild the circles' look on the next launch.
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        // A dial laid out for another window size is in the wrong place: it closes.
        if let d = dialPress.dial, d.viewport != bounds.size { dialPress.close() }
        placeCircle()
        locator?.place(in: bounds.inset(by: safeAreaInsets), avoiding: toolCircle.frame)
    }

    /// Docked at an edge, by default the middle of the left one, or where it was put (its centre as
    /// fractions of the window).
    private func placeCircle() {
        // An open dial may have slid it along the edge.
        guard dialPress.dial == nil else { return }
        toolCircle.center = home
    }

    private var home: CGPoint {
        if let at = rail.free[.tools] { return CGPoint(x: at.x * bounds.width, y: at.y * bounds.height) }
        let inset = safeAreaInsets, pad: CGFloat = 12, r = rail.diameter(.tools) / 2
        if rail.dock == .bottom {
            let x: CGFloat = switch rail.align {
            case .start: inset.left + pad + r
            case .center: bounds.width / 2
            case .end: bounds.width - inset.right - pad - r
            }
            return CGPoint(x: x, y: bounds.height - inset.bottom - pad - r)
        }
        let y: CGFloat = switch rail.align {
        case .start: inset.top + pad + 8 + r
        case .center: bounds.height / 2
        case .end: bounds.height - inset.bottom - pad - r
        }
        return CGPoint(x: rail.dock == .left ? inset.left + pad + r : bounds.width - inset.right - pad - r, y: y)
    }

    /// The circle's face: the current tool and its colour, ringed by what dialogue mode is doing.
    /// While the AI speaks it is a stop button.
    func refreshTool() {
        let tool = actions.tool()
        let d = rail.diameter(.tools)
        let symbol = speaking ? "stop.fill" : tool.kind == .lasso ? LassoShape.symbol : tool.kind.symbol
        let sample = rail.showsColors && !tool.colors.isEmpty && !speaking
        let size = (d * 0.45).rounded()
        let glyph = speaking || symbol != tool.kind.symbol ? nil : UIImage(named: "Notebook" + tool.kind.label)
        toolIcon.image = glyph ?? UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: d * 0.38, weight: .medium))
        toolIcon.tintColor = UIColor(hex: speaking ? "#4f46e5" : "#1e293b")
        toolIcon.contentMode = .scaleAspectFit
        toolIcon.frame = CGRect(x: (d - size) / 2, y: (d - size) / 2 - (sample ? d * 0.08 : 0), width: size, height: size)
        inkSample.isHidden = !sample
        if sample {
            let curve = UIBezierPath()
            curve.move(to: CGPoint(x: d * 0.29, y: d * 0.77))
            curve.addCurve(to: CGPoint(x: d * 0.71, y: d * 0.73),
                           controlPoint1: CGPoint(x: d * 0.46, y: d * 0.61),
                           controlPoint2: CGPoint(x: d * 0.5, y: d * 0.88))
            inkSample.path = curve.cgPath
            inkSample.strokeColor = UIColor(hex: tool.color)?.cgColor
            inkSample.lineWidth = tool.kind == .highlighter ? d * CGFloat(tool.size) / 230 : CGFloat(tool.size)
        }
        let talking = dialogue.on ? "Dialogue \(dialogue.phase). " : ""
        toolCircle.accessibilityLabel = speaking ? "Interrupt the AI" : "Tools: \(tool.kind.label). \(talking)Tap to open"
        toolCircle.accessibilityHint = "Hold and drag to pick a tool, a colour or a prompt in one move"
        let ring: (String, CGFloat) = switch dialogue.on ? dialogue.phase : "off" {
        case "listening": ("#6366f1", 2)
        case "hearing": ("#10b981", 4)
        case "thinking": ("#f59e0b", 2)
        case "speaking": ("#8b5cf6", 4)
        default: ("#e2e8f0", 1)
        }
        toolCircle.layer.borderColor = UIColor(hex: ring.0)!.cgColor
        toolCircle.layer.borderWidth = ring.1
        refreshDial()
    }

    // MARK: The dial

    private var speaking: Bool { dialogue.on && dialogue.phase == "speaking" }

    /// The first ring: the tools, then the AI, then the rest, each with its second ring.
    func dialItems() -> [DialItem] {
        let tool = actions.tool()
        // The lasso item is a switch: it shows the finger lasso's shape and each pick flips it. It's
        // never the Pencil's tool, so it has no second ring.
        var items = rail.tools.map { kind in
            kind == .lasso
                ? DialItem(action: .tool(kind), label: LassoShape.rectangle ? "Rectangle lasso" : "Freehand lasso", symbol: LassoShape.symbol)
                : DialItem(action: .tool(kind), label: kind.label, symbol: kind.symbol, current: kind == tool.kind, options: strokeOptions(kind, tool))
        }
        if rail.showsPrompts {
            items.append(DialItem(action: .ask, label: "Ask AI", symbol: "bubble.left", startsGroup: true,
                                  options: actions.prompts().map { DialItem(action: .prompt($0.id), label: $0.label, symbol: $0.symbol, named: true) },
                                  header: "Sends: \(actions.sectionSpan().label)"))
        }
        if rail.showsDialogue {
            items.append(DialItem(action: .dialogue, label: dialogue.on ? "End dialogue" : "Dialogue", symbol: "waveform", current: dialogue.on, startsGroup: !rail.showsPrompts))
        }
        let page = pageOpen ? actions.page() : nil
        items.append(DialItem(action: .more, label: "More", title: page?.title, symbol: "ellipsis", startsGroup: true,
                              options: page.map(pageItems) ?? moreItems(), header: actions.syncTrouble()))
        return items
    }

    /// More's ring, from the far end to the one nearest More: leaving the notebook is the furthest,
    /// what's wanted while writing the nearest, and each keeps its place.
    private func moreItems() -> [DialItem] {
        var places = [DialItem(action: .library, label: "Library", symbol: "books.vertical", named: true)]
        // Contents is on the page locator. An exam's clock takes the locator's place, so it's here then.
        if locator?.isHidden == true { places.append(DialItem(action: .contents, label: "Contents", symbol: "list.bullet", named: true)) }
        return DialItem.grouped([places, [
            DialItem(action: .page, label: "Page", symbol: "rectangle.stack", named: true),
            DialItem(action: .newPage, label: "New page", symbol: "plus.rectangle.portrait", named: true),
        ], [
            DialItem(action: .redo, label: "Redo", symbol: "arrow.uturn.forward", enabled: actions.canRedo(), named: true),
            DialItem(action: .undo, label: "Undo", symbol: "arrow.uturn.backward", enabled: actions.canUndo(), named: true),
        ]])
    }

    /// Page's ring, in More's place: only what applies to this page, with Delete the furthest and
    /// the moves, which repeat, the nearest. A second tap where Page was lands on something that
    /// only opens.
    private func pageItems(_ page: PageStatus) -> [DialItem] {
        func item(_ action: PageAction, _ label: String, _ symbol: String, spoken: String? = nil, enabled: Bool = true) -> DialItem {
            DialItem(action: .pageAction(action), label: label, spoken: spoken, symbol: symbol, enabled: enabled, named: true)
        }
        var about = [item(.paper, "Paper", "doc.plaintext"), item(.layers, "Layers", "square.3.layers.3d", spoken: "Handwriting layers"),
                     item(.history, "History", "clock.arrow.circlepath", spoken: "Page history")]
        if page.hasPDF { about.append(item(.material, "Material", "text.book.closed")) }
        if page.canPaste { about.append(item(.paste, "Paste", "doc.on.clipboard")) }
        let moves = [item(.moveUp, "Move up", "arrow.up", spoken: "Move page up", enabled: page.canMoveUp),
                     item(.moveDown, "Move down", "arrow.down", spoken: "Move page down", enabled: page.canMoveDown)]
        return DialItem.grouped([
            page.canDelete ? [item(.delete, "Delete", "trash", spoken: "Delete page")] : [],
            about, page.canMoveUp || page.canMoveDown ? moves : [],
        ])
    }

    /// A tool's own colours and sizes, with the ones it would write with marked.
    private func strokeOptions(_ kind: ToolKind, _ tool: ToolState) -> [DialItem] {
        var t = tool
        t.kind = kind
        let colors = rail.showsColors ? t.colors.map { c in
            DialItem(action: .color(c), label: ToolState.colorNames[c] ?? c, color: c, current: c == t.color)
        } : []
        let names = ["Thin", "Medium", "Thick"]
        let sizes = rail.showsSizes ? t.sizes.enumerated().map { i, s in
            DialItem(action: .size(s), label: names.indices.contains(i) ? names[i] : "Size \(i + 1)", dot: CGFloat(5 + i * 5), current: s == t.size,
                     startsGroup: i == 0 && !colors.isEmpty)
        } : []
        return colors + sizes
    }

    private func dial(shown action: DialAction?, sticky: Bool) -> DialState {
        let items = dialItems()
        let shown = action.flatMap { a in items.firstIndex { $0.action == a } } ?? -1
        return DialState(items: items, home: home, viewport: bounds.size, shown: shown, sticky: sticky)
    }

    /// The current tool's colours alone on the first ring, for a circle set to swipe colours; nil
    /// when it has none.
    private func colorDial() -> DialState? {
        let tool = actions.tool()
        let colors = strokeOptions(tool.kind, tool).filter { $0.color != nil }
        return colors.isEmpty ? nil : DialState(items: colors, home: home, viewport: bounds.size, sticky: false)
    }

    /// Opens the dial to be tapped, at `action`'s second ring (the current tool's when nil). With
    /// `page`, More's ring is what Page opens into.
    func openDial(_ action: DialAction? = nil, page: Bool = false) {
        pageOpen = page
        dialPress.setDial(dial(shown: action ?? .tool(actions.tool().kind), sticky: true))
        UIAccessibility.post(notification: .layoutChanged, argument: dialView)
    }

    func closeDial() { dialPress.close() }

    /// The open dial after its tool, history, prompts, dialogue or page changed.
    func refreshDial() {
        guard let d = dialPress.dial, d.sticky else { return }
        let shown = d.items.indices.contains(d.shown) ? d.items[d.shown].action : nil
        let next = dial(shown: shown, sticky: true)
        if next != d { dialPress.setDial(next) }
    }

    private func show(_ d: DialState?) {
        guard let d else {
            dialView?.shrink()
            dialView = nil
            pageOpen = false
            slideCircle(to: home)
            return
        }
        if let v = dialView, v.state.items.map(\.action) == d.items.map(\.action) { return v.update(d) }
        for owner in stickyOwners { owner.close() }
        let fresh = dialView == nil
        dialView?.removeFromSuperview()
        let v = DialView(state: d, frame: bounds)
        v.layersMenu = actions.layersMenu
        v.onPick = { [weak self] item, parent in self?.tapped(item, in: parent) }
        v.onHeader = { [weak self] in
            guard let self, let s = self.dialView?.state, s.items[s.shown].action == .ask else { return }
            self.nextSectionSpan()
            self.refreshDial()
        }
        insertSubview(v, belowSubview: toolCircle)
        dialView = v
        slideCircle(to: d.center)
        if fresh { v.grow(from: rail.diameter(.tools)) }
    }

    /// Near a corner the dial opens further along the edge, and its circle goes with it.
    private func slideCircle(to p: CGPoint) {
        guard toolCircle.center != p else { return }
        UIView.animate(withDuration: 0.18, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseOut]) { self.toolCircle.center = p }
    }

    /// Something let go of in a hold and drag: it's done and the dial has closed, except where
    /// there is more to choose.
    private func picked(_ item: DialItem, in parent: DialItem?) {
        switch item.action {
        case .ask:
            guard !item.options.isEmpty else { return noPrompts() }
            openDial(.ask)
        case .more:
            openDial(.more)
        case .page:
            openDial(.more, page: true)
        case .tool(.lasso):
            actions.switchLassoShape()
        default:
            perform(item.action, in: parent)
        }
    }

    /// Something tapped in an open dial. It stays open for a colour after a tool or another undo,
    /// and closes once there is nothing left to choose.
    private func tapped(_ item: DialItem, in parent: DialItem?) {
        switch item.action {
        case .tool(.lasso):
            // The shape flips and the dial goes back to the tool in use.
            actions.switchLassoShape()
            openDial()
        case .ask, .more:
            if item.action == .ask, item.options.isEmpty { return noPrompts() }
            openDial(item.action)
        case .tool, .color, .size, .undo, .redo:
            perform(item.action, in: parent)
            if case .tool = item.action { openDial(item.action) } else { refreshDial() }
        case .page:
            openDial(.more, page: true)
        case .pageAction(.moveUp), .pageAction(.moveDown):
            // The page may have further to go. `refreshDial` follows once it has moved.
            perform(item.action, in: parent)
        default:
            closeDial()
            perform(item.action, in: parent)
        }
    }

    private func perform(_ action: DialAction, in parent: DialItem?) {
        var t = actions.tool()
        // A colour or size reached through a tool picks the tool too.
        if case .tool(let kind)? = parent?.action { t.kind = kind }
        switch action {
        case .tool(let kind):
            t.kind = kind
            actions.setTool(t)
        case .color(let c):
            t.setColor(c)
            actions.setTool(t)
        case .size(let s):
            t.setSize(s)
            actions.setTool(t)
        case .prompt(let id):
            if let p = actions.prompts().first(where: { $0.id == id }) { actions.sendPrompt(p) }
        case .dialogue: actions.pressDialogue()
        case .undo: actions.undo()
        case .redo: actions.redo()
        case .contents: actions.contents()
        case .library: actions.close()
        case .newPage: actions.newPage()
        case .pageAction(let action): actions.doPage(action)
        case .ask, .more, .page: break
        }
        refreshTool()
    }

    private func noPrompts() { note.show("No prompts yet. Add them in Settings → Prompts on your Mac.", seconds: 2) }

    // MARK: Fans

    /// The prompts around `point`, for a gesture.
    func promptFan(at point: CGPoint, sticky: Bool) -> FanState? {
        let prompts = actions.prompts()
        guard !prompts.isEmpty else {
            noPrompts()
            return nil
        }
        let items = prompts.map { FanItem(key: $0.id, label: $0.label, symbol: $0.symbol) }
        var fan = FanState(items: items, center: point, viewport: bounds.size, sticky: sticky)
        // What a prompt sends, always in view (M-160).
        fan.header = "Sends: \(actions.sectionSpan().label)"
        return fan
    }

    /// The scope chip: the next of Section, + Above, + Below, Screen.
    private func nextSectionSpan() {
        let all = SectionSpan.allCases
        let i = all.firstIndex(of: actions.sectionSpan()) ?? 0
        actions.setSectionSpan(all[(i + 1) % all.count])
    }

    /// Shows, updates or removes the fan that belongs to `owner`.
    func show(_ fan: FanState?, for owner: FanPress?) {
        guard let owner else { return }
        let key = ObjectIdentifier(owner)
        stickyOwners.removeAll { $0 === owner }
        guard let fan else {
            fanViews.removeValue(forKey: key)?.removeFromSuperview()
            return
        }
        if fan.sticky { stickyOwners.append(owner) }
        if let v = fanViews[key] {
            v.update(fan)
        } else {
            // One fan at a time, and never over an open dial.
            closeDial()
            for other in stickyOwners where other !== owner { other.close() }
            for (k, v) in fanViews where k != key { v.removeFromSuperview(); fanViews[k] = nil }
            let v = RadialFanView(fan: fan, frame: bounds)
            v.onPick = { [weak owner] item in
                owner?.close()
                owner?.onPick(item)
            }
            v.onHeader = { [weak self, weak v] in
                guard let self, let v, v.fan.header != nil else { return }
                self.nextSectionSpan()
                var f = v.fan
                f.header = "Sends: \(self.actions.sectionSpan().label)"
                v.update(f)
            }
            insertSubview(v, belowSubview: note)
            fanViews[key] = v
        }
    }

    /// Closes whatever is open: the dial and any fan.
    func closeFans() {
        closeDial()
        for owner in stickyOwners { owner.close() }
        stickyOwners.removeAll()
        for v in fanViews.values { v.removeFromSuperview() }
        fanViews.removeAll()
    }

    /// Dims the circle to half while the Pencil is down; back at once on lift (L-419). Only its
    /// opacity changes: its position, size and gestures stay exactly as they are.
    private var showLocator: Task<Void, Never>?

    func setWriting(_ writing: Bool) {
        showLocator?.cancel()
        if writing {
            locator?.alpha = 0
        } else {
            showLocator = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(600)) } catch { return }
                guard let self else { return }
                UIView.animate(withDuration: UIAccessibility.isReduceMotionEnabled ? 0 : 0.15) { self.locator?.alpha = 1 }
            }
        }
        let alpha: CGFloat = writing ? 0.5 : 1
        UIView.animate(withDuration: writing ? 0.16 : 0.08, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
            self.toolCircle.alpha = alpha
        }
    }

    // MARK: Dialogue (src/lib/dialogue.ts, DialogueControl.tsx)

    /// Dialogue mode's state, for the circle's ring and the dial's item.
    func setDialogue(on: Bool, phase: String) {
        guard dialogue.on != on || dialogue.phase != phase else { return }
        dialogue = (on, phase)
        refreshTool()
    }

    // MARK: Touches

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        let hit = super.hitTest(point, with: event)
        let control = hit === self ? nil : hit
        // A press outside an open fan or the dial closes it; the press still goes on to the page.
        if event?.type == .touches, !stickyOwners.isEmpty || dialPress.dial?.sticky == true {
            let kept = control.map { c in
                c is PressView || c.superview is PressView || c is RadialFanView || c.superview is RadialFanView
                    || dialView.map { c.isDescendant(of: $0) } == true
            } ?? false
            if !kept {
                DispatchQueue.main.async { [weak self] in
                    self?.closeFans()
                }
            }
        }
        return control
    }

    /// Whether a point is on the page rather than one of the controls (for gestures).
    func isOnPage(_ point: CGPoint) -> Bool {
        let hit = super.hitTest(point, with: nil)
        return hit == nil || hit === self
    }
}

/// Whether the Pencil's double tap and squeeze do anything in the notebook. This iPad only.
enum PencilGestures {
    private static let key = "padsync.pencilGestures"

    static var enabled: Bool {
        get { UserDefaults.standard.object(forKey: key) as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }
}

/// Whether dragging the tool circle picks among the current tool's colours rather than through the
/// whole dial, which a tap still opens. This iPad only.
enum ToolCircleSwipe {
    private static let key = "padsync.toolCircleSwipeColors"

    static var colors: Bool {
        get { UserDefaults.standard.bool(forKey: key) }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }
}
