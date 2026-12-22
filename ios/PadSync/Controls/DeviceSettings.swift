import Foundation
import UIKit

// The iPad's own settings, the same ones the web keeps in localStorage and backs up to the server
// per kind of device (src/lib/device-settings.ts): the toolbar circles (padsync.rail), chat
// prompts, finger gestures and their tuning, the lasso, and the current tool. The app reads the
// server's "device.ipad" copy, so the circles, prompts and gestures are the ones set up in the
// iPad web app, and writes back what it changes (a moved circle, the tool).

enum ToolKind: String, Codable, CaseIterable, Sendable {
    case pen, highlighter, eraser, painter, lasso, text

    var label: String {
        switch self {
        case .pen: "Pen"
        case .highlighter: "Highlighter"
        case .eraser: "Eraser"
        case .painter: "Painter"
        case .lasso: "Lasso"
        case .text: "Text"
        }
    }

    /// The web's icons for each tool (RAIL_ITEM_INFO) as SF Symbols.
    var symbol: String {
        switch self {
        case .pen: "pencil"
        case .highlighter: "highlighter"
        case .eraser: "eraser"
        case .painter: "paintbrush.pointed"
        case .lasso: "lasso"
        case .text: "textformat"
        }
    }
}

/// The current tool and each tool's colour and size (`ToolState` in src/ink/controller.ts).
struct ToolState: Equatable, Sendable {
    var kind: ToolKind = .pen
    var penColor = "#111827"
    var penSize = 3.4
    var hlColor = "#facc15"
    var hlSize = 22.0
    var eraserSize = 24.0
    /// The painter: the colour it turns the strokes its tip touches. iPad only; the web keeps the
    /// field as it is. It has no width: like the eraser, it's a point.
    var paintColor = "#dc2626"
    /// Fields this app doesn't use (the pen feel), kept so writing back doesn't drop them.
    var extra: [String: JSONValue] = [:]

    /// Toolbar.tsx's palettes.
    static let penColors = ["#111827", "#1d4ed8", "#dc2626", "#047857", "#7c3aed"]
    static let penColorNames = ["#111827": "Black", "#1d4ed8": "Blue", "#dc2626": "Red", "#047857": "Green", "#7c3aed": "Purple"]
    static let hlColors = ["#facc15", "#4ade80", "#f472b6", "#60a5fa"]
    static let penSizes = [2.2, 3.4, 5.5]
    static let hlSizes = [14.0, 22, 32]
    static let eraserSizes = [12.0, 24, 48]

    /// The painter uses the pen's palette.
    var colors: [String] { kind == .highlighter ? Self.hlColors : kind == .pen || kind == .painter ? Self.penColors : [] }
    var sizes: [Double] {
        switch kind {
        case .pen: Self.penSizes
        case .highlighter: Self.hlSizes
        case .eraser: Self.eraserSizes
        default: []
        }
    }
    var color: String { kind == .highlighter ? hlColor : kind == .painter ? paintColor : penColor }
    var size: Double {
        switch kind {
        case .highlighter: hlSize
        case .eraser: eraserSize
        default: penSize
        }
    }

    mutating func setColor(_ c: String) {
        switch kind {
        case .highlighter: hlColor = c
        case .painter: paintColor = c
        default: penColor = c
        }
    }

    mutating func setSize(_ s: Double) {
        switch kind {
        case .highlighter: hlSize = s
        case .eraser: eraserSize = s
        default: penSize = s
        }
    }

    init() {}

    init(json: JSONValue?) {
        guard case .object(let o)? = json else { return }
        extra = o.filter { !["kind", "penColor", "penSize", "hlColor", "hlSize", "eraserSize", "paintColor"].contains($0.key) }
        if let k = o["kind"]?.string.flatMap(ToolKind.init(rawValue:)) { kind = k }
        if let c = o["penColor"]?.string, c.hasPrefix("#") { penColor = c }
        if let c = o["hlColor"]?.string, c.hasPrefix("#") { hlColor = c }
        if let v = o["penSize"]?.double, v.isFinite, v > 0 { penSize = v }
        if let v = o["hlSize"]?.double, v.isFinite, v > 0 { hlSize = v }
        if let v = o["eraserSize"]?.double, v.isFinite, v > 0 { eraserSize = v }
        if let c = o["paintColor"]?.string, c.hasPrefix("#") { paintColor = c }
    }

    var json: JSONValue {
        var o = extra
        o["kind"] = .string(kind.rawValue)
        o["penColor"] = .string(penColor)
        o["penSize"] = .double(penSize)
        o["hlColor"] = .string(hlColor)
        o["hlSize"] = .double(hlSize)
        o["eraserSize"] = .double(eraserSize)
        o["paintColor"] = .string(paintColor)
        return .object(o)
    }
}

// MARK: Toolbar circles (src/lib/rail-layout.ts)

enum CircleKey: String, CaseIterable, Sendable { case tools, prompts, dialogue }

struct RailLayout: Equatable, Sendable {
    enum Dock: String, Sendable { case left, right, bottom }
    enum Align: String, Sendable { case start, center, end }

    static let items = ["pen", "highlighter", "eraser", "painter", "lasso", "text", "colors", "sizes", "history", "prompts", "dialogue"]
    static let sizeRange: [CircleKey: ClosedRange<Double>] = [.tools: 44...112, .prompts: 36...96, .dialogue: 32...80]

    var order = RailLayout.items
    var hidden: [String] = []
    var dock = Dock.left
    var align = Align.center
    /// Circle centres placed by hand, as fractions of the window's width and height.
    var free: [CircleKey: CGPoint] = [:]
    var size: [CircleKey: Double] = [.tools: 60, .prompts: 48, .dialogue: 40]
    /// The rest of the stored layout (its style), kept when writing back.
    var extra: [String: JSONValue] = [:]

    var visible: [String] { order.filter { !hidden.contains($0) } }

    /// The tools in the wheel's order, shown or not (the panel's Edit tools list).
    var toolOrder: [ToolKind] { order.compactMap(ToolKind.init(rawValue:)) }

    /// `item` swapped with the tool before (-1) or after (1) it, as the web's toolbar settings do.
    func movingTool(_ item: ToolKind, by step: Int) -> RailLayout {
        let tools = toolOrder
        guard let i = tools.firstIndex(of: item), tools.indices.contains(i + step),
              let a = order.firstIndex(of: item.rawValue), let b = order.firstIndex(of: tools[i + step].rawValue) else { return self }
        var next = self
        next.order.swapAt(a, b)
        return next
    }

    /// `item` shown or hidden in the wheel; the pen always shows.
    func showingTool(_ item: ToolKind, _ shown: Bool) -> RailLayout {
        guard item != .pen else { return self }
        var next = self
        next.hidden.removeAll { $0 == item.rawValue }
        if !shown { next.hidden.append(item.rawValue) }
        return next
    }
    /// The circle's fan: the tools it shows, in its order.
    var tools: [ToolKind] { visible.compactMap(ToolKind.init(rawValue:)) }
    var showsPrompts: Bool {
        get { shows(.prompts) }
        set {
            hidden.removeAll { $0 == CircleKey.prompts.rawValue }
            if !newValue { hidden.append(CircleKey.prompts.rawValue) }
        }
    }
    /// The dialogue circle (src/lib/dialogue.ts): its item is shown.
    var showsDialogue: Bool { visible.contains("dialogue") }
    func shows(_ key: CircleKey) -> Bool { key == .tools || visible.contains(key.rawValue) }
    /// The circles in the order of their items (the tools' circle where its first tool is).
    var circleOrder: [CircleKey] {
        let rank: (CircleKey) -> Int = { key in
            (key == .tools ? self.visible.firstIndex(where: { ToolKind(rawValue: $0) != nil }) : self.visible.firstIndex(of: key.rawValue)) ?? Int.max
        }
        return CircleKey.allCases.filter(shows).sorted { rank($0) < rank($1) }
    }
    var showsColors: Bool { visible.contains("colors") }
    var showsSizes: Bool { visible.contains("sizes") }

    static let placeMargin = 0.03
    static func clampPlace(_ p: CGPoint) -> CGPoint {
        CGPoint(x: min(1 - placeMargin, max(placeMargin, p.x)), y: min(1 - placeMargin, max(placeMargin, p.y)))
    }

    init() {}

    init(json: JSONValue?) {
        guard case .object(let o)? = json else { return }
        extra = o.filter { !["order", "hidden", "dock", "align", "free", "size"].contains($0.key) }
        var order: [String] = []
        for v in o["order"]?.array ?? [] { if let s = v.string, Self.items.contains(s), !order.contains(s) { order.append(s) } }
        for item in Self.items where !order.contains(item) {
            // The painter came later: a layout from before it gets it beside the eraser.
            if item == "painter", let at = order.firstIndex(of: "eraser") { order.insert(item, at: at + 1) } else { order.append(item) }
        }
        self.order = order
        var hidden: [String] = []
        for v in o["hidden"]?.array ?? [] { if let s = v.string, Self.items.contains(s), s != "pen", !hidden.contains(s) { hidden.append(s) } }
        self.hidden = hidden
        if let d = o["dock"]?.string.flatMap(Dock.init(rawValue:)) { dock = d }
        if let a = o["align"]?.string.flatMap(Align.init(rawValue:)) { align = a }
        for key in CircleKey.allCases {
            if let p = o["free"]?[key.rawValue]?.array, p.count == 2, let x = p[0].double, let y = p[1].double, x.isFinite, y.isFinite {
                free[key] = Self.clampPlace(CGPoint(x: x, y: y))
            }
            if let s = o["size"]?[key.rawValue]?.double, s.isFinite, let r = Self.sizeRange[key] {
                size[key] = min(r.upperBound, max(r.lowerBound, s.rounded()))
            }
        }
    }

    var json: JSONValue {
        var o = extra
        o["order"] = .array(order.map(JSONValue.string))
        o["hidden"] = .array(hidden.map(JSONValue.string))
        o["dock"] = .string(dock.rawValue)
        o["align"] = .string(align.rawValue)
        var f: [String: JSONValue] = [:]
        for (k, p) in free { f[k.rawValue] = .array([.double(Double(p.x)), .double(Double(p.y))]) }
        o["free"] = .object(f)
        var s: [String: JSONValue] = [:]
        for (k, v) in size { s[k.rawValue] = .double(v) }
        o["size"] = .object(s)
        if o["style"] == nil { o["style"] = .string("circle") }
        return .object(o)
    }

    func diameter(_ key: CircleKey) -> CGFloat { CGFloat(size[key] ?? (key == .tools ? 60 : key == .prompts ? 48 : 40)) }
}

// MARK: Chat prompts (src/lib/prompts.ts)

struct ChatPrompt: Equatable, Sendable, Identifiable {
    /// What a prompt sends from the notebook: the chat's own choice, or one of its scopes.
    enum Context: String, Sendable { case chat, section, selection, notebook, none }

    var id: String
    var label: String
    var text: String
    /// Send at once; otherwise it opens to be finished first.
    var send: Bool
    /// Record a voice message first, sent with the text.
    var voice: Bool
    var context: Context
    var icon: String

    static let maxPrompts = 8

    static let defaults: [ChatPrompt] = [
        ChatPrompt(id: "check", label: "Check my work", text: "Check my working on this page. Point out each mistake and where it is, but don't give me the full answer.", send: true, voice: false, context: .chat, icon: "check"),
        ChatPrompt(id: "hint", label: "Hint", text: "Give me a hint for the next step on this page, without solving it.", send: true, voice: false, context: .chat, icon: "bulb"),
        ChatPrompt(id: "explain", label: "Explain", text: "Explain the idea behind this question step by step, as if I'm seeing it for the first time.", send: true, voice: false, context: .chat, icon: "help"),
        ChatPrompt(id: "solve", label: "Solve", text: "Solve this question fully, showing every step and why it follows.", send: true, voice: false, context: .chat, icon: "sparkles"),
        ChatPrompt(id: "summary", label: "Summarise", text: "Summarise my notes on this page into the key points.", send: true, voice: false, context: .chat, icon: "list"),
        ChatPrompt(id: "evidence", label: "Check against course", text: "Check my explanation on this page against the course's own definitions and theorems: flag each step that isn't supported, assumes something it doesn't say, or contradicts the course, and cite the course material for each.", send: true, voice: false, context: .chat, icon: "search"),
        ChatPrompt(id: "voice", label: "Voice message", text: "", send: true, voice: true, context: .chat, icon: "mic"),
        ChatPrompt(id: "ask", label: "Ask…", text: "About this page: ", send: false, voice: false, context: .chat, icon: "message"),
    ]

    /// A book in reading mode has these instead (READING_PROMPTS in src/lib/reading.ts).
    static let reading: [ChatPrompt] = [
        ChatPrompt(id: "r-explain", label: "Explain", text: "Explain this passage in plain modern English: what's happening, and anything a reader could miss (irony, allusions, period details, what's left unsaid).", send: true, voice: false, context: .chat, icon: "help"),
        ChatPrompt(id: "r-craft", label: "Why it works", text: "Why does this writing work? Break down the craft (word choice, rhythm, contrast, setup and payoff), then give me one sentence of my own, about everyday life, built the same way.", send: true, voice: false, context: .chat, icon: "sparkles"),
        ChatPrompt(id: "r-today", label: "Say it today", text: "How would a sharp, articulate person say this in conversation today? Give me three versions, from casual to polished, and say when each fits.", send: true, voice: false, context: .chat, icon: "message"),
        ChatPrompt(id: "r-words", label: "Words", text: "Pick out the words and phrases here worth adding to my vocabulary. For each: what it means here, and a natural modern sentence using it.", send: true, voice: false, context: .chat, icon: "search"),
        ChatPrompt(id: "r-retell", label: "Retell (voice)", text: "Voice retell drill: in this recording I explain this passage in my own words, as if telling a friend over dinner. Coach me: was it clear, vivid and well paced? Quote my filler words and flat phrasing, give me a tighter version of what I said, and one thing to try next time.", send: true, voice: true, context: .section, icon: "mic"),
        ChatPrompt(id: "r-discuss", label: "Discuss…", text: "About this passage: ", send: false, voice: false, context: .chat, icon: "bulb"),
        ChatPrompt(id: "r-recap", label: "Recap so far", text: "Recap the story so far, up to where I am, in a few short paragraphs, and remind me who the main people are. Nothing past my place.", send: true, voice: false, context: .notebook, icon: "list"),
    ]

    /// Stored prompts made whole, as `normalizePrompts`: bad entries dropped, missing fields filled.
    static func normalize(_ json: JSONValue?) -> [ChatPrompt] {
        guard let list = json?.array else { return defaults }
        var seen = Set<String>()
        var out: [ChatPrompt] = []
        for r in list {
            guard let id = r["id"]?.string, !seen.contains(id), let text = r["text"]?.string else { continue }
            seen.insert(id)
            let voice = r["voice"]?.bool == true
            let label = r["label"]?.string.flatMap { $0.trimmingCharacters(in: .whitespaces).isEmpty ? nil : $0 } ?? "Prompt"
            out.append(ChatPrompt(id: id, label: label, text: text, send: voice || r["send"]?.bool != false, voice: voice,
                                  context: r["context"]?.string.flatMap(Context.init(rawValue:)) ?? .chat,
                                  icon: r["icon"]?.string ?? "message"))
        }
        return Array(out.prefix(maxPrompts))
    }

    var json: JSONValue {
        .object(["id": .string(id), "label": .string(label), "text": .string(text), "send": .bool(send), "voice": .bool(voice),
                 "context": .string(context.rawValue), "icon": .string(icon)])
    }

    static let icons = ["check", "bulb", "help", "sparkles", "list", "search", "edit", "layers", "code", "message", "mic"]

    /// The web's prompt icons (PROMPT_ICONS) as SF Symbols.
    var symbol: String {
        switch icon {
        case "check": "checkmark.circle"
        case "bulb": "lightbulb"
        case "help": "questionmark.circle"
        case "sparkles": "sparkles"
        case "list": "list.bullet"
        case "search": "magnifyingglass"
        case "edit": "pencil"
        case "layers": "square.3.layers.3d"
        case "code": "chevron.left.forwardslash.chevron.right"
        case "mic": "mic"
        default: "bubble.left"
        }
    }
}

// MARK: Finger gestures (src/lib/touch-gestures.ts)

enum GestureKind: String, CaseIterable, Sendable {
    case twoTap, threeTap, fourTap, twoDoubleTap, fingerDoubleTap, fingerHold

    /// GESTURES in touch-gestures.ts.
    var label: String {
        switch self {
        case .twoTap: "Two-finger tap"
        case .threeTap: "Three-finger tap"
        case .fourTap: "Four-finger tap"
        case .twoDoubleTap: "Two-finger double tap"
        case .fingerDoubleTap: "Finger double tap"
        case .fingerHold: "Finger press and hold"
        }
    }

    var hint: String {
        switch self {
        case .twoTap: "Tap two fingers anywhere."
        case .threeTap: "Tap three fingers anywhere."
        case .fourTap: "Tap four fingers anywhere. Turn off iPadOS multitasking gestures if the system takes it."
        case .twoDoubleTap: "Tap two fingers twice. While this is set, a two-finger tap waits a moment to see whether a second one follows."
        case .fingerDoubleTap: "Tap one finger twice on the page."
        case .fingerHold: "Hold one finger still on the page until the ring under it fills. How long and how still are under Fine-tune."
        }
    }
}

enum GestureAction: Equatable, Sendable {
    case none, undo, redo, previousTool, togglePanel, resetZoom, promptMenu, lassoHold
    case tool(ToolKind)

    init?(_ raw: String) {
        switch raw {
        case "none": self = .none
        case "undo": self = .undo
        case "redo": self = .redo
        case "previousTool": self = .previousTool
        case "togglePanel": self = .togglePanel
        case "resetZoom": self = .resetZoom
        case "promptMenu": self = .promptMenu
        case "lassoHold": self = .lassoHold
        default:
            guard raw.hasPrefix("tool:"), let k = ToolKind(rawValue: String(raw.dropFirst(5))) else { return nil }
            self = .tool(k)
        }
    }

    /// As stored (`GestureAction` in touch-gestures.ts).
    var raw: String {
        switch self {
        case .none: "none"
        case .undo: "undo"
        case .redo: "redo"
        case .previousTool: "previousTool"
        case .togglePanel: "togglePanel"
        case .resetZoom: "resetZoom"
        case .promptMenu: "promptMenu"
        case .lassoHold: "lassoHold"
        case .tool(let k): "tool:\(k.rawValue)"
        }
    }

    /// What Settings offers for each gesture (GESTURE_ACTIONS, `actionsFor`).
    static func choices(for g: GestureKind) -> [(GestureAction, String)] {
        var out: [(GestureAction, String)] = [(.none, "Nothing")]
        if g == .fingerHold { out.append((.lassoHold, "Lasso while held")) }
        out += [(.undo, "Undo"), (.redo, "Redo"), (.previousTool, "Switch to the previous tool"), (.tool(.pen), "Pen"),
                (.tool(.highlighter), "Highlighter"), (.tool(.eraser), "Eraser"), (.tool(.lasso), "Lasso"), (.tool(.text), "Text"),
                (.togglePanel, "Show or hide the side panel"), (.resetZoom, "Reset zoom"), (.promptMenu, "Prompt menu")]
        return out
    }

    var label: String {
        switch self {
        case .none: "Nothing"
        case .lassoHold: "Lasso"
        case .undo: "Undo"
        case .redo: "Redo"
        case .previousTool: "Previous tool"
        case .togglePanel: "Side panel"
        case .resetZoom: "Reset zoom"
        case .promptMenu: "Prompt menu"
        case .tool(let k): k.label
        }
    }
}

struct GestureBindings: Equatable, Sendable {
    var actions: [GestureKind: GestureAction] = GestureBindings.defaults

    static let defaults: [GestureKind: GestureAction] = [
        .twoTap: .undo, .threeTap: .redo, .fourTap: .none, .twoDoubleTap: .none, .fingerDoubleTap: .none, .fingerHold: .lassoHold,
    ]

    subscript(g: GestureKind) -> GestureAction { actions[g] ?? .none }

    init() {}

    init(json: JSONValue?) {
        for g in GestureKind.allCases {
            guard let raw = json?[g.rawValue]?.string, let a = GestureAction(raw) else { continue }
            // Lasso while held only makes sense for press and hold.
            if a == .lassoHold && g != .fingerHold { continue }
            actions[g] = a
        }
    }
}

/// How gestures are told apart (`GestureTuning`).
struct GestureTuning: Equatable, Sendable {
    var tapMs = 280.0
    var doubleMs = 300.0
    var holdMs = 250.0
    var slop = 10.0
    var pencilQuietMs = 800.0
    var showNote = true

    init() {}

    init(json: JSONValue?) {
        func num(_ key: String, _ range: ClosedRange<Double>, _ fallback: Double) -> Double {
            guard let v = json?[key]?.double, v.isFinite else { return fallback }
            return min(range.upperBound, max(range.lowerBound, v))
        }
        holdMs = num("holdMs", 200...1500, holdMs)
        slop = num("slop", 4...30, slop)
        tapMs = num("tapMs", 120...500, tapMs)
        doubleMs = num("doubleMs", 150...600, doubleMs)
        pencilQuietMs = num("pencilQuietMs", 0...2000, pencilQuietMs)
        if let b = json?["showNote"]?.bool { showNote = b }
    }
}

// MARK: Lasso (src/lib/lasso-settings.ts)

enum LassoAction: String, CaseIterable, Sendable {
    case delete, duplicate, copy, copyImage, crop, recolor, bigger, smaller, card, ask

    var label: String {
        switch self {
        case .delete: "Delete"
        case .duplicate: "Duplicate"
        case .copy: "Copy"
        case .copyImage: "Copy image"
        case .crop: "Crop"
        case .recolor: "Colour"
        case .bigger: "Bigger"
        case .smaller: "Smaller"
        case .card: "Make card"
        case .ask: "Ask AI"
        }
    }

    var symbol: String {
        switch self {
        case .delete: "trash"
        case .duplicate: "plus.square.on.square"
        case .copy: "doc.on.doc"
        case .copyImage: "photo.on.rectangle"
        case .crop: "crop"
        case .recolor: "paintpalette"
        case .bigger: "plus"
        case .smaller: "minus"
        case .card: "rectangle.on.rectangle.angled"
        case .ask: "bubble.left"
        }
    }
}

struct LassoSettings: Equatable, Sendable {
    enum Mode: String, Sendable { case touch, enclose }

    var lens = true
    var lensSize = 104.0
    var lensZoom = 2.0
    var mode = Mode.touch
    var order = LassoAction.allCases
    var hidden: [LassoAction] = []
    /// The lasso circle's diameter.
    var size = 52.0
    /// Bigger and Smaller scale by this percentage.
    var step = 25.0

    var visible: [LassoAction] { order.filter { !hidden.contains($0) } }

    init() {}

    init(json: JSONValue?) {
        guard let o = json else { return }
        func num(_ key: String, _ range: ClosedRange<Double>, _ fallback: Double) -> Double {
            guard let v = o[key]?.double, v.isFinite else { return fallback }
            return min(range.upperBound, max(range.lowerBound, v.rounded()))
        }
        if let b = o["lens"]?.bool { lens = b }
        lensSize = num("lensSize", 72...160, lensSize)
        lensZoom = num("lensZoom", 2...4, lensZoom)
        if let m = o["mode"]?.string.flatMap(Mode.init(rawValue:)) { mode = m }
        var order: [LassoAction] = []
        for v in o["order"]?.array ?? [] { if let a = v.string.flatMap(LassoAction.init(rawValue:)), !order.contains(a) { order.append(a) } }
        for a in LassoAction.allCases where !order.contains(a) { order.append(a) }
        self.order = order
        var hidden: [LassoAction] = []
        for v in o["hidden"]?.array ?? [] { if let a = v.string.flatMap(LassoAction.init(rawValue:)), !hidden.contains(a) { hidden.append(a) } }
        self.hidden = hidden
        size = num("size", 36...96, size)
        step = num("step", 5...100, step)
    }
}

// MARK: The whole set

struct DeviceSettings: Equatable, Sendable {
    var rail = RailLayout()
    var prompts = ChatPrompt.defaults
    var gestures = GestureBindings()
    var tuning = GestureTuning()
    var lasso = LassoSettings()
    var tool = ToolState()
    var sectionSpan = SectionSpan.section

    static let railKey = "padsync.rail"
    static let promptsKey = "padsync.prompts"
    static let gesturesKey = "padsync.gestures"
    static let tuningKey = "padsync.gestureTuning"
    static let lassoKey = "padsync.lasso"
    static let toolKey = "padsync.tool"
    static let sectionSpanKey = "padsync.sectionSpan"

    init() {}

    /// From the server's backup: each key's localStorage JSON string under `v`, with `at`.
    init(backup: JSONValue?) {
        func value(_ key: String) -> JSONValue? {
            guard let v = backup?[key]?["v"]?.string else { return nil }
            return try? JSONValue.parse(Data(v.utf8))
        }
        rail = RailLayout(json: value(Self.railKey))
        // Before the iPad had a visibility switch, a hidden web prompt button could
        // strand it there. Restore those layouts on read, including offline copies.
        // Honour later edits from either client without writing over the backup.
        let promptSwitchIntroduced: Int64 = 1_797_902_400_000 // 2026-12-22 01:20 UTC
        if (backup?[Self.railKey]?["at"]?.int ?? 0) < promptSwitchIntroduced {
            rail.showsPrompts = true
        }
        prompts = ChatPrompt.normalize(value(Self.promptsKey))
        gestures = GestureBindings(json: value(Self.gesturesKey))
        tuning = GestureTuning(json: value(Self.tuningKey))
        lasso = LassoSettings(json: value(Self.lassoKey))
        tool = ToolState(json: value(Self.toolKey))
        sectionSpan = value(Self.sectionSpanKey)?.string.flatMap(SectionSpan.init(rawValue:)) ?? .section
    }
}

/// Loads the settings (the server copy, else the last one seen, else the web's defaults) and
/// writes back the keys the app changes, stamped so the web app takes them as newer.
///
/// A change waits in `pending` (kept in UserDefaults, with when it was made) until the server has
/// it, so an edit made offline survives a relaunch and is sent when the network, the foreground or
/// a sign-in comes back. The server merges per setting by that time (worker/src/api/account.ts), so
/// only the changed settings are sent, without reading the copy first.
@MainActor @Observable
final class DeviceSettingsStore {
    static let shared = DeviceSettingsStore()
    /// This device's server copy: the iPad's, or the iPhone's own (plan D7), never the other's.
    static let prefKey = UIDevice.current.userInterfaceIdiom == .phone ? "device.phone" : "device.ipad"
    nonisolated static let cacheKey = "padsync.native.deviceSettings"
    nonisolated static let pendingKey = "padsync.native.deviceSettings.pending"

    /// One setting as the server keeps it: its localStorage JSON string and when it changed (ms).
    struct Entry: Equatable, Sendable {
        var v: String
        var at: Int64
        var json: JSONValue { .object(["v": .string(v), "at": .int(at)]) }
    }

    /// Sends a request: the response's body and status. Tests pass a stub.
    typealias Send = (URLRequest) async throws -> (Data, Int)

    private(set) var settings: DeviceSettings
    @ObservationIgnored private var backup: JSONValue?
    private(set) var pending: [String: Entry] = [:]
    @ObservationIgnored private var writeTask: Task<Void, Never>?
    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let send: Send
    @ObservationIgnored var onChange: (DeviceSettings) -> Void = { _ in }

    init(defaults: UserDefaults = .standard, send: @escaping Send = { req in
        let (data, res) = try await URLSession.shared.data(for: req)
        return (data, (res as? HTTPURLResponse)?.statusCode ?? 0)
    }) {
        self.defaults = defaults
        self.send = send
        var backup: JSONValue?
        var pending: [String: Entry] = [:]
        if let data = defaults.data(forKey: Self.cacheKey), let json = try? JSONValue.parse(data) { backup = json }
        if let data = defaults.data(forKey: Self.pendingKey), case .object(let o)? = try? JSONValue.parse(data) {
            for (k, e) in o { if let v = e["v"]?.string, let at = e["at"]?.int { pending[k] = Entry(v: v, at: at) } }
        }
        self.backup = backup
        self.pending = pending
        settings = DeviceSettings(backup: Self.overlay(backup, pending))
    }

    /// The server copy with the changes it doesn't have yet on top.
    private static func overlay(_ backup: JSONValue?, _ pending: [String: Entry]) -> JSONValue {
        var record: [String: JSONValue] = if case .object(let o)? = backup { o } else { [:] }
        for (k, e) in pending { record[k] = e.json }
        return .object(record)
    }

    private func savePending() {
        defaults.set(JSONValue.object(pending.mapValues(\.json)).serialized(), forKey: Self.pendingKey)
    }

    private func show(_ next: DeviceSettings) {
        guard next != settings else { return }
        settings = next
        onChange(next)
    }

    /// Sends what's waiting, then fetches the server copy (keeping the cached one when offline or
    /// signed out). Called on opening a notebook, coming to the foreground or online, and signing in.
    func refresh() async {
        if !pending.isEmpty { await flush() }
        guard let json = try? await fetch() else { return }
        backup = json
        defaults.set(json.serialized(), forKey: Self.cacheKey)
        // Changes made here that haven't reached the server yet stay.
        show(DeviceSettings(backup: Self.overlay(json, pending)))
    }

    func setTool(_ tool: ToolState) {
        guard tool != settings.tool else { return }
        settings.tool = tool
        write(DeviceSettings.toolKey, tool.json)
    }

    func setSectionSpan(_ span: SectionSpan) {
        guard span != settings.sectionSpan else { return }
        settings.sectionSpan = span
        write(DeviceSettings.sectionSpanKey, .string(span.rawValue))
    }

    /// The stored JSON of one setting (the server copy with changes not yet sent on top).
    func stored(_ key: String) -> JSONValue? {
        guard let v = Self.overlay(backup, pending)[key]?["v"]?.string else { return nil }
        return try? JSONValue.parse(Data(v.utf8))
    }

    /// Writes one setting whole (Settings' editors), keeping fields this app doesn't know when the
    /// value is an object built from `stored`.
    func set(_ key: String, _ value: JSONValue) {
        write(key, value)
        let next = DeviceSettings(backup: Self.overlay(backup, pending))
        guard next != settings else { return }
        settings = next
        onChange(next)
    }

    /// Changes some fields of an object setting, keeping the rest as stored.
    func patch(_ key: String, _ changes: [String: JSONValue?]) {
        var o = stored(key)?.object ?? [:]
        for (k, v) in changes { o[k] = v }
        set(key, .object(o))
    }

    func setRail(_ rail: RailLayout) {
        guard rail != settings.rail else { return }
        settings.rail = rail
        write(DeviceSettings.railKey, rail.json)
        onChange(settings)
    }

    /// Stamped now, kept on disk at once, sent after a couple of seconds (a tool change often comes
    /// with a colour change).
    private func write(_ key: String, _ value: JSONValue) {
        pending[key] = Entry(v: String(decoding: value.serialized(), as: UTF8.self), at: Int64(Date.now.timeIntervalSince1970 * 1000))
        savePending()
        writeTask?.cancel()
        writeTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            await self?.flush()
        }
    }

    /// Sends the waiting changes with their own times; the server keeps the newer of each. What it
    /// sends back is the merged copy. On failure everything stays waiting, on disk.
    func flush() async {
        let changes = pending
        guard !changes.isEmpty else { return }
        var req = await Server.request("/api/prefs")
        req.httpMethod = "PUT"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = JSONValue.object(["key": .string(Self.prefKey), "value": .object(changes.mapValues(\.json))]).serialized()
        guard let (data, code) = try? await send(req), code == 200 else { return }
        // A change made while this was out stays for the next send.
        for (key, entry) in changes where pending[key] == entry { pending[key] = nil }
        savePending()
        if let merged = (try? JSONValue.parse(data))?["prefs"]?[Self.prefKey] {
            backup = merged
            defaults.set(merged.serialized(), forKey: Self.cacheKey)
        }
        show(DeviceSettings(backup: Self.overlay(backup, pending)))
    }

    private func fetch() async throws -> JSONValue? {
        var req = await Server.request("/api/prefs")
        req.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        let (data, code) = try await send(req)
        guard code == 200 else { throw URLError(.userAuthenticationRequired) }
        let json = try JSONValue.parse(data)
        return json["prefs"]?[Self.prefKey] ?? .object([:])
    }
}
