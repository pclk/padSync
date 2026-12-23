import AppKit
import PadData
import PadModel
import XCTest
@testable import padSync

/// ⌘K: what matches and in what order, the keys, the page index, approved AI steps and routines.
@MainActor
final class PaletteTests: XCTestCase {
    private struct StubTransport: SyncTransport {
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) { (Data("{}".utf8), 200) }
    }

    private static func stamp(_ n: Int) -> String { String(format: "%013ld-0000-test", 1_700_000_000_000 + n) }

    private func entity(_ id: String, _ kind: Entity.Kind, notebook: String = "", parent: String = "", _ data: [String: JSONValue], at: Int = 0) -> Entity {
        Entity(id: id, kind: kind, notebookId: notebook, parentId: parent, data: .object(data), hlc: Self.stamp(at), deleted: false, dirty: false)
    }

    private func row(_ id: String, _ title: String, _ group: PaletteItem.Group = .notebooks, subtitle: String? = nil, hidden: Bool = false) -> PaletteItem {
        PaletteItem(id, title, subtitle: subtitle, icon: "doc", group: group, hidden: hidden, effect: .run {})
    }

    /// A course with two notebooks, a folder, and one notebook at the top.
    private func library() async throws -> MacAppModel {
        let db = try AppDatabase.inMemory()
        try db.save([
            entity("la", .folder, ["name": .string("Linear Algebra"), "course": .object(["code": .string("MA1522")])]),
            entity("archive", .folder, ["name": .string("Archive")]),
            entity("w3", .notebook, ["title": .string("Week 3 Lesson"), "folderId": .string("la"), "createdAt": .int(1)]),
            entity("w5", .notebook, ["title": .string("Week 5 Lesson"), "folderId": .string("la"), "createdAt": .int(2)]),
            entity("notes", .notebook, ["title": .string("Loose notes"), "createdAt": .int(3)]),
            entity("w3-p1", .section, notebook: "w3", ["title": .string("Bases"), "order": .int(0), "blocks": .array([])]),
        ])
        let app = MacAppModel(store: MacStore(database: db, transport: StubTransport()), webController: WebController())
        for _ in 0..<200 where app.library.snapshot.notebooks.count < 3 || app.library.snapshot.folders.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        return app
    }

    private func settle(_ done: () -> Bool) async throws {
        for _ in 0..<200 where !done() { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(done())
    }

    // MARK: Matching

    private func score(_ query: String, _ title: String, _ extra: String = "") -> Double? {
        PaletteMatcher.score(.init(query), .init(title, extra: extra))
    }

    func testPartialWordsInitialsAndTyposMatch() {
        for query in ["lin alg", "linalg", "LINEAR", "algebra linear", "la", "linaer", "algbra"] {
            XCTAssertNotNil(score(query, "Linear Algebra"), query)
        }
        XCTAssertNotNil(score("linalg w5", "Week 5 Lesson", "Linear Algebra"))
        XCTAssertNotNil(score("resume", "Résumé"))
        XCTAssertNil(score("calculus", "Linear Algebra"))
        XCTAssertNil(score("linear physics", "Linear Algebra"), "every word has to match something")
        XCTAssertNil(score("cat", "Dog"), "short words get no typos")
    }

    func testAWeekNumberIsThatWeekOnly() {
        for query in ["w5", "wk 5", "week5", "week 05"] {
            XCTAssertNotNil(score(query, "Week 5 Lesson"), query)
            XCTAssertNil(score(query, "Week 15 Lesson"), query)
        }
    }

    func testCloserTitlesScoreHigher() throws {
        let exact = try XCTUnwrap(score("cards", "Cards"))
        let start = try XCTUnwrap(score("cards", "Cards due today"))
        let place = try XCTUnwrap(score("cards", "Review", "cards"))
        let typo = try XCTUnwrap(score("crads", "Cards"))
        XCTAssertGreaterThan(exact, start)
        XCTAssertGreaterThan(start, place)
        XCTAssertGreaterThan(start, typo)
    }

    func testTheMatchingLineIsCutAroundTheWords() {
        XCTAssertEqual(PaletteMatcher.line(in: "First\nA basis spans the space\nLast", matching: "BASIS spans"), "A basis spans the space")
        let long = String(repeating: "word ", count: 60) + "eigenvalue " + String(repeating: "tail ", count: 60)
        let line = PaletteMatcher.line(in: long, matching: "eigenvalue") ?? ""
        XCTAssertTrue(line.hasPrefix("…") && line.hasSuffix("…") && line.contains("eigenvalue"), line)
        XCTAssertLessThan(line.count, 120)
        XCTAssertNil(PaletteMatcher.line(in: "nothing here", matching: "basis"))
    }

    func testUseRaisesARowAndFadesAway() throws {
        let store = try XCTUnwrap(UserDefaults(suiteName: "palette-usage-test"))
        defer { store.removePersistentDomain(forName: "palette-usage-test") }
        var usage = PaletteUsage()
        for _ in 0..<3 { usage.note("notes", query: "", now: 1000) }
        usage.note("week", query: "Le Notes", now: 1001)
        XCTAssertGreaterThan(usage.boost("notes", query: "", now: 1001), usage.boost("week", query: "", now: 1001))
        XCTAssertGreaterThan(usage.boost("week", query: "le  notes", now: 1001), 40, "picked last time for these words")
        XCTAssertEqual(usage.weight("notes", now: 1000 + PaletteUsage.halfLife), 1.5, accuracy: 0.01)
        XCTAssertEqual(usage.recent(limit: 1), ["week"])
        usage.save(store)
        XCTAssertEqual(PaletteUsage.read(store), usage)
    }

    // MARK: The list

    func testTheFirstListStartsWithThisScreenAndHidesTheRest() {
        var usage = PaletteUsage()
        usage.note("used", query: "", now: 1)
        let items = [row("go", "Library", .go), row("here", "Go to page…", .here), row("quiet", "Fit width", .here, hidden: true), row("used", "Week 3"), row("other", "Week 4")]
        let screen = PaletteModel.arrange(items, query: "", usage: usage, root: true, expanded: [])
        XCTAssertEqual(screen.map(\.group), [.here, .recent, .go])
        XCTAssertEqual(screen.map { $0.items.map(\.id) }, [["here"], ["used"], ["go"]])
        let list = PaletteModel.arrange(items, query: "", usage: usage, root: true, expanded: [], recentFirst: true)
        XCTAssertEqual(list.first?.group, .recent)
        // Typed for, a hidden row is there.
        XCTAssertEqual(PaletteModel.arrange(items, query: "fit", usage: usage, root: true, expanded: []).flatMap(\.items).map(\.id), ["quiet"])
    }

    func testGroupsFollowTheirBestRowAndLongOnesAreCut() {
        let many = (1...20).map { row("n\($0)", "Lesson \($0)") }
        let sections = PaletteModel.arrange(many + [row("go", "Lesson", .go)], query: "lesson", usage: .init(), root: true, expanded: [])
        XCTAssertEqual(sections.map(\.group), [.go, .notebooks])
        XCTAssertEqual(sections[1].items.count, 7)
        XCTAssertEqual(sections[1].items.last?.title, "Show all 20 in Notebooks and folders")
        XCTAssertEqual(PaletteModel.arrange(many, query: "lesson", usage: .init(), root: true, expanded: [.notebooks]).first?.items.count, 20)
    }

    func testTypingFindsANotebookThroughItsCourseAndTabGoesInside() async throws {
        let app = try await library()
        app.paletteOpen = true
        defer { app.paletteOpen = false }
        let palette = app.palette
        palette.query = "linalg w5"
        XCTAssertEqual(palette.current?.title, "Week 5 Lesson")
        palette.query = "linear algebra"
        XCTAssertNotNil(palette.current?.inside)
        palette.press(.enter)
        XCTAssertEqual(palette.levels.count, 1)
        palette.query = "lesson"
        XCTAssertEqual(Set(palette.rows.filter { $0.group == .notebooks }.map(\.title)), ["Week 3 Lesson", "Week 5 Lesson"])
        palette.press(.back)
        XCTAssertEqual(palette.query, "linear algebra", "Esc goes back to what was typed")
        palette.press(.back)
        XCTAssertFalse(app.paletteOpen)
    }

    func testMovingFromTheActionsCanBeUndone() async throws {
        let app = try await library()
        app.paletteOpen = true
        let palette = app.palette
        palette.query = "loose notes"
        palette.press(.actions)
        palette.query = "move"
        palette.press(.submit)
        palette.query = "archive"
        palette.press(.submit)
        XCTAssertFalse(app.paletteOpen)
        XCTAssertEqual(try app.library.fetchEntity("notes")?.data["folderId"]?.string, "archive")
        app.undoLast()
        XCTAssertEqual(try app.library.fetchEntity("notes")?.data["folderId"]?.string ?? "", "")
        XCTAssertNil(app.receipt)
    }

    /// Archived folders stay out of every list and lookup. Tab on the Archive looks in there.
    func testAnArchivedFolderIsFoundOnlyInTheArchive() async throws {
        let app = try await library()
        let palette = app.palette
        try await palette.search.update()
        app.paletteOpen = true
        palette.query = "linear algebra"
        palette.press(.actions)
        palette.query = "archive"
        palette.press(.submit)
        XCTAssertEqual(app.receipt?.message, "Archived “Linear Algebra”")
        try await settle { app.library.snapshot.archivedIds == ["la"] }

        app.paletteOpen = true
        palette.query = "week 3 lesson"
        XCTAssertFalse(palette.rows.contains { $0.id == "n-w3" })
        palette.query = "bases"
        try await settle { !palette.searching }
        XCTAssertFalse(palette.rows.contains { $0.id == "p-w3-p1" }, "nor its pages")
        XCTAssertTrue(palette.folders(matching: "linear").isEmpty, "nor as somewhere to move to")

        palette.query = "archive"
        palette.selected = "go-archive"
        palette.press(.enter)
        XCTAssertEqual(palette.rows.map(\.id), ["f-la"])
        palette.query = "bases"
        try await settle { palette.rows.contains { $0.id == "p-w3-p1" } }
        palette.query = ""
        palette.press(.actions)
        palette.query = "unarchive"
        palette.press(.submit)
        try await settle { app.library.snapshot.archivedIds.isEmpty }
        XCTAssertTrue(palette.rootItems().contains { $0.id == "n-w3" })
    }

    // MARK: Words that say everything

    func testOneLineCommands() {
        XCTAssertEqual(PaletteLanguage.parse("page 12"), .page(12))
        XCTAssertEqual(PaletteLanguage.parse("p12"), .page(12))
        XCTAssertNil(PaletteLanguage.parse("page"))
        XCTAssertEqual(PaletteLanguage.parse("new notebook Week 7 in Linear Algebra"), .create(.notebook, text: "Week 7 in Linear Algebra"))
        XCTAssertEqual(PaletteLanguage.parse("add a card What? | This"), .create(.card, text: "What? | This"))
        XCTAssertNil(PaletteLanguage.parse("new week 7"))
        XCTAssertEqual(PaletteLanguage.parse("move to Archive"), .move("Archive"))
        XCTAssertEqual(PaletteLanguage.parse("rename to Week 8"), .rename("Week 8"))
    }

    func testAPlaceIsOnlyOneThatExists() {
        let find: (String) -> String? = { $0 == "Linear Algebra" ? "la" : nil }
        let known = PaletteLanguage.place(in: "Notes in class in Linear Algebra", find: find)
        XCTAssertEqual(known.title, "Notes in class")
        XCTAssertEqual(known.place, "la")
        let unknown = PaletteLanguage.place(in: "Notes in class", find: find)
        XCTAssertEqual(unknown.title, "Notes in class")
        XCTAssertNil(unknown.place)
        XCTAssertEqual(PaletteLanguage.card("What is a basis? | Independent and spanning").back, "Independent and spanning")
    }

    func testQuestionsAndInstructionsGoToTheAI() {
        XCTAssertTrue(PaletteLanguage.isRequest("what is a basis?"))
        XCTAssertTrue(PaletteLanguage.isRequest("file all week 3 notebooks"))
        XCTAssertTrue(PaletteLanguage.isInstruction("file all week 3 notebooks"))
        XCTAssertFalse(PaletteLanguage.isInstruction("why does this move"))
        XCTAssertFalse(PaletteLanguage.isRequest("week 3 lesson"))
    }

    func testKeysActOnRowsOnlyWhenTheyShould() {
        func act(_ key: UInt16, _ held: NSEvent.ModifierFlags = [], _ change: (inout PaletteKeys.State) -> Void = { _ in }) -> PaletteKeys.Action? {
            var state = PaletteKeys.State()
            change(&state)
            return PaletteKeys.action(key: key, modifiers: held, state: state)
        }
        XCTAssertEqual(act(125), .down)
        XCTAssertEqual(act(125, .option), .nextGroup)
        XCTAssertEqual(act(36, .command), .askAI)
        XCTAssertEqual(act(48), .enter)
        XCTAssertEqual(act(48, .shift), .back)
        XCTAssertEqual(act(124), .actions)
        XCTAssertNil(act(124) { $0.atEnd = false }, "→ moves the caret inside the words")
        XCTAssertNil(act(51) { $0.empty = false; $0.deep = true }, "Backspace deletes a letter")
        XCTAssertEqual(act(51) { $0.deep = true }, .back)
        XCTAssertNil(act(49), "a space is typed")
        XCTAssertEqual(act(49) { $0.reviewing = true; $0.takesText = false }, .toggle)
        XCTAssertEqual(act(0) { $0.takesText = false }, .ignore)
        XCTAssertNil(act(0))
    }

    // MARK: Pages

    func testPagesAreFoundByTitlePrintedAndTypedWords() async throws {
        let db = try AppDatabase.inMemory()
        func page(_ id: String, _ notebook: String, _ title: String, _ text: String, at: Int = 0) -> Entity {
            entity(id, .section, notebook: notebook, ["title": .string(title), "order": .int(0), "blocks": .array([.object(["type": .string("text"), "text": .string(text)])])], at: at)
        }
        try db.save([
            entity("a", .notebook, ["title": .string("A")]), entity("b", .notebook, ["title": .string("B")]),
            page("p1", "a", "Eigenvalues", "Roots of a polynomial"), page("p2", "a", "Diagonal form", "Uses eigenvalues\nand eigenvectors"), page("p3", "b", "Limits", "Epsilon and delta"),
            entity("t1", .textbox, notebook: "b", parent: "p3", ["text": .string("Ask about eigenvalues in class")]),
        ])
        let search = PaletteSearch(database: db)
        try await search.update()
        let all = try await search.pages("eigenvalues")
        XCTAssertEqual(all.first?.sectionId, "p1", "a title comes first")
        XCTAssertEqual(Set(all.map(\.sectionId)), ["p1", "p2", "p3"])
        XCTAssertEqual(all.first { $0.sectionId == "p2" }?.line, "Uses eigenvalues")
        XCTAssertNil(all.first { $0.sectionId == "p1" }?.line)
        let inside = try await search.pages("eigenvalues", in: ["b"])
        XCTAssertEqual(inside.map(\.line), ["Ask about eigenvalues in class"])
        let quoted = try await search.pages("\"50%_ OR")
        XCTAssertTrue(quoted.isEmpty)

        // A changed page is read again; a deleted one is forgotten.
        var gone = page("p1", "a", "Eigenvalues", "", at: 5)
        gone.deleted = true
        try db.save([page("p2", "a", "Diagonal form", "Now about bases", at: 5), gone])
        try await search.update()
        let after = try await search.pages("eigenvalues")
        XCTAssertEqual(after.map(\.sectionId), ["p3"])
        let changed = try await search.pages("bases")
        XCTAssertEqual(changed.map(\.sectionId), ["p2"])
    }

    func testHandwritingIsReadAndFound() async throws {
        // HELLO in straight strokes, 60 wide and 90 tall.
        let letters: [[[CGPoint]]] = [
            [[.init(x: 0, y: 0), .init(x: 0, y: 90)], [.init(x: 50, y: 0), .init(x: 50, y: 90)], [.init(x: 0, y: 45), .init(x: 50, y: 45)]],
            [[.init(x: 45, y: 0), .init(x: 0, y: 0), .init(x: 0, y: 90), .init(x: 45, y: 90)], [.init(x: 0, y: 45), .init(x: 38, y: 45)]],
            [[.init(x: 0, y: 0), .init(x: 0, y: 90), .init(x: 45, y: 90)]],
            [[.init(x: 0, y: 0), .init(x: 0, y: 90), .init(x: 45, y: 90)]],
            [(0...24).map { i in let a = Double(i) / 24 * 2 * .pi; return CGPoint(x: 27 + 27 * sin(a), y: 45 - 45 * cos(a)) }],
        ]
        var strokes: [Entity] = []
        for (i, letter) in letters.enumerated() {
            for line in letter {
                // Stored samples are x, y, pressure, altitude, azimuth and time.
                var points: [JSONValue] = []
                func add(_ x: Double, _ y: Double) { points += [x, y, 0.5, 1, 0, Double(points.count)].map(JSONValue.double) }
                for (a, b) in zip(line, line.dropFirst()) {
                    for step in 0..<8 {
                        let t = Double(step) / 8
                        add(100 + Double(i) * 72 + a.x + (b.x - a.x) * t, 200 + a.y + (b.y - a.y) * t)
                    }
                }
                if let end = line.last { add(100 + Double(i) * 72 + end.x, 200 + end.y) }
                strokes.append(entity("s\(strokes.count)", .stroke, notebook: "a", parent: "p", ["tool": .string("pen"), "size": .double(5), "pts": .array(points)]))
            }
        }
        let db = try AppDatabase.inMemory()
        try db.save([entity("a", .notebook, ["title": .string("A")]), entity("p", .section, notebook: "a", ["title": .string("Page 1"), "order": .int(0), "blocks": .array([])])])
        // Written on the iPad a while ago: ink from the last seconds waits.
        _ = try db.applySync(sent: .init(since: 0, entities: [], events: []), changes: strokes, cursor: 1)
        let search = PaletteSearch(database: db)
        try await search.update()
        await search.readHandwriting()
        let found = try await search.pages("hello")
        XCTAssertEqual(found.map(\.sectionId), ["p"])
        XCTAssertEqual(found.first?.handwritten, true)
        // New words on the page keep what was read from its ink.
        try db.save([entity("t", .textbox, notebook: "a", parent: "p", ["text": .string("Typed beside it")], at: 9)])
        try await search.update()
        let both = try await search.pages("hello typed")
        XCTAssertEqual(both.map(\.sectionId), ["p"])
    }

    func testHelpIsFoundByItsWordsTogether() {
        let guide = MacGuide.Chapter(title: "Guide", markdown: """
            # Guide
            Scroll through week 5.

            ## Weeks
            Choose week 3
            of the course.

            ## Other
            Every week.

            There are 3 kinds.
            """, sections: [])
        XCTAssertEqual(PaletteModel.help([guide], matching: "week 3").map(\.heading), ["Weeks"])
        XCTAssertEqual(PaletteModel.help([guide], matching: "course week").map(\.line), ["Choose week 3 of the course."])
        XCTAssertTrue(PaletteModel.help([guide], matching: "rough").isEmpty)
    }

    // MARK: AI steps

    func testAPlanKeepsOnlyStepsThatNameRealThings() {
        let known = PalettePlan.Known(folders: ["la": "Linear Algebra"], notebooks: ["w3": "Week 3"], decks: ["": "all cards"], commands: ["do-sync": "Sync now"])
        let read = PalettePlan.read("""
            Here it is: {"note": "One is new", "steps": [
            {"do":"folder","key":"k","name":"Old weeks","in":"la"}, {"do":"move","id":"w3","to":"k"}, {"do":"move","id":"gone","to":"k"},
            {"do":"move","id":"w3"}, {"do":"rename","id":"w3","name":"Week 3"}, {"do":"command","id":"do-sync"}, {"do":"command","id":"rm"}, {"do":"explode","id":"w3"}]}
            """, known: known)
        XCTAssertEqual(read.steps.map(\.title), ["New folder “Old weeks” in Linear Algebra", "Move “Week 3” to Old weeks", "Sync now"])
        XCTAssertEqual(read.leftOut, 5)
        XCTAssertEqual(read.note, "One is new")
        XCTAssertTrue(PalettePlan.read("I can't do that", known: known).steps.isEmpty)
    }

    func testOneUndoTakesBackEveryApprovedStep() async throws {
        let app = try await library()
        func step(_ id: Int, _ action: PalettePlan.Step.Action) -> PalettePlan.Step { .init(id: id, action: action, title: "", icon: "") }
        app.carryOut([
            step(0, .folder(key: "k", name: "Old weeks", under: "la")), step(1, .move(id: "w3", to: "k")),
            step(2, .rename(id: "w5", name: "Week five")), step(3, .delete(id: "notes")), step(4, .move(id: "gone", to: "k")), step(5, .archive(id: "archive")),
        ], commands: [])
        XCTAssertEqual(app.receipt?.message, "Did 5 steps. 1 couldn't be done")
        let made = try XCTUnwrap(app.library.fetchEntity("w3")?.data["folderId"]?.string)
        XCTAssertEqual(try app.library.fetchEntity(made)?.data["name"]?.string, "Old weeks")
        XCTAssertEqual(try app.library.fetchEntity(made)?.data["folderId"]?.string, "la")
        XCTAssertEqual(try app.library.fetchEntity("notes")?.deleted, true)

        app.undoLast()
        XCTAssertEqual(try app.library.fetchEntity("w3")?.data["folderId"]?.string, "la")
        XCTAssertEqual(try app.library.fetchEntity("w5")?.data["title"]?.string, "Week 5 Lesson")
        XCTAssertEqual(try app.library.fetchEntity("notes")?.deleted, false)
        XCTAssertNil(try app.library.fetchEntity("archive")?.data["archivedAt"])
        XCTAssertEqual(try app.library.fetchEntity(made)?.deleted, true)
    }

    // MARK: Routines and decks

    func testRoutinesAreKeptAndSkipWhatIsGone() async throws {
        let app = try await library()
        let store = try XCTUnwrap(UserDefaults(suiteName: "palette-routine-test"))
        defer { store.removePersistentDomain(forName: "palette-routine-test") }
        let palette = PaletteModel(app: app, store: store)
        let routine = PaletteRoutine(name: "Evening", steps: [.init(id: "gone", title: "Gone"), .init(id: "go-chats", title: "Chats")])
        palette.keep([routine])
        XCTAssertEqual(PaletteModel(app: app, store: store).routines, [routine])
        XCTAssertTrue(palette.rootItems().contains { $0.title == "Evening" && $0.group == .routines })
        XCTAssertTrue(palette.rootItems().contains { $0.id == "go-chats" && $0.step }, "the routine's other step exists")
        palette.start(routine)
        try await settle { app.route == .chats && app.receipt != nil }
        XCTAssertEqual(app.receipt?.message, "Skipped 1 step of “Evening” that isn't available now")
    }

    func testACourseIsADeckOfAllItsNotebooks() async throws {
        let app = try await library()
        XCTAssertEqual(app.library.notebooks(within: "la"), ["w3", "w5"])
        app.reviewDeck("la")
        XCTAssertEqual(app.route, .cards(.review))
        XCTAssertEqual(app.cards.deckNotebooks, ["w3", "w5"])
        XCTAssertNil(app.cards.deckNotebook)
        XCTAssertEqual(app.deckName("la"), "Linear Algebra")
        app.reviewDeck("w3")
        XCTAssertEqual(app.cards.deckNotebooks, ["w3"])
    }

    /// Every word the settings search knows leads somewhere.
    func testSettingsRowsNameRealSections() {
        let sections = Set(MacSettingsView.sections.map(\.id))
        XCTAssertFalse(MacSettingsView.settings.isEmpty)
        for section in MacSettingsView.settings.keys { XCTAssertTrue(sections.contains(section), section) }
    }
}
