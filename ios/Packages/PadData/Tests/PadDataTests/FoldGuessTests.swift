import Foundation
import PadModel
import Testing
@testable import PadData

/// A line opened before what it holds is here: about as much room, and what's written meanwhile stays by it.
@Suite struct FoldGuessTests {
    let body = "<details><summary>Slide</summary><p>One</p><details><summary>More</summary><p>Two</p></details></details><details open><summary>Shown</summary>x</details><details><summary>Answer</summary><p>Three</p></details>"
    private var keys: [String] { PageOpening.keys(["Slide", "More", "Shown", "Answer"]) }

    private func action(_ y: Double, _ h: Double, _ text: String, _ fold: SheetFold? = nil) -> ArtifactGeometry.Action {
        var data: [String: JSONValue] = ["text": .string(text), "row": .bool(true)]
        if let fold { data["fold"] = fold.json }
        return .init(kind: "fold", x: h > 0 ? 64 : 0, y: y, w: h > 0 ? 629 : 0, h: h, data: .object(data))
    }

    private var closed: ArtifactGeometry {
        .init(producer: "t", width: 1376, contentHeight: 900, snapshotHeight: 900, actions: [action(200, 44, "Slide"), action(0, 0, "More"), action(300, 30, "Shown"), action(500, 44, "Answer")])
    }
    /// What it turns out to be: the first holds 420, 100 of them in the line inside it.
    private var sheet: ArtifactGeometry {
        .init(producer: "t", width: 1376, contentHeight: 1620, snapshotHeight: 1620, actions: [
            action(200, 44, "Slide", .init(key: keys[0], y: 244, h: 420)), action(400, 44, "More", .init(key: keys[1], y: 444, h: 100, up: 0)),
            action(720, 30, "Shown"), action(920, 44, "Answer", .init(key: keys[3], y: 964, h: 300)),
        ])
    }

    @Test func opensRoomThatInkStaysIn() throws {
        let folds = PageOutline.folds(in: body)
        func guess(_ open: [Int: Double], _ rows: [FoldRow]) -> PageOpening {
            PageOpening(closed: closed, sheet: FoldGuess.sheet(of: closed, folds: folds, open: open), rows: rows)
        }
        let shut = guess([:], [])
        #expect(shut.isGuess && shut.grown == 0)
        // One that starts open is part of the page, with no line to tap.
        #expect(shut.lines().map(\.title) == ["Slide", "Answer"])
        #expect(shut.toggled(2, section: "s", ink: [], column: 757) == nil)

        // Saved as it would be with the sheet here.
        let row = try #require(shut.toggled(0, section: "s", ink: [], column: 757)), real = PageOpening(closed: closed, sheet: sheet, rows: [])
        #expect(row == real.toggled(0, section: "s", ink: [], column: 757))

        let open = guess([0: 350], [row])
        #expect(open.grown == 350)
        let line = try #require(open.lines().first)
        #expect(line.open && line.top == 244 && line.height == 350)
        #expect(open.lines().first { $0.title == "Answer" }?.y == 850)
        #expect(open.geometry().contentHeight == 1250)

        // Written in the room, then below it; then the sheet comes, 30 shorter.
        let on = open.locate(300), under = open.locate(700)
        #expect(on.owner == row.id && on.y == 56 && under.owner.isEmpty && under.y == 350)
        let here = PageOpening(closed: closed, sheet: sheet, rows: [row])
        #expect(!here.isGuess && here.grown == 320)
        #expect(here.place(on.owner, on.y) == 300 && here.place(under.owner, under.y) == 670)
    }

    /// HTML that has other drop-downs than were laid out only gives the room.
    @Test func takesAPageThatDoesNotMatch() {
        let row = FoldRow(id: FoldRow.id(section: "s", key: keys[3]), key: keys[3], open: true, at: 544)
        let open = PageOpening(closed: closed, sheet: FoldGuess.sheet(of: closed, folds: [], open: [3: 200]), rows: [row])
        #expect(open.grown == 200 && open.lines().filter(\.open).map(\.title) == ["Answer"])
    }
}
