import UIKit

// The tool circle's extension: one circle that grows into a dial. The first ring picks what (a
// tool, Ask AI, Dialogue, More) and the second ring picks which (its colour and size, a prompt, an
// action). A tap opens the same dial a hold-and-drag moves through, so the slow way teaches the
// quick one. Angles are in degrees from the way the dial faces: 0° straight out from its edge.

/// What picking something in the dial does.
enum DialAction: Equatable {
    case tool(ToolKind), color(String), size(Double)
    case ask, prompt(String), dialogue
    case more, undo, redo, newPage, page, contents, library
    case pageAction(PageAction)
}

/// What the dial's Page ring does with the page on screen.
enum PageAction: Equatable {
    case delete, paper, layers, history, material, paste, moveUp, moveDown
}

struct DialItem: Equatable {
    var action: DialAction
    var label: String
    /// What VoiceOver says, where the ring's short name leans on what's around it.
    var spoken: String?
    /// The name under the circle while this item's ring shows, when it isn't `label`.
    var title: String?
    var symbol = ""
    /// A swatch of this colour instead of the symbol.
    var color: String?
    /// A dot this wide instead of the symbol (a stroke size).
    var dot: CGFloat?
    var current = false
    var enabled = true
    /// Starts a new group: a hairline before it on the first ring, a gap on the second.
    var startsGroup = false
    /// Its name always shows beside it (prompts and actions, which their symbols don't settle).
    var named = false
    /// The second ring while this item is chosen.
    var options: [DialItem] = []
    /// A small chip under the dial while this item is chosen: what a prompt sends, or why edits
    /// aren't reaching the server.
    var header: String?
    /// It opens more to choose from, so its name ends in a chevron.
    var leads: Bool { action == .page || action == .pageAction(.layers) }

    /// A ring's items in groups, with a gap between them.
    static func grouped(_ groups: [[DialItem]]) -> [DialItem] {
        groups.flatMap { group in
            group.enumerated().map { i, item in
                var item = item
                item.startsGroup = i == 0
                return item
            }
        }
    }
}

enum DialGeometry {
    /// Where the first ring's items sit, and the disc behind them.
    static let innerRadius: CGFloat = 110
    static let innerDisc: CGFloat = 138
    static let outerRadius: CGFloat = 167
    static let outerDisc: CGFloat = 196
    static let itemSize: CGFloat = 46
    /// The finger's way back from the second ring to the first, so a wobble on the line doesn't flip.
    static let unlock: CGFloat = 12
    /// An item pointed at this long opens its second ring to the finger. A flick is shorter, so
    /// however far it goes it picks the item alone and never a colour or a prompt by accident.
    static let armSeconds = 0.15

    private static let innerSpan: CGFloat = 196
    private static let innerStep: CGFloat = 36
    private static let outerLimit: CGFloat = 72
    private static let optionMaxOff: CGFloat = 16

    /// The way the dial opens: out from the edge its circle is on.
    enum Facing: Equatable {
        case right, left, up, down

        /// The screen angle (0° right, 90° down) of `a`, keeping top to bottom (or left to right).
        func screen(_ a: CGFloat) -> CGFloat {
            switch self {
            case .right: a
            case .left: 180 - a
            case .up: a - 90
            case .down: 90 - a
            }
        }
    }

    static func facing(_ c: CGPoint, viewport v: CGSize) -> Facing {
        let side = min(c.x, v.width - c.x), end = min(c.y, v.height - c.y)
        if end < side, end < outerDisc { return c.y > v.height / 2 ? .up : .down }
        return c.x <= v.width / 2 ? .right : .left
    }

    /// Where the dial opens: its circle's place, slid along the edge when that's too near a corner
    /// for both rings and the names past their ends to show. At the bottom those names run along
    /// the edge, so they need more of it.
    static func center(_ c: CGPoint, facing: Facing, viewport v: CGSize) -> CGPoint {
        func slid(_ x: CGFloat, _ length: CGFloat) -> CGFloat {
            let need = min(outerDisc + (facing == .up || facing == .down ? 80 : 24), length / 2)
            return min(length - need, max(need, x))
        }
        switch facing {
        case .right, .left: return CGPoint(x: c.x, y: slid(c.y, v.height))
        case .up, .down: return CGPoint(x: slid(c.x, v.width), y: c.y)
        }
    }

    static func innerAngles(_ n: Int) -> [CGFloat] {
        guard n > 1 else { return n == 1 ? [0] : [] }
        let span = min(innerSpan, innerStep * CGFloat(n - 1))
        return (0..<n).map { -span / 2 + CGFloat($0) * span / CGFloat(n - 1) }
    }

    /// The second ring, gathered around the item it belongs to so the finger's path stays short.
    static func outerAngles(_ options: [DialItem], around parent: CGFloat) -> [CGFloat] {
        guard !options.isEmpty else { return [] }
        let step: CGFloat = options.contains(where: \.named) ? 20 : 17
        var at: [CGFloat] = [0]
        for o in options.dropFirst() { at.append(at[at.count - 1] + step + (o.startsGroup ? 10 : 0)) }
        let span = at[at.count - 1], room = 2 * outerLimit
        if span > room { return at.map { -outerLimit + $0 * room / span } }
        let start = min(outerLimit - span, max(-outerLimit, parent - span / 2))
        return at.map { start + $0 }
    }

    static func point(_ screenAngle: CGFloat, center c: CGPoint, radius r: CGFloat) -> CGPoint {
        let a = screenAngle * .pi / 180
        return CGPoint(x: c.x + r * cos(a), y: c.y + r * sin(a))
    }

    /// The second ring's item at `p`, or -1 past its ends or on one that's off.
    static func pickOption(_ options: [DialItem], angles: [CGFloat], center c: CGPoint, at p: CGPoint) -> Int {
        let a = atan2(p.y - c.y, p.x - c.x) * 180 / .pi
        func off(_ b: CGFloat) -> CGFloat { abs((a - b + 540).truncatingRemainder(dividingBy: 360) - 180) }
        guard let best = angles.indices.min(by: { off(angles[$0]) < off(angles[$1]) }) else { return -1 }
        return off(angles[best]) <= optionMaxOff && options[best].enabled ? best : -1
    }
}

struct DialState: Equatable {
    var items: [DialItem]
    /// Screen angles of the first ring.
    let angles: [CGFloat]
    let facing: DialGeometry.Facing
    /// The circle's own place, and where the dial opens (the same unless that's near a corner).
    let home: CGPoint
    let center: CGPoint
    let viewport: CGSize
    /// The item whose options are on the second ring, or -1.
    var shown = -1
    /// The item the finger points at, or -1.
    var hot = -1
    /// The finger is on the second ring, at `option` (-1 between its items).
    var locked = false
    var option = -1
    /// Open to be tapped (let go without pointing, or opened by a tap).
    var sticky: Bool

    init(items: [DialItem], home: CGPoint, viewport: CGSize, shown: Int = -1, sticky: Bool) {
        self.items = items
        self.home = home
        self.viewport = viewport
        self.sticky = sticky
        let facing = DialGeometry.facing(home, viewport: viewport)
        self.facing = facing
        center = DialGeometry.center(home, facing: facing, viewport: viewport)
        angles = DialGeometry.innerAngles(items.count).map(facing.screen)
        self.shown = items.indices.contains(shown) ? shown : -1
    }

    var options: [DialItem] { items.indices.contains(shown) ? items[shown].options : [] }

    /// Screen angles of the second ring.
    var optionAngles: [CGFloat] {
        guard items.indices.contains(shown) else { return [] }
        let parent = DialGeometry.innerAngles(items.count)[shown]
        return DialGeometry.outerAngles(options, around: parent).map(facing.screen)
    }

    /// The dial with the finger at `p`, having pressed at `start`. The first ring goes by direction
    /// alone; the second by where the finger is, once the item under it is `armed`.
    func pointing(from start: CGPoint, to p: CGPoint, armed: Bool) -> DialState {
        var d = self
        let at = CGPoint(x: p.x + center.x - home.x, y: p.y + center.y - home.y)
        let r = hypot(at.x - center.x, at.y - center.y)
        if locked, r >= DialGeometry.innerDisc - DialGeometry.unlock {
            d.option = DialGeometry.pickOption(options, angles: optionAngles, center: center, at: at)
            return d
        }
        if !locked, armed, hot >= 0, !options.isEmpty, r > DialGeometry.innerDisc {
            d.locked = true
            d.option = DialGeometry.pickOption(options, angles: optionAngles, center: center, at: at)
            return d
        }
        d.locked = false
        d.option = -1
        d.hot = FanGeometry.pick(angles, dx: p.x - start.x, dy: p.y - start.y)
        d.shown = d.hot
        return d
    }
}

/// What a `PressView` tells the finger's (or Pencil's) moves to.
@MainActor
protocol Pressing: AnyObject {
    func began(at p: CGPoint)
    func moved(to p: CGPoint)
    func ended(at p: CGPoint)
    func cancelled()
}

/// The press on the tool circle: held still for 180 ms or dragged past 10 pt, it opens the dial and
/// letting go picks. Letting go without moving leaves the dial open to be tapped, as a tap does.
@MainActor
final class DialPress: Pressing {
    /// Builds the dial for a hold, or nil (nothing to show).
    var open: () -> DialState? = { nil }
    var onTap: () -> Void = {}
    /// An item was let go of, with its option when the finger was on one.
    var onPick: (DialItem, DialItem?) -> Void = { _, _ in }
    /// Let go without pointing: the dial stays, to be tapped.
    var onStay: () -> Void = {}
    /// Shows, updates or (nil) removes the dial on screen.
    var present: (DialState?) -> Void = { _ in }
    var now: () -> TimeInterval = { CACurrentMediaTime() }

    private(set) var dial: DialState?
    private var start: CGPoint?
    private var last = CGPoint.zero
    private var wasOpen = false
    private var holdTimer: Timer?
    private var armTimer: Timer?
    private var hotSince: TimeInterval = 0

    func setDial(_ d: DialState?) {
        dial = d
        present(d)
    }

    func close() { if dial != nil { setDial(nil) } }

    func began(at p: CGPoint) {
        guard start == nil else { return }
        wasOpen = dial != nil
        close()
        start = p
        last = p
        holdTimer = Timer.scheduledTimer(withTimeInterval: FanGeometry.holdSeconds, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated { self?.openNow() }
        }
    }

    private func openNow() {
        guard dial == nil, start != nil, let d = open() else { return }
        setDial(d)
    }

    func moved(to p: CGPoint) {
        guard let s = start else { return }
        last = p
        if dial == nil, hypot(p.x - s.x, p.y - s.y) > FanGeometry.dragSlop {
            holdTimer?.invalidate()
            openNow()
        }
        point()
    }

    private func point() {
        guard let s = start, let d = dial else { return }
        let waited = now() - hotSince
        let next = d.pointing(from: s, to: last, armed: waited >= DialGeometry.armSeconds)
        if next.hot != d.hot {
            hotSince = now()
            armTimer?.invalidate()
            // A finger that stops past the first ring sends no more moves: look again once armed.
            if next.hot >= 0, !next.options.isEmpty {
                armTimer = Timer.scheduledTimer(withTimeInterval: DialGeometry.armSeconds + 0.01, repeats: false) { [weak self] _ in
                    MainActor.assumeIsolated { self?.point() }
                }
            }
        }
        if next != d { setDial(next) }
    }

    func ended(at p: CGPoint) {
        guard let s = start else { return }
        holdTimer?.invalidate()
        armTimer?.invalidate()
        start = nil
        guard let d = dial else {
            // A tap while the dial was open just closes it.
            if !wasOpen { onTap() }
            return
        }
        if d.hot >= 0 {
            let item = d.items[d.hot]
            // Let go past the ends of the second ring: neither the item nor an option was meant.
            if d.locked, d.option < 0 { return setDial(nil) }
            let option = d.locked ? d.options[d.option] : nil
            setDial(nil)
            onPick(item, option)
        } else if hypot(p.x - s.x, p.y - s.y) <= FanGeometry.dragSlop {
            onStay()
        } else {
            setDial(nil)
        }
    }

    func cancelled() {
        holdTimer?.invalidate()
        armTimer?.invalidate()
        start = nil
        if dial?.sticky != true { close() }
    }
}

/// The dial on screen, under its circle. While a finger points it only shows; once sticky its items
/// can be tapped, and the discs keep a stray press off the page.
@MainActor
final class DialView: UIView {
    private(set) var state: DialState
    /// A tapped item, and the one whose ring it is on (nil on the first ring).
    var onPick: (DialItem, DialItem?) -> Void = { _, _ in }
    var onHeader: () -> Void = {}
    /// The Page ring's handwriting layers, asked for each time they open.
    var layersMenu: () -> UIMenu = { UIMenu() }

    private let outer = UIView()
    private let inner = UIView()
    private let hairlines = CAShapeLayer()
    private var buttons: [DialButton] = []
    private var optionButtons: [DialButton] = []
    private var optionLabels: [PaddedLabel] = []
    /// The chosen item's name, under the circle, where it doesn't move.
    private let caption = UILabel()
    /// What the finger is on, past the dial's rim where the finger doesn't cover it.
    private let tag_ = PaddedLabel()
    private let header = PaddedLabel()

    private static let accent = UIColor(hex: "#4f46e5")!
    private static let text = UIColor(hex: "#334155")!
    private static let edge = UIColor(hex: "#cbd5e1")!

    init(state: DialState, frame: CGRect) {
        self.state = state
        super.init(frame: frame)
        for (disc, r, fill) in [(outer, DialGeometry.outerDisc, "#eef1fa"), (inner, DialGeometry.innerDisc, "#ffffff")] {
            disc.bounds = CGRect(x: 0, y: 0, width: 2 * r, height: 2 * r)
            disc.center = state.center
            disc.layer.cornerRadius = r
            disc.backgroundColor = UIColor(hex: fill)
            disc.layer.borderWidth = 1
            disc.layer.borderColor = UIColor(hex: "#e2e8f0")!.cgColor
            disc.layer.shadowColor = UIColor.black.cgColor
            disc.layer.shadowOpacity = 0.12
            disc.layer.shadowRadius = 10
            disc.layer.shadowOffset = CGSize(width: 0, height: 4)
            disc.layer.shadowPath = UIBezierPath(ovalIn: disc.bounds).cgPath
            disc.isUserInteractionEnabled = false
            addSubview(disc)
        }
        outer.alpha = 0
        hairlines.strokeColor = UIColor(hex: "#d5dae6")!.cgColor
        hairlines.lineWidth = 1.5
        hairlines.lineCap = .round
        layer.addSublayer(hairlines)
        for (i, item) in state.items.enumerated() {
            let b = DialButton(item: item)
            b.center = DialGeometry.point(state.angles[i], center: state.center, radius: DialGeometry.innerRadius)
            b.addAction(UIAction { [weak self] _ in
                guard let self, self.state.sticky else { return }
                self.onPick(self.state.items[i], nil)
            }, for: .primaryActionTriggered)
            addSubview(b)
            buttons.append(b)
        }
        caption.font = .systemFont(ofSize: 12, weight: .semibold)
        caption.textColor = Self.text
        caption.textAlignment = .center
        caption.isAccessibilityElement = false
        addSubview(caption)
        for l in [tag_, header] {
            style(l)
            l.isHidden = true
            addSubview(l)
        }
        tag_.isAccessibilityElement = false
        tag_.backgroundColor = Self.accent
        tag_.layer.borderWidth = 0
        tag_.textColor = .white
        header.isUserInteractionEnabled = true
        header.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(headerTapped)))
        buildOptions()
        restyle()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func style(_ l: PaddedLabel) {
        l.font = .systemFont(ofSize: 12, weight: .medium)
        l.textColor = Self.text
        l.backgroundColor = .white
        // An edge, so a name over handwriting reads as on top of it and not as a gap in it.
        l.layer.borderWidth = 1
        l.layer.borderColor = Self.edge.cgColor
        l.layer.cornerRadius = 11
        l.layer.masksToBounds = true
    }

    /// Between the groups, except beside a highlighted item, whose own disc marks the edge.
    private func drawHairlines() {
        let path = UIBezierPath()
        for i in state.items.indices.dropFirst() where state.items[i].startsGroup && buttons[i - 1].look == .plain && buttons[i].look == .plain {
            let a = (state.angles[i - 1] + state.angles[i]) / 2
            path.move(to: DialGeometry.point(a, center: state.center, radius: DialGeometry.innerRadius - 11))
            path.addLine(to: DialGeometry.point(a, center: state.center, radius: DialGeometry.innerRadius + 11))
        }
        hairlines.path = path.cgPath
    }

    // MARK: Showing

    func update(_ next: DialState) {
        let before = state
        state = next
        // A changed colour or an undo restyles the ring in place, so an open Layers menu keeps its button.
        if before.shown != next.shown || before.options.map(\.action) != next.options.map(\.action) {
            let page = optionButtons.first { $0.item.action == .page }?.center
            buildOptions()
            if let page, before.shown == next.shown, !next.options.contains(where: { $0.action == .page }) { spread(from: page) }
        }
        restyle()
    }

    /// Page's ring comes out of Page's own place, so it reads as Page opening and not as another ring.
    private func spread(from p: CGPoint) {
        let parts = (optionButtons as [UIView]) + optionLabels
        for v in parts {
            v.alpha = 0
            if !Self.still { v.transform = CGAffineTransform(translationX: p.x - v.center.x, y: p.y - v.center.y) }
        }
        UIView.animate(withDuration: 0.18, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseOut]) {
            for v in parts {
                v.alpha = 1
                v.transform = .identity
            }
        }
    }

    private func buildOptions() {
        for v in (optionButtons as [UIView]) + optionLabels { v.removeFromSuperview() }
        optionButtons = []
        optionLabels = []
        let angles = state.optionAngles
        for (i, item) in state.options.enumerated() {
            let b = DialButton(item: item)
            b.center = DialGeometry.point(angles[i], center: state.center, radius: DialGeometry.outerRadius)
            if item.action == .pageAction(.layers) {
                b.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] done in done(self?.layersMenu().children ?? []) }])
                b.showsMenuAsPrimaryAction = true
                b.preferredMenuElementOrder = .fixed
            } else {
                b.addAction(UIAction { [weak self] _ in self?.optionTapped(i) }, for: .primaryActionTriggered)
            }
            insertSubview(b, belowSubview: tag_)
            optionButtons.append(b)
            guard item.named else { continue }
            let l = PaddedLabel()
            style(l)
            l.text = item.leads ? item.label + " ›" : item.label
            l.isAccessibilityElement = false
            l.isUserInteractionEnabled = true
            l.tag = i
            l.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(labelTapped(_:))))
            place(l, angle: angles[i])
            insertSubview(l, belowSubview: tag_)
            optionLabels.append(l)
        }
        let open = !state.options.isEmpty
        let shrink = CGAffineTransform(scaleX: DialGeometry.innerDisc / DialGeometry.outerDisc, y: DialGeometry.innerDisc / DialGeometry.outerDisc)
        guard (outer.alpha > 0) != open else { return }
        if open { outer.transform = Self.still ? .identity : shrink }
        UIView.animate(withDuration: 0.14, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction, .curveEaseOut]) {
            self.outer.alpha = open ? 1 : 0
            self.outer.transform = open || Self.still ? .identity : shrink
        }
    }

    private func restyle() {
        for (i, b) in buttons.enumerated() {
            b.item = state.items[i]
            b.look = i == state.hot && !state.locked ? .hot : i == state.shown || (state.shown < 0 && state.items[i].current) ? .chosen : .plain
        }
        drawHairlines()
        for (i, b) in optionButtons.enumerated() {
            b.item = state.options[i]
            b.look = state.locked && i == state.option ? .hot : b.item.current ? .chosen : .plain
        }
        for l in optionLabels {
            let hot = state.locked && l.tag == state.option, on = state.options[l.tag].enabled
            l.backgroundColor = hot ? Self.accent : .white
            l.layer.borderColor = (hot ? Self.accent : Self.edge).cgColor
            l.textColor = hot ? .white : Self.text.withAlphaComponent(on ? 1 : 0.4)
        }
        let named = state.items.indices.contains(state.hot) ? state.items[state.hot]
            : state.items.indices.contains(state.shown) ? state.items[state.shown] : state.items.first(where: \.current)
        caption.text = named?.title ?? named?.label
        caption.frame = CGRect(x: state.center.x - 42, y: state.center.y + 38, width: 84, height: 16)
        caption.adjustsFontSizeToFitWidth = true

        // The finger covers what it points at, so its name shows past the rim too.
        tag_.isHidden = true
        if state.locked, state.options.indices.contains(state.option), !state.options[state.option].named {
            tag_.text = state.options[state.option].label
            place(tag_, angle: state.optionAngles[state.option])
            tag_.isHidden = false
        } else if !state.locked, state.hot >= 0, optionLabels.isEmpty {
            tag_.text = state.items[state.hot].label
            place(tag_, angle: state.angles[state.hot], past: state.options.isEmpty ? DialGeometry.innerDisc : DialGeometry.outerDisc)
            tag_.isHidden = false
        }

        let text = state.items.indices.contains(state.shown) ? state.items[state.shown].header : nil
        header.isHidden = text == nil
        if let text {
            header.text = text
            let asks = state.items[state.shown].action == .ask
            header.accessibilityTraits = asks ? .button : .staticText
            header.accessibilityLabel = asks ? "\(text). Tap to change what's sent" : text
            let s = header.sizeThatFits(CGSize(width: 200, height: 22)), c = state.center, away = DialGeometry.outerDisc + 36
            let y = state.facing == .up ? c.y - away - 12 : c.y + away
            let x = min(max(c.x, 12 + s.width / 2), state.viewport.width - 12 - s.width / 2)
            header.bounds = CGRect(x: 0, y: 0, width: s.width, height: 22)
            header.center = CGPoint(x: x, y: y + 14 > state.viewport.height ? c.y - away : y)
        }
    }

    /// A name just past the rim at `angle`, growing away from the dial and kept on screen.
    private func place(_ l: PaddedLabel, angle: CGFloat, past rim: CGFloat = DialGeometry.outerDisc) {
        let a = angle * .pi / 180
        let room: CGFloat = switch state.facing {
        case .right: state.viewport.width - state.center.x - rim - 16
        case .left: state.center.x - rim - 16
        // Names at the top of the arc sit side by side; further round they have rows of their own.
        case .up, .down: abs(cos(a)) < 0.4 ? 84 : 220
        }
        let w = min(l.sizeThatFits(CGSize(width: 220, height: 22)).width, max(60, min(220, room))), h: CGFloat = 22
        l.bounds = CGRect(x: 0, y: 0, width: w, height: h)
        let p = DialGeometry.point(angle, center: state.center, radius: rim + 8)
        let x = p.x + cos(a) * w / 2, y = p.y + sin(a) * h / 2
        l.center = CGPoint(x: min(state.viewport.width - w / 2 - 4, max(w / 2 + 4, x)), y: min(state.viewport.height - h / 2 - 4, max(h / 2 + 4, y)))
    }

    // MARK: Growing out of the circle

    private static var still: Bool { UIAccessibility.isReduceMotionEnabled }

    /// The circle grows: its disc from the circle's own size, its items from the middle.
    func grow(from diameter: CGFloat) {
        let parts = (buttons as [UIView]) + optionButtons + optionLabels + [caption, header]
        for v in parts { v.alpha = 0 }
        let ring = !state.options.isEmpty
        if !Self.still {
            for disc in [inner, outer] {
                let s = diameter / disc.bounds.width
                disc.transform = CGAffineTransform(scaleX: s, y: s)
            }
            for v in buttons + optionButtons {
                v.transform = CGAffineTransform(translationX: (state.center.x - v.center.x) * 0.45, y: (state.center.y - v.center.y) * 0.45)
            }
        } else {
            inner.alpha = 0
            outer.alpha = 0
        }
        UIView.animate(withDuration: 0.18, delay: 0, usingSpringWithDamping: 0.86, initialSpringVelocity: 0.4, options: [.allowUserInteraction, .beginFromCurrentState]) {
            self.inner.alpha = 1
            self.inner.transform = .identity
            self.outer.alpha = ring ? 1 : 0
            self.outer.transform = .identity
            for v in parts { v.alpha = 1 }
            for v in self.buttons + self.optionButtons { v.transform = .identity }
        }
    }

    /// Back into the circle; gone from touch at once.
    func shrink() {
        isUserInteractionEnabled = false
        accessibilityElementsHidden = true
        UIView.animate(withDuration: 0.12, delay: 0, options: [.beginFromCurrentState, .curveEaseIn]) {
            self.alpha = 0
            if !Self.still {
                let t = CGAffineTransform(translationX: self.state.center.x - self.bounds.midX, y: self.state.center.y - self.bounds.midY)
                self.transform = t.inverted().concatenating(CGAffineTransform(scaleX: 0.85, y: 0.85)).concatenating(t)
            }
        } completion: { _ in self.removeFromSuperview() }
    }

    // MARK: Taps

    private func optionTapped(_ i: Int) {
        guard state.sticky, state.options.indices.contains(i), state.options[i].enabled else { return }
        onPick(state.options[i], state.items[state.shown])
    }

    @objc private func labelTapped(_ g: UITapGestureRecognizer) {
        guard let i = g.view?.tag, optionButtons.indices.contains(i) else { return }
        if state.options[i].action == .pageAction(.layers) { optionButtons[i].performPrimaryAction() } else { optionTapped(i) }
    }

    @objc private func headerTapped() {
        if state.sticky { onHeader() }
    }

    override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
        guard state.sticky, isUserInteractionEnabled else { return nil }
        for v in optionLabels + [header] where !v.isHidden && v.frame.insetBy(dx: -4, dy: -4).contains(point) { return v }
        for b in (optionButtons + buttons) where hypot(point.x - b.center.x, point.y - b.center.y) <= DialGeometry.itemSize / 2 + 3 { return b }
        let r = hypot(point.x - state.center.x, point.y - state.center.y)
        return r <= (state.options.isEmpty ? DialGeometry.innerDisc : DialGeometry.outerDisc) ? self : nil
    }
}

/// One place on the dial: a symbol, a colour or a stroke size.
@MainActor
final class DialButton: UIButton {
    enum Look { case plain, chosen, hot }

    var item: DialItem { didSet { if item != oldValue { restyle() } } }
    var look = Look.plain { didSet { if look != oldValue { restyle() } } }
    private let mark = UIView()

    init(item: DialItem) {
        self.item = item
        super.init(frame: CGRect(x: 0, y: 0, width: DialGeometry.itemSize, height: DialGeometry.itemSize))
        layer.cornerRadius = DialGeometry.itemSize / 2
        mark.isUserInteractionEnabled = false
        addSubview(mark)
        restyle()
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    private func restyle() {
        let accent = UIColor(hex: "#4f46e5")!, chosen = UIColor(hex: "#4338ca")!
        accessibilityLabel = item.spoken ?? item.label
        accessibilityTraits = look == .chosen ? [.button, .selected] : .button
        isEnabled = item.enabled
        layer.borderColor = accent.cgColor
        layer.borderWidth = 0
        if let width = item.color == nil ? item.dot : 28 {
            // A ring marks the one in use, so the colour itself stays true.
            setImage(nil, for: .normal)
            let thickness = item.color == nil ? width * 0.65 : width
            mark.bounds = CGRect(x: 0, y: 0, width: 28, height: thickness)
            mark.center = CGPoint(x: bounds.midX, y: bounds.midY)
            mark.layer.cornerRadius = thickness / 2
            mark.backgroundColor = item.color.flatMap { UIColor(hex: $0) } ?? UIColor(hex: "#334155")
            mark.layer.borderWidth = item.color == nil ? 0 : 1
            mark.layer.borderColor = UIColor.black.withAlphaComponent(0.1).cgColor
            mark.isHidden = false
            backgroundColor = look == .plain ? .clear : .white
            layer.borderWidth = look == .hot ? 4 : look == .chosen ? 2 : 0
            transform = look == .hot ? CGAffineTransform(scaleX: 1.12, y: 1.12) : .identity
            return
        }
        mark.isHidden = true
        let glyph: UIImage? = switch item.action {
        case .tool(let kind) where item.symbol == kind.symbol: UIImage(named: "Notebook" + kind.label)
        case .contents: UIImage(named: "NotebookPages")
        case .ask: UIImage(named: "NotebookChat")
        default: nil
        }
        setImage(glyph ?? UIImage(systemName: item.symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: 19, weight: .medium)), for: .normal)
        backgroundColor = look == .hot ? accent : look == .chosen ? UIColor(hex: "#e8ebff") : .clear
        let tint = look == .hot ? .white : look == .chosen ? chosen : UIColor(hex: item.action == .pageAction(.delete) ? "#dc2626" : "#475569")!
        tintColor = tint.withAlphaComponent(item.enabled ? 1 : 0.35)
    }
}
