import Foundation
import Testing
import UIKit
@testable import padSync

/// The tool circle and the dial it grows into (Controls/Dial.swift, ToolCircles.swift).
@MainActor
struct DialTests {
    nonisolated static let landscape = CGSize(width: 1376, height: 1032)

    /// A notebook's worth of controls that remembers what they did.
    @MainActor final class Desk {
        var tool = ToolState()
        var prompts = ChatPrompt.defaults
        var sent: [String] = []
        var did: [String] = []
        var undoable = true
        var trouble: String?
        var page = PageStatus(title: "Page 3 of 12", canMoveUp: true, canMoveDown: true, canDelete: true)
        var clock: TimeInterval = 100
        let overlay: ControlsOverlay

        init(rail: RailLayout = RailLayout(), size: CGSize = DialTests.landscape) {
            weak var desk: Desk?
            overlay = ControlsOverlay(actions: ControlsActions(
                tool: { desk?.tool ?? ToolState() }, setTool: { desk?.tool = $0 }, undo: { desk?.did.append("undo") }, redo: { desk?.did.append("redo") },
                canUndo: { desk?.undoable ?? false }, canRedo: { false }, prompts: { desk?.prompts ?? [] }, sendPrompt: { desk?.sent.append($0.id) },
                close: { desk?.did.append("library") }, contents: { desk?.did.append("contents") }, syncTrouble: { desk?.trouble },
                newPage: { desk?.did.append("new page") }, page: { desk?.page ?? PageStatus() }, doPage: { desk?.did.append("\($0)") }, layersMenu: { UIMenu() }, sectionSpan: { .section }, setSectionSpan: { _ in }, switchLassoShape: { LassoShape.rectangle.toggle(); desk?.did.append("lasso") }, pressDialogue: { desk?.did.append("dialogue") }
            ), rail: rail)
            desk = self
            overlay.frame = CGRect(origin: .zero, size: size)
            overlay.layoutIfNeeded()
            overlay.refreshTool()
            overlay.dialPress.now = { [weak self] in self?.clock ?? 0 }
        }

        var press: DialPress { overlay.dialPress }
        var home: CGPoint { overlay.toolCircle.center }

        func tap() {
            press.began(at: home)
            press.ended(at: home)
        }

        /// Presses the circle, points at `item`, then after `wait` goes on to `option` on its ring.
        func drag(to item: DialAction, wait: TimeInterval, option: DialAction? = nil, reach: CGFloat = DialGeometry.innerRadius) throws {
            let c = home
            press.began(at: c)
            press.moved(to: CGPoint(x: c.x + 12, y: c.y))
            let d = try #require(press.dial)
            let i = try #require(d.items.firstIndex { $0.action == item })
            var p = DialGeometry.point(d.angles[i], center: c, radius: reach)
            press.moved(to: p)
            clock += wait
            press.moved(to: p)
            if let option {
                let now = try #require(press.dial)
                let j = try #require(now.options.firstIndex { $0.action == option })
                p = DialGeometry.point(now.optionAngles[j], center: c, radius: DialGeometry.outerRadius)
                press.moved(to: p)
            }
            press.ended(at: p)
        }

        /// Taps an item of the open dial, wherever it is on screen.
        func tapItem(_ action: DialAction) throws {
            let v = try #require(overlay.dialView)
            let s = v.state
            let at = s.items.firstIndex { $0.action == action }.map { DialGeometry.point(s.angles[$0], center: s.center, radius: DialGeometry.innerRadius) }
                ?? s.options.firstIndex { $0.action == action }.map { DialGeometry.point(s.optionAngles[$0], center: s.center, radius: DialGeometry.outerRadius) }
            let p = try #require(at)
            let button = try #require(overlay.hitTest(p, with: nil) as? DialButton)
            #expect(button.item.action == action)
            button.sendActions(for: .primaryActionTriggered)
        }
    }

    @Test func oneCircleSitsAtTheMiddleOfTheLeftEdge() {
        let desk = Desk()
        #expect(desk.home == CGPoint(x: 42, y: 516))
        #expect(desk.overlay.subviews.filter { $0 is PressView }.count == 1)
        #expect(desk.overlay.hitTest(desk.home, with: nil) === desk.overlay.toolCircle)
        #expect(desk.overlay.dialView == nil)
    }

    @Test func writingKeepsTheTopClearAndTheToolCircleSteady() throws {
        let db = try AppDatabase.inMemory()
        let context = EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db))
        let editor = NotebookViewController(context: context)
        defer { editor.stop() }
        editor.view.frame = CGRect(origin: .zero, size: Self.landscape)
        editor.view.layoutIfNeeded()
        let overlay = try #require(editor.overlay)
        #expect(!overlay.subviews.contains { $0 is ReaderBar })
        #expect(overlay.isOnPage(CGPoint(x: overlay.bounds.midX, y: 32)))
        #expect(editor.scrollView.contentInset.top == 0)
        let canvas = UIView()
        #expect(overlay.toolCircle.alpha == 1)
        context.inking.insert(ObjectIdentifier(canvas))
        #expect(overlay.toolCircle.alpha == 1)
        context.inking.remove(ObjectIdentifier(canvas))
        #expect(overlay.toolCircle.alpha == 1)
    }

    @Test func readOnlyNotebooksKeepTheirNavigationAboveThePage() throws {
        let db = try AppDatabase.inMemory()
        let reader = NotebookViewController(context: EditorContext(notebookId: "n", database: db, sync: SyncEngine(db: db), readOnly: true))
        defer { reader.stop() }
        reader.view.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        reader.view.layoutIfNeeded()
        let bar = try #require(reader.view.subviews.first { $0 is ReaderBar })
        #expect(!bar.isHidden && bar.frame.maxY <= reader.scrollView.frame.minY)
    }

    @Test func aTapOpensTheToolsWithTheCurrentOnesColoursAndSizes() throws {
        let desk = Desk()
        desk.tap()
        let s = try #require(desk.overlay.dialView?.state)
        #expect(s.sticky)
        #expect(s.items.map(\.action) == [.tool(.pen), .tool(.highlighter), .tool(.eraser), .tool(.painter), .tool(.lasso), .tool(.text), .ask, .dialogue, .more])
        #expect(s.options.count == ToolState.penColors.count + ToolState.penSizes.count)
        #expect(s.options.filter(\.current).map(\.action) == [.color("#111827"), .size(3.4)])
        // A second tap on the circle closes it.
        desk.tap()
        #expect(desk.overlay.dialView == nil)
    }

    @Test func tappingThroughTheDialKeepsItOpenUntilNothingIsLeftToChoose() throws {
        let desk = Desk()
        desk.tap()
        try desk.tapItem(.tool(.highlighter))
        #expect(desk.tool.kind == .highlighter)
        try desk.tapItem(.color("#f472b6"))
        #expect(desk.tool.hlColor == "#f472b6")
        #expect(desk.overlay.dialView?.state.options.first { $0.current }?.action == .color("#f472b6"))
        try desk.tapItem(.more)
        try desk.tapItem(.undo)
        try desk.tapItem(.undo)
        #expect(desk.did == ["undo", "undo"] && desk.overlay.dialView != nil)
        try desk.tapItem(.library)
        #expect(desk.did.last == "library" && desk.overlay.dialView == nil)
    }

    @Test func moreHoldsOnlyWhatIsWantedWhileWriting() throws {
        let desk = Desk()
        let more = { try #require(desk.overlay.dialItems().last) }
        #expect(try more().options.map(\.action) == [.library, .contents, .page, .newPage, .redo, .undo])
        // Nothing to say while edits save.
        #expect(try more().header == nil)
        desk.trouble = "Offline"
        #expect(try more().header == "Offline")
        desk.tap()
        try desk.tapItem(.more)
        try desk.tapItem(.contents)
        #expect(desk.did == ["contents"] && desk.overlay.dialView == nil)
        // A new page is one stroke.
        try desk.drag(to: .more, wait: 0.2, option: .newPage)
        #expect(desk.did == ["contents", "new page"] && desk.overlay.dialView == nil)
    }

    @Test func pageOpensInMoresPlaceWithOnlyWhatApplies() throws {
        let desk = Desk()
        desk.tap()
        try desk.tapItem(.more)
        let page = try #require(desk.overlay.dialView?.state.options.firstIndex { $0.action == .page })
        let place = try #require(desk.overlay.dialView?.state.optionAngles[page])
        try desk.tapItem(.page)
        let s = try #require(desk.overlay.dialView?.state)
        #expect(s.options.map(\.label) == ["Delete", "Paper", "Layers", "History", "Move up", "Move down"])
        #expect(s.items[s.shown].action == .more && s.items[s.shown].title == "Page 3 of 12")
        // A second tap in the same place opens something; it doesn't change the page.
        let under = DialGeometry.pickOption(s.options, angles: s.optionAngles, center: s.center, at: DialGeometry.point(place, center: s.center, radius: DialGeometry.outerRadius))
        #expect(s.options[under].action == .pageAction(.layers))
        // Moves repeat, and the name keeps up.
        try desk.tapItem(.pageAction(.moveUp))
        desk.page = PageStatus(title: "Page 1 of 12", canMoveDown: true, canDelete: true, hasPDF: true, canPaste: true)
        desk.overlay.refreshDial()
        let now = try #require(desk.overlay.dialView?.state)
        #expect(now.items[now.shown].title == "Page 1 of 12")
        #expect(now.options.map(\.label) == ["Delete", "Paper", "Layers", "History", "Material", "Paste", "Move up", "Move down"])
        #expect(now.options.filter { !$0.enabled }.map(\.label) == ["Move up"])
        // More goes back.
        try desk.tapItem(.more)
        #expect(desk.overlay.dialView?.state.options.count == 6)
        // Letting go of a drag on Page opens it to be tapped. The rest are done once.
        try desk.drag(to: .more, wait: 0.2, option: .page)
        try desk.tapItem(.pageAction(.delete))
        #expect(desk.did == ["moveUp", "delete"] && desk.overlay.dialView == nil)
        // The dial opens at More's own ring the next time, and a notebook's only page can't go anywhere.
        desk.page = PageStatus(title: "Page 1 of 1")
        desk.overlay.openDial(.more)
        #expect(desk.overlay.dialView?.state.options.count == 6)
        try desk.tapItem(.page)
        #expect(desk.overlay.dialView?.state.options.map(\.label) == ["Paper", "Layers", "History"])
    }

    @Test func aNoteOffersUndoClearOfTheBookBar() throws {
        let desk = Desk(), note = desk.overlay.note
        let bar = BookBar()
        desk.overlay.addSubview(bar)
        bar.frame = CGRect(x: 308, y: 10, width: 760, height: BookBar.height)
        bar.isHidden = false
        note.bookBar = bar
        note.show("Page deleted", seconds: 5) { desk.did.append("restored") }
        #expect(note.text == "Page deleted   Undo" && !note.frame.intersects(bar.frame))
        #expect(desk.overlay.hitTest(note.center, with: nil) === note)
        // A plain note is only read: a touch goes through it to the page.
        note.show("Pasted")
        #expect(desk.overlay.hitTest(note.center, with: nil) !== note)
    }

    /// Page's fullest ring: every name whole, on screen and clear of the others, at each dock.
    @Test(arguments: [CGSize(width: 1376, height: 1032), CGSize(width: 1032, height: 1376), CGSize(width: 1133, height: 744), CGSize(width: 480, height: 744)])
    func pagesNamesFitAtEveryDock(size: CGSize) throws {
        for dock in [RailLayout.Dock.left, .right, .bottom] {
            for align in [RailLayout.Align.start, .center, .end] {
                var rail = RailLayout()
                rail.dock = dock
                rail.align = align
                let desk = Desk(rail: rail, size: size)
                desk.page = PageStatus(title: "Page 3 of 12", canMoveUp: true, canMoveDown: true, canDelete: true, hasPDF: true, canPaste: true)
                for page in [false, true] {
                    desk.overlay.openDial(.more, page: page)
                    let v = try #require(desk.overlay.dialView)
                    let points = v.state.optionAngles.map { DialGeometry.point($0, center: v.state.center, radius: DialGeometry.outerRadius) }
                    for (a, b) in zip(points, points.dropFirst()) { #expect(hypot(a.x - b.x, a.y - b.y) >= DialGeometry.itemSize) }
                    let labels = v.subviews.compactMap { $0 as? PaddedLabel }.filter { !$0.isHidden && $0.text != nil }
                    #expect(labels.count == points.count)
                    for (i, l) in labels.enumerated() {
                        let at = "\(dock) \(align) \(size) \(l.text ?? "")"
                        let frame = CGRect(x: l.center.x - l.bounds.width / 2, y: l.center.y - l.bounds.height / 2, width: l.bounds.width, height: l.bounds.height)
                        #expect(CGRect(origin: .zero, size: size).contains(frame), "\(at)")
                        #expect(l.bounds.width >= l.sizeThatFits(CGSize(width: 220, height: 22)).width, "\(at) is cut off")
                        for o in labels[(i + 1)...] {
                            let other = CGRect(x: o.center.x - o.bounds.width / 2, y: o.center.y - o.bounds.height / 2, width: o.bounds.width, height: o.bounds.height)
                            #expect(!frame.intersects(other), "\(at) over \(o.text ?? "")")
                        }
                    }
                }
            }
        }
    }

    /// One tap flips freehand and rectangle, and the dial goes back to the tool in use.
    @Test func tappingTheLassoFlipsItsShapeAndKeepsTheTool() throws {
        let saved = LassoShape.rectangle
        defer { LassoShape.rectangle = saved }
        LassoShape.rectangle = false
        let desk = Desk()
        desk.tool.kind = .highlighter
        desk.tap()
        try desk.tapItem(.more)
        for rectangle in [true, false] {
            try desk.tapItem(.tool(.lasso))
            #expect(LassoShape.rectangle == rectangle && desk.tool.kind == .highlighter)
            let s = try #require(desk.overlay.dialView?.state)
            #expect(s.items[s.shown].action == .tool(.highlighter))
            #expect(s.items.first { $0.action == .tool(.lasso) }?.symbol == LassoShape.symbol)
        }
        // A drag does the same, and closes as it does for any tool.
        try desk.drag(to: .tool(.lasso), wait: 0.2)
        #expect(LassoShape.rectangle && desk.tool.kind == .highlighter && desk.overlay.dialView == nil)
        #expect(desk.did == ["lasso", "lasso", "lasso"])
    }

    /// Only the tool in use is marked when the dial opens: Ask AI looks like the rest until picked.
    @Test func askAILooksLikeTheRestUntilItsPicked() throws {
        let desk = Desk()
        desk.tap()
        let buttons = { desk.overlay.dialView?.subviews.compactMap { $0 as? DialButton } ?? [] }
        let button = { (a: DialAction) in try #require(buttons().first { $0.item.action == a }) }
        var ask = try button(.ask), more = try button(.more)
        #expect(ask.look == .plain && ask.tintColor == more.tintColor)
        try desk.tapItem(.ask)
        ask = try button(.ask)
        more = try button(.more)
        #expect(ask.look == .chosen && ask.tintColor != more.tintColor)
    }

    @Test func oneDragPicksAToolAndItsColour() throws {
        let desk = Desk()
        desk.tool.kind = .eraser
        try desk.drag(to: .tool(.pen), wait: 0.2, option: .color("#dc2626"))
        #expect(desk.tool.kind == .pen && desk.tool.penColor == "#dc2626")
        #expect(desk.overlay.dialView == nil)
    }

    @Test func aFlickPicksTheToolAloneHoweverFarItGoes() throws {
        let desk = Desk()
        try desk.drag(to: .tool(.eraser), wait: 0.05, reach: 260)
        #expect(desk.tool.kind == .eraser && desk.tool.eraserSize == ToolState().eraserSize)
        // Towards Ask AI it opens the prompts and sends nothing.
        try desk.drag(to: .ask, wait: 0.05, reach: 260)
        #expect(desk.sent.isEmpty)
        #expect(desk.overlay.dialView?.state.sticky == true)
        #expect(desk.overlay.dialView?.state.options.map(\.action) == desk.prompts.map { .prompt($0.id) })
    }

    @Test func aPromptIsOneDragOrThreeTaps() throws {
        let desk = Desk()
        try desk.drag(to: .ask, wait: 0.2, option: .prompt("hint"))
        #expect(desk.sent == ["hint"] && desk.overlay.dialView == nil)
        desk.tap()
        try desk.tapItem(.ask)
        try desk.tapItem(.prompt("check"))
        #expect(desk.sent == ["hint", "check"] && desk.overlay.dialView == nil)
    }

    @Test func comingBackToTheCircleOrPastARingsEndPicksNothing() throws {
        let desk = Desk()
        let c = desk.home, before = desk.tool
        desk.press.began(at: c)
        desk.press.moved(to: CGPoint(x: c.x + 100, y: c.y))
        desk.press.moved(to: c)
        desk.press.ended(at: CGPoint(x: c.x + 15, y: c.y))
        #expect(desk.tool == before && desk.overlay.dialView == nil)

        // Around the second ring to where the pen's options have run out.
        desk.press.began(at: c)
        desk.press.moved(to: DialGeometry.point(-98, center: c, radius: DialGeometry.innerRadius))
        desk.clock += 0.2
        desk.press.moved(to: DialGeometry.point(-98, center: c, radius: DialGeometry.outerRadius))
        let past = DialGeometry.point(100, center: c, radius: DialGeometry.outerRadius)
        desk.press.moved(to: past)
        #expect(desk.press.dial?.locked == true && desk.press.dial?.option == -1)
        desk.press.ended(at: past)
        #expect(desk.tool == before && desk.overlay.dialView == nil)
    }

    @Test func whatIsOffCantBePicked() throws {
        let desk = Desk()
        desk.undoable = false
        try desk.drag(to: .more, wait: 0.2, option: .undo)
        #expect(desk.did.isEmpty)
    }

    @Test func theCircleStopsTheAIWhileItSpeaks() {
        let desk = Desk()
        desk.overlay.setDialogue(on: true, phase: "speaking")
        #expect(desk.overlay.toolCircle.accessibilityLabel == "Interrupt the AI")
        desk.tap()
        #expect(desk.did == ["dialogue"] && desk.overlay.dialView == nil)
        // Listening, it's the tools again.
        desk.overlay.setDialogue(on: true, phase: "listening")
        desk.tap()
        #expect(desk.did == ["dialogue"] && desk.overlay.dialView != nil)
        #expect(desk.overlay.dialView?.state.items.first { $0.action == .dialogue }?.current == true)
    }

    @Test func aHiddenPromptButtonAndToolsLeaveTheDial() throws {
        var rail = RailLayout()
        rail.hidden = ["prompts", "dialogue", "painter", "text"]
        let desk = Desk(rail: rail)
        #expect(desk.overlay.dialItems().map(\.action) == [.tool(.pen), .tool(.highlighter), .tool(.eraser), .tool(.lasso), .more])
    }

    @Test func theSavedPromptsAreTheOnesAsked() throws {
        let desk = Desk()
        desk.prompts = ChatPrompt.normalize(try JSONValue.parse(Data(#"[{"id":"custom","label":"My hint","text":"Give a hint"}]"#.utf8)))
        desk.tap()
        try desk.tapItem(.ask)
        #expect(desk.overlay.dialView?.state.options.map(\.label) == ["My hint"])
    }

    /// Every item is whole on screen and none overlap, at each dock and in small windows.
    @Test(arguments: [CGSize(width: 1376, height: 1032), CGSize(width: 1032, height: 1376), CGSize(width: 1133, height: 744), CGSize(width: 480, height: 744)])
    func theDialFitsAtEveryDock(size: CGSize) throws {
        for dock in [RailLayout.Dock.left, .right, .bottom] {
            for align in [RailLayout.Align.start, .center, .end] {
                var rail = RailLayout()
                rail.dock = dock
                rail.align = align
                let desk = Desk(rail: rail, size: size)
                for shown in [DialAction.tool(.pen), .ask, .more] {
                    desk.overlay.openDial(shown)
                    let s = try #require(desk.overlay.dialView?.state)
                    let inner = s.angles.map { DialGeometry.point($0, center: s.center, radius: DialGeometry.innerRadius) }
                    let outer = s.optionAngles.map { DialGeometry.point($0, center: s.center, radius: DialGeometry.outerRadius) }
                    for p in inner + outer {
                        #expect(CGRect(origin: .zero, size: size).insetBy(dx: 19, dy: 19).contains(p), "\(dock) \(align) \(shown) at \(p)")
                    }
                    for ring in [inner, outer] {
                        for (a, b) in zip(ring, ring.dropFirst()) { #expect(hypot(a.x - b.x, a.y - b.y) >= DialGeometry.itemSize) }
                    }
                }
            }
        }
    }
}
