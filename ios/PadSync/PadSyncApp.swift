import GRDB
import SwiftUI
import UIKit
import UserNotifications
import WidgetKit

@main
struct PadSyncApp: App {
    /// True when running XCTest / Swift Testing inside the app host (not UI tests or the native harness).
    nonisolated static let isRunningUnitTests: Bool = {
        let args = ProcessInfo.processInfo.arguments
        return ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
            && !args.contains("-uiTesting")
            && !args.contains("-testControlPort")
    }()

    @State private var model = AppModel(openDatabase: PadSyncApp.storeForLaunch)

    /// The store on disk, or (Debug, `-uiTesting`, or unit tests) a fresh one in memory that never
    /// syncs, so tests start from nothing and can't touch real notebooks.
    nonisolated static func storeForLaunch() throws -> AppDatabase {
        if isRunningUnitTests { return try AppDatabase.inMemory() }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-uiTesting") { return try AppDatabase.inMemory() }
        #endif
        return try AppDatabase.openShared()
    }
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
        }
        .onChange(of: scenePhase) { _, phase in model.scenePhaseChanged(phase) }
    }
}

/// App-wide state: navigation, the native store and its sync.
@MainActor @Observable
final class AppModel {
    /// Caches only the removed web renderer wrote (plan 12.2): its block bitmaps, a few MB each,
    /// hundreds of MB on a device that used it, and nothing reads them now. Off the main thread.
    nonisolated static func removeRetiredCaches() {
        Task.detached(priority: .utility) {
            let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            try? FileManager.default.removeItem(at: caches.appendingPathComponent("blocks", isDirectory: true))
        }
    }

    /// The notebook open in the native editor; nil while the web screens show.
    var openNotebook: NotebookRoute? {
        didSet {
            if openNotebook == nil {
                handwriting?.update()
                publishRecent()
            } else if let id = openNotebook?.id, !isPhone {
                // What "resume" reopens: the notebook last open on this iPad, not on any device.
                try? database.writer.write { try AppDatabase.setMeta($0, AppDatabase.lastOpenKey, .string(id)) }
            }
            if !isPhone { library.setCovered(openNotebook != nil) }
            sync.active = openNotebook != nil
            if openNotebook != nil { sync.wake(reason: "notebook opened") }
            updateSocket()
        }
    }

    /// Opens or closes the editor at once: no slide-up that holds you up before you can write (owner's
    /// answer P-10). Every open and close goes through here.
    func setNotebook(_ route: NotebookRoute?) {
        var instant = Transaction()
        instant.disablesAnimations = true
        withTransaction(instant) { openNotebook = route }
    }

    /// A web page to show (the reader's Cards button, a cards reminder), with the notebook closed.
    /// The iPhone: notebooks open read-only, and cards reminders are scheduled (CardReminders).
    let isPhone = UIDevice.current.userInterfaceIdiom == .phone

    /// The native store. While `storageError` is set, a stand-in that refuses every write.
    private(set) var database: AppDatabase
    private(set) var sync: SyncEngine
    /// The native library and importer (plan 6), over the current store.
    private(set) var library: LibraryModel
    private(set) var importer: Importer
    private(set) var cards: CardsModel
    private(set) var handoff: HandoffModel
    /// The cards remote's frames over the signed-in socket (plan 9.4).
    let remote = RemoteHub()
    @ObservationIgnored weak var visibleJobs: PhoneJobs?
    @ObservationIgnored private(set) var jobs: JobCollector
    /// Why the store on disk couldn't be opened (disk full, a corrupt file): editing and sync stay
    /// off until `retryOpenDatabase()` opens it, so nothing is kept only in memory.
    private(set) var storageError: String?
    var isStorageDurable: Bool { storageError == nil }
    @ObservationIgnored private let openDatabase: () throws -> AppDatabase
    @ObservationIgnored private let notifications = NotificationRouter()
    @ObservationIgnored private let socket = SyncSocket(
        nearbyRole: UIDevice.current.userInterfaceIdiom == .pad ? .ipad : nil,
        makeRequest: { await Server.syncSocketRequest() }
    )
    let notebookConnection: NotebookConnection
    @ObservationIgnored private var foreground = true
    @ObservationIgnored private var backgroundedAt: Date?
    @ObservationIgnored private var handwriting: HandwritingIndex?
    /// When a widget link, a notification or the Share inbox last chose what to show: resuming
    /// started before then gives way to it.
    @ObservationIgnored private var routedAt = Date.distantPast
    /// The push before suspension, cancelled if iOS's background time runs out.
    @ObservationIgnored private var backgroundFlush: Task<Void, Never>?
    /// The harness's session changed (Debug): signed in or out, as Account.onChange is for the app.
    @ObservationIgnored private var testSessionChanged: (String?) -> Void = { _ in }

    init(openDatabase: @escaping () throws -> AppDatabase = AppDatabase.openShared) {
        LaunchTimer.appStarted()
        self.openDatabase = openDatabase
        notebookConnection = NotebookConnection(link: socket.nearby, key: "padsync.ipad.nearby")
        let opened: AppDatabase
        do {
            opened = try openDatabase()
            // Before any notebook opens, so ink never shows beside a layout it wasn't written on. The iPad's
            // alone to do: it's where the ink is, and where it's moved.
            if UIDevice.current.userInterfaceIdiom == .pad, !PadSyncApp.isRunningUnitTests { _ = try? RowMove.markWritten(opened) }
        } catch {
            // The web screens still work; the native store stays shut rather than silently in memory.
            storageError = Self.describe(error)
            opened = try! AppDatabase.unavailable()
        }
        database = opened
        let engine = SyncEngine(db: opened)
        sync = engine
        library = LibraryModel(database: opened, sync: engine)
        importer = Importer(database: opened, sync: engine)
        cards = CardsModel(database: opened, sync: engine)
        handoff = HandoffModel(database: opened)
        jobs = JobCollector(database: opened, sync: engine)
        attach(sync)
        if !PadSyncApp.isRunningUnitTests { Self.removeRetiredCaches() }
        Account.shared.onChange = { [weak self] session in
            guard let self else { return }
            if session == nil {
                // Signed out here, or revoked from the Mac: nothing syncs until a new sign-in.
                self.socket.signOut()
                self.sync.signedOut()
            } else {
                // A new session: nothing still in flight from the last one may land under it.
                self.sync.newEpoch()
                self.sync.signedIn()
                self.socket.reauthenticate()
                self.sync.wake(reason: "signed in")
                Task { await self.refreshSettings() }
            }
        }
        testSessionChanged = { [weak self] session in
            guard let self else { return }
            if session == nil {
                // Signed out: the socket opened for that session must not carry the account's rows.
                self.socket.signOut()
                self.sync.signedOut()
            } else {
                // Signed in, or another session: a fresh socket for it, and settings changed meanwhile go.
                self.sync.signedIn()
                self.socket.reauthenticate()
                self.sync.wake(reason: "signed in")
                Task { await self.refreshSettings() }
            }
        }
        // Unit tests stay silent and never start the host app's sync engine (NativeWebSyncTests runs its own).
        if isStorageDurable, !ProcessInfo.processInfo.arguments.contains("-uiTesting"), !PadSyncApp.isRunningUnitTests { sync.start() }
        #if DEBUG
        TestControlServer.startIfRequested(model: self)
        WorkloadProfiler.startIfRequested()
        // `-openNotebook <id>` opens a notebook at launch, for checking the editor in the simulator.
        let args = ProcessInfo.processInfo.arguments
        // `-seedLibrary`: a few folders, notebooks and a book in an empty store, for the simulator.
        if args.contains("-seedLibrary"), isStorageDurable { DebugSeed.library(library, database: database) }
        if args.contains("-seedCards"), isStorageDurable { DebugSeed.cards(library, database: database) }
        if args.contains("-uiTesting") { UserDefaults.standard.removeObject(forKey: ReviewSession.key) }
        if let i = args.firstIndex(of: "-openNotebook"), i + 1 < args.count { setNotebook(NotebookRoute(id: args[i + 1])) }
        #endif
        updateSocket()
        updateJobs()
        // Unit tests run inside the app: skip startup side effects, migration and background tasks.
        if isStorageDurable, openNotebook == nil, !PadSyncApp.isRunningUnitTests {
            // The iPad goes back to the page you were writing on; the phone starts at the library.
            if !isPhone && !ProcessInfo.processInfo.arguments.contains("-noResume") { resumeNotebook(since: .now) }
            Task { await SigningExpiry.schedule() }
            Task { await self.refreshSettings() }
            notifications.onOpen = { [weak self] path in self?.route(path) }
            UNUserNotificationCenter.current().delegate = notifications
            CardReminders.registerCategory()
            if isPhone {
                CardRefresh.register(database: database, sync: sync)
                Task { [database] in
                    try? await Task.sleep(for: .seconds(5))
                    await CardReminders.schedule(database: database)
                }
            }
            // Whatever the web screens of an earlier build kept only on this device comes into the
            // native store first (plan 1.6, the recovery-only reader), then shared PDFs import.
            Task { [database] in
                await LegacyMigration.run(database: database)
                self.sync.requestSync(reason: "legacy migration")
            }
            // Reads new ink for search once the first pull has had time to land.
            let index = HandwritingIndex(database: database)
            handwriting = index
            Task {
                try? await Task.sleep(for: .seconds(5))
                index.update()
            }
        }
    }

    /// This device's backed-up settings fetched again, and the card settings in them taken.
    func refreshSettings() async {
        await DeviceSettingsStore.shared.refresh()
        cards.adopt(.shared)
    }

    /// The web app's daily new-card limit: kept for the next launch, and on the iPhone the
    /// reminders and badge are counted again with it at once.
    #if DEBUG
    /// The harness signs out (nil) and in again: the session the requests carry changes, and sync
    /// and the socket follow, as they do for a native sign-in.
    func testSetSession(_ session: String?) {
        Server.testSession = session
        testSessionChanged(session)
    }

    /// Resets the app's store, sync engine, caches and settings in place for the next warm harness
    /// scenario. Returns `false` if a relaunch is required (changed `base` or dirty in-memory
    /// DeviceSettingsStore state that can't be cleared without recreating the singleton).
    func testResetStore(session: String?, base: String? = nil) async throws -> Bool {
        if let base, let cur = Server.testBase?.absoluteString, base != cur {
            return false
        }
        setNotebook(nil)
        sourceCourse = nil
        for course in courses.values { course.cancel() }
        courses = [:]
        shellRequest = nil
        routeNotice = nil
        voiceRequested = false
        routedAt = .distantPast
        backgroundedAt = nil
        handwriting = nil
        backgroundFlush?.cancel()
        backgroundFlush = nil
        TestFaults.failSaves = 0
        LegacyMigration.resetDebugStatus()

        let deadline = Date.now.addingTimeInterval(2)
        while NotebookViewController.current != nil, Date.now < deadline {
            try? await Task.sleep(for: .milliseconds(15))
        }
        for scene in UIApplication.shared.connectedScenes {
            (scene as? UIWindowScene)?.keyWindow?.undoManager?.removeAllActions()
        }

        sync.stop()
        jobs.stop()
        socket.signOut()

        // Clear persisted preferences & caches.
        let defaults = UserDefaults.standard
        let settingsDirty = !DeviceSettingsStore.shared.pending.isEmpty
            || DeviceSettingsStore.shared.settings != DeviceSettings(backup: nil)
        defaults.removeObject(forKey: DeviceSettingsStore.cacheKey)
        defaults.removeObject(forKey: DeviceSettingsStore.pendingKey)
        defaults.removeObject(forKey: ReviewSession.key)
        defaults.removeObject(forKey: CardReminders.newPerDayKey)
        for key in defaults.dictionaryRepresentation().keys where key.hasPrefix("padsync.questionsOnly.") {
            defaults.removeObject(forKey: key)
        }
        RecentNotebook.save([])
        let fm = FileManager.default
        for url in Inbox.files() { try? fm.removeItem(at: url) }
        for dir in [LayoutArtifacts.folder, PDFFiles.folder] {
            if let items = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil) {
                for item in items { try? fm.removeItem(at: item) }
            }
        }
        LayoutArtifacts.purgeParsed()

        // Wipe every table in the existing database pool and construct a fresh AppDatabase (new device id + HLC).
        try await database.writer.write { db in
            try db.execute(sql: "DELETE FROM entity")
            try db.execute(sql: "DELETE FROM event")
            try db.execute(sql: "DELETE FROM meta")
            try db.execute(sql: "DELETE FROM inkText")
            try db.execute(sql: "DELETE FROM revision")
        }
        let fresh = try AppDatabase(database.writer)
        database = fresh
        storageError = nil
        let engine = SyncEngine(db: fresh)
        sync = engine
        library = LibraryModel(database: fresh, sync: engine)
        importer = Importer(database: fresh, sync: engine)
        cards = CardsModel(database: fresh, sync: engine)
        handoff = HandoffModel(database: fresh)
        jobs = JobCollector(database: fresh, sync: engine)
        attach(engine)

        Server.testSession = session
        if settingsDirty {
            return false
        }
        if session == nil {
            engine.signedOut()
        } else {
            engine.signedIn()
            engine.start()
            socket.reauthenticate()
            engine.wake(reason: "reset")
        }
        updateSocket()
        updateJobs()
        return true
    }
    #endif

    func cardsNewPerDay(_ n: Int) {
        guard n != CardReminders.storedNewPerDay || UserDefaults.standard.object(forKey: CardReminders.newPerDayKey) == nil else { return }
        CardReminders.storedNewPerDay = n
        if isPhone { Task { [database] in await CardReminders.schedule(database: database) } }
    }

    @ObservationIgnored private var openRequests: Task<Void, Never>?
    private nonisolated static let openedKey = "openRequest"

    /// Opens what the Mac asks this iPad to (⌘K, Open on the iPad), once, as soon as the notebook is here.
    private func followOpenRequests() {
        openRequests?.cancel()
        guard !isPhone, isStorageDurable, !PadSyncApp.isRunningUnitTests else { return }
        let database = database
        openRequests = Task { [weak self] in
            let rows = ValueObservation.trackingConstantRegion { db in
                try Entity.fetchAll(db, sql: """
                    SELECT r.* FROM entity r JOIN entity n ON n.id = r.notebookId AND n.kind = 'notebook' AND n.deleted = 0
                    WHERE r.kind = 'presence' AND r.deleted = 0 AND r.id LIKE 'ipadopen-%'
                    """)
            }.removeDuplicates().values(in: database.writer, bufferingPolicy: .bufferingNewest(1))
            do {
                for try await rows in rows where !rows.isEmpty {
                    let now = Int64(Date.now.timeIntervalSince1970 * 1000)
                    let request = try await database.writer.write { db -> OpenRequest? in
                        let handled = try AppDatabase.meta(db, Self.openedKey)?.int ?? 0
                        guard let next = OpenRequest.pending(rows, me: database.device, handled: handled, now: now) else { return nil }
                        try AppDatabase.setMeta(db, Self.openedKey, .int(next.at))
                        return next
                    }
                    guard let self, let request else { continue }
                    self.open(notebook: request.notebookId, at: request.sectionId.map { RouteTarget(sectionId: $0, offsetY: request.offsetY) })
                }
            } catch {}
        }
    }

    /// Wires the socket to this store's sync engine.
    private func attach(_ sync: SyncEngine) {
        followOpenRequests()
        sync.socket = socket
        if !PadSyncApp.isRunningUnitTests {
            Task { [socket] in await PDFStore.shared.useNearby(socket.nearby) }
        }
        socket.onRows = { [sync] rows in
            var tagged = rows
            tagged.epoch = sync.epoch
            Task { await sync.applyRows(tagged) }
        }
        socket.onRowsText = { [sync] text in sync.enqueueRows(text) }
        socket.onStatus = { [sync] status in sync.socketLive = status == .live }
        socket.onConfig = { [sync] data in sync.apply(config: data) }
        remote.socket = socket
        socket.onCards = { [remote] frame in remote.received(frame) }
        socket.onHint = { [weak self] _ in self?.visibleJobs?.hinted = true }
        sync.onWake = { [socket, weak self] reason in
            if reason == "online" { socket.wake() }
            // Back online or in the foreground: questions asked offline go now (AskOutbox, FT-032).
            if reason == "online" || reason == "foreground", let database = self?.database {
                Task { await AskOutbox.drain(database: database) }
            }
            // Back online or in the foreground: settings changed while away go now.
            if reason == "online" || reason == "foreground", !PadSyncApp.isRunningUnitTests {
                Task { await self?.refreshSettings() }
            }
        }
    }

    private static func describe(_ error: Error) -> String {
        "padSync couldn't open its storage on this device (\(error.localizedDescription)). Editing is off so nothing is lost; free some space or restart, then retry."
    }

    /// Tries the store on disk again; on success it replaces the stand-in, and editing and sync resume.
    @discardableResult
    func retryOpenDatabase() -> Bool {
        guard !isStorageDurable else { return true }
        do {
            let opened = try openDatabase()
            setNotebook(nil)
            // The stand-in's engine stops; its late replies can't reach the store that replaces it.
            sync.stop()
            let wasSignedIn = sync.isSignedIn
            database = opened
            sync = SyncEngine(db: opened)
            if !wasSignedIn { sync.signedOut() }
            library = LibraryModel(database: opened, sync: sync)
            importer = Importer(database: opened, sync: sync)
            cards = CardsModel(database: opened, sync: sync)
            handoff = HandoffModel(database: opened)
            jobs.stop()
            jobs = JobCollector(database: opened, sync: sync)
            updateJobs()
            attach(sync)
            storageError = nil
            sync.start()
            updateSocket()
            publishRecent()
            return true
        } catch {
            storageError = Self.describe(error)
            return false
        }
    }

    /// A place the native shell should show (a reminder's Review, the reader's Cards button).
    enum ShellRequest: Equatable { case cards, capture, library }
    var shellRequest: ShellRequest?
    var sourceCourse: CourseOffline?
    /// Opened once Sources has closed.
    @ObservationIgnored private var openAfterSources: String?
    /// One per course, so a download goes on while you're in a notebook and shows when you're back.
    @ObservationIgnored private var courses: [String: CourseOffline] = [:]
    /// A shortcut asked capture to start recording a voice note (CaptureScreen takes it once).
    var voiceRequested = false
    /// Why a link can't open here (a Mac-only page): shown once, then cleared.
    var routeNotice: String?

    /// The one route (plan 5.3) for every way in: padsync:// links (widget, shortcuts, Handoff),
    /// notifications and the reader's buttons. App paths (/notebook?id=…#section-…, /cards) and
    /// padsync://notebook/<id>?section=…&offset=…, padsync://cards, padsync://capture.
    func route(_ path: String) {
        guard let url = URLComponents(string: path) else { return }
        if url.scheme == Account.callbackScheme {
            // padsync://auth is the sign-in sheet's own callback, not a place.
            guard url.host != "auth" else { return }
            let parts = [url.host ?? ""] + url.path.split(separator: "/").map(String.init)
            let query = Dictionary((url.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
            switch parts.first {
            case "notebook" where parts.count > 1:
                let target = query["section"].map { RouteTarget(sectionId: $0, offsetY: Double(query["offset"] ?? "") ?? 0) }
                return open(notebook: parts[1], at: target)
            case "sources" where parts.count > 1: return route("/sources?course=\(parts[1])")
            case "cards": return route("/cards" + (query["notebook"].map { "?notebook=\($0)" } ?? ""))
            case "capture":
                if query["mode"] == "voice" { voiceRequested = true }
                return route("/?capture=1")
            default: return route("/")
            }
        }
        let query = Dictionary((url.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
        routedAt = .now
        switch url.path {
        case "/notebook":
            guard let id = query["id"] else { return }
            let section = url.fragment.flatMap { $0.hasPrefix("section-") ? String($0.dropFirst("section-".count)) : nil }
            open(notebook: id, at: section.map { RouteTarget(sectionId: $0) })
        case "/sources" where query["tool"] == nil:
            guard let id = query["course"], !id.isEmpty else { routeNotice = "Choose a course in Library to open Sources."; return }
            setNotebook(nil)
            sourceCourse = course(id)
        case "/cards":
            if let deck = query["notebook"] { cards.deck = deck }
            setNotebook(nil)
            shellRequest = .cards
        case "/" where query["capture"] == "1":
            setNotebook(nil)
            shellRequest = isPhone ? .capture : .library
        case "/", "":
            setNotebook(nil)
            shellRequest = .library
        default:
            // Course processing tools, the chat, settings for the AI: the Mac's (plan §2.3).
            routeNotice = "That opens on your Mac."
        }
    }

    /// PDFs waiting for how their slides go on the page (SlidesSheet).
    var slidesRequest: SlidesRequest?

    /// Imports files natively (plan 6.3) into a folder, or as books. PDFs ask how their slides go first,
    /// unless a notebook or Sources is over the library: they go as the last ones did then.
    func importFiles(_ urls: [URL], folder: String?, asBook: Bool = false) {
        let start = { @MainActor [weak self] (slides: SlidesChoice?, title: String?) in
            guard let self else { return }
            Task {
                let made = await self.importer.run(urls, folder: folder, asBook: asBook, slides: slides, title: title)
                if made.count == 1 { self.open(notebook: made[0]) }
            }
        }
        let pdfs = urls.filter { $0.pathExtension.lowercased() != "epub" }
        guard !pdfs.isEmpty, !asBook, !isPhone, !importer.busy, openNotebook == nil, sourceCourse == nil else { return start(asBook ? nil : SlidesChoice.last, nil) }
        slidesRequest = SlidesRequest(titles: pdfs.map { Importer.title($0.lastPathComponent) }, preview: pdfs[0], make: { start($0, urls.count == 1 ? $1 : nil) })
    }

    func course(_ id: String) -> CourseOffline {
        if let course = courses[id], course.database === database { return course }
        let course = CourseOffline(courseId: id, database: database, sync: sync)
        courses[id] = course
        return course
    }

    /// Makes a notebook in the course from each of its PDFs, and opens it when there's just one.
    func makeNotebooks(from files: [CourseSource], in course: CourseOffline, slides: SlidesChoice? = nil, title: String? = nil) async -> [String] {
        let made = await importer.run(files, folder: course.courseId, slides: slides, title: title, fetch: course.fetchFile)
        await course.inspect()
        // Not over another notebook you've opened since.
        if made.count == 1, sourceCourse != nil || openNotebook == nil { openFromSources(made[0]) }
        return made
    }

    /// Opens a notebook from the Sources screen, which has to close first.
    func openFromSources(_ id: String) {
        guard sourceCourse != nil else { return open(notebook: id) }
        openAfterSources = id
        sourceCourse = nil
    }

    func sourcesClosed() {
        guard let id = openAfterSources else { return }
        openAfterSources = nil
        open(notebook: id)
    }

    /// Notebooks whose handwriting contains `term` (HandwritingIndex), for library search.
    func searchHandwriting(_ term: String) async -> Set<String> {
        let hits = (try? await database.writer.read { db in try HandwritingIndex.search(db, query: term) }) ?? []
        return Set(hits.map(\.notebookId))
    }

    /// How long the app must have been away before coming back reopens the latest notebook.
    static let reopenAfter: TimeInterval = 10 * 60

    /// A notebook chosen by a link (the widget's) or from another notebook's Recents. The one
    /// already open stays as it is.
    func open(notebook id: String, at target: RouteTarget? = nil) {
        routedAt = .now
        // An explicit place wins, even in the notebook already open (plan 5.3).
        guard openNotebook?.id != id || target != nil else { return }
        setNotebook(NotebookRoute(id: id, target: target))
    }

    /// Back to the library from a notebook: the web screen shows `/`, whatever page (Cards, say)
    /// it was on underneath; already on `/`, it is left as it was (its scroll and search).
    func openLibrary() {
        routedAt = .now
        setNotebook(nil)
    }

    /// Reopens the notebook last open on this iPad, at the place it was left (its saved position).
    /// Before anything was opened here, the notebook edited last on any device: it waits briefly
    /// for the first pull then, so writing on the Mac a minute ago counts.
    private func resumeNotebook(since requested: Date) {
        Task { @MainActor [weak self] in
            guard let self else { return }
            if let id = try? await self.database.writer.read({ try AppDatabase.lastOpenNotebookId($0) }) {
                guard self.openNotebook == nil, self.routedAt < requested, !self.checkInbox() else { return }
                var instant = Transaction()
                instant.disablesAnimations = true
                withTransaction(instant) { self.openNotebook = NotebookRoute(id: id) }
                return
            }
            self.openLatestNotebook(since: requested)
        }
    }

    private func openLatestNotebook(since requested: Date) {
        Task { @MainActor [weak self] in
            let deadline = Date.now.addingTimeInterval(1.5)
            while let self, Date.now < deadline, !self.pulled(since: requested) {
                try? await Task.sleep(for: .milliseconds(100))
            }
            self?.publishRecent()
            guard let self, self.openNotebook == nil, self.routedAt < requested, !self.checkInbox(),
                  let id = try? await self.database.writer.read({ try AppDatabase.latestNotebookId($0) }) else { return }
            var instant = Transaction()
            instant.disablesAnimations = true
            withTransaction(instant) { self.openNotebook = NotebookRoute(id: id) }
        }
    }

    /// The widget's list: the notebooks edited last, newest first.
    func publishRecent() {
        Task {
            guard let rows = try? await database.writer.read({ try AppDatabase.recentNotebooks($0, limit: 6) }) else { return }
            let list = rows.map { RecentNotebook(id: $0.id, title: $0.title, edited: $0.edited) }
            guard list != RecentNotebook.load() else { return }
            RecentNotebook.save(list)
            WidgetCenter.shared.reloadTimelines(ofKind: "RecentNotebooks")
        }
    }

    /// PDFs shared to padSync are waiting: show the library, which imports them. True if any are.
    @discardableResult
    func checkInbox(waiting: [URL] = Inbox.files()) -> Bool {
        guard !waiting.isEmpty else { return false }
        // Imported natively; each file leaves the inbox once its notebook is saved.
        routedAt = .now
        Task {
            let made = await importer.drainInbox()
            if made.count == 1 { setNotebook(NotebookRoute(id: made[0])) }
        }
        return true
    }

    /// A pull finished after `date`, or the server can't be reached and waiting won't help.
    private func pulled(since date: Date) -> Bool {
        if let at = sync.lastSyncedAt, at >= date { return true }
        return [.offline, .needsLogin, .localOnly, .error].contains(sync.status)
    }

    /// The sync socket stays open in the foreground, so other devices' ink lands as it's written.
    /// Unit tests run inside the app and must not reach the real server.
    private func updateSocket() {
        let live = isStorageDurable && foreground && !PadSyncApp.isRunningUnitTests
        notebookConnection.active = live
        socket.active = live
    }

    /// The job collectors run in the foreground.
    func updateJobs() {
        if foreground && isStorageDurable && !PadSyncApp.isRunningUnitTests {
            jobs.start()
        } else {
            jobs.stop()
        }
    }

    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .active:
            foreground = true
            updateSocket()
            updateJobs()
            sync.wake(reason: "foreground")
            // Canonical layouts made here while offline go to the Worker (plan 4.3).
            Task { await PrintedContent.sendPending() }
            if checkInbox() {
                // Shared PDFs: the library imports them.
            } else if !isPhone, let away = backgroundedAt, Date.now.timeIntervalSince(away) >= Self.reopenAfter, openNotebook == nil {
                resumeNotebook(since: .now)
            }
            backgroundedAt = nil
            handwriting?.update()
        case .background:
            NotebookViewController.finishWriting()
            foreground = false
            notebookConnection.active = false
            updateJobs()
            backgroundedAt = .now
            publishRecent()
            // Push what's left before iOS suspends the app, over the socket while it's still open
            // (HTTP if it isn't), then close it. The request times out after 15 s, inside the ~30 s
            // iOS allows.
            backgroundFlush?.cancel()
            let task = BackgroundTask(name: "padsync.flush")
            let flush = Task { [weak self] in
                guard let self else { return task.end() }
                // Everything waiting goes, batch after batch, while iOS allows.
                if self.isStorageDurable { await self.sync.flushForBackground() }
                if !Task.isCancelled, self.isPhone { await CardReminders.schedule(database: self.database) }
                if !self.foreground { self.updateSocket() }
                task.end()
            }
            backgroundFlush = flush
            task.onExpire = { [weak self] in
                // Out of time: stop between batches (unsent rows stay dirty for next time), close up.
                flush.cancel()
                if let self, !self.foreground { self.updateSocket() }
                task.end()
            }
        default:
            break
        }
    }
}

/// A UIKit background task that ends exactly once, whether its work finishes or iOS's time runs out.
@MainActor
final class BackgroundTask {
    var onExpire: () -> Void = {}
    private var id: UIBackgroundTaskIdentifier = .invalid

    init(name: String) {
        id = UIApplication.shared.beginBackgroundTask(withName: name) { [weak self] in
            MainActor.assumeIsolated { self?.onExpire() }
        }
    }

    func end() {
        guard id != .invalid else { return }
        UIApplication.shared.endBackgroundTask(id)
        id = .invalid
    }
}

/// A tapped notification opens the page it names (a cards reminder: /cards).
final class NotificationRouter: NSObject, UNUserNotificationCenterDelegate, @unchecked Sendable {
    @MainActor var onOpen: (String) -> Void = { _ in }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        // A card reminder's Remind me later: once more in an hour, without opening the app.
        if response.actionIdentifier == CardReminders.laterAction {
            await CardReminders.remindLater()
            return
        }
        guard let path = response.notification.request.content.userInfo["path"] as? String else { return }
        await MainActor.run { onOpen(path) }
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .sound]
    }
}

struct NotebookRoute: Identifiable, Hashable {
    let id: String
    /// Where to open, when a link names a place (plan 5.3); nil opens at the saved position.
    var target: RouteTarget?
}

/// A place inside a notebook: a section and the offset from its top, in section units. Each one is
/// distinct (`nonce`), so asking for the same place again moves there again.
struct RouteTarget: Hashable, Sendable {
    let sectionId: String
    var offsetY: Double = 0
    let nonce = UUID()
}

/// The native shell, with the notebook editor over it.
struct RootView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(Appearance.key) private var theme = Appearance.system

    var body: some View {
        if PadSyncApp.isRunningUnitTests {
            EmptyView()
        } else {
            shellBody
        }
    }

    @ViewBuilder
    private var shellBody: some View {
        @Bindable var model = model
        // Native screens (plan 5.2); no web view anywhere (plan 12.2).
        Group { if model.isPhone { PhoneShell() } else { PadShell() } }
            .id(ObjectIdentifier(model.database))
            .safeAreaInset(edge: .top) {
                if let message = model.storageError { StorageErrorBanner(message: message) { model.retryOpenDatabase() } }
            }
            .fullScreenCover(item: $model.openNotebook) { route in
                NotebookScreen(notebookId: route.id, database: model.database, sync: model.sync, readOnly: model.isPhone || !model.isStorageDurable,
                               target: route.target,
                               onClose: { model.openLibrary() },
                               onCards: { model.route("/cards?notebook=\(route.id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? route.id)") },
                               onOpenNotebook: { model.open(notebook: $0) },
                               onOpenAt: { model.open(notebook: $0, at: $1) },
                               onDeleted: { model.publishRecent() })
                    // A fresh screen (state, editor, callbacks) for each notebook.
                    .id(route.id)
            }
            .preferredColorScheme(theme.scheme)
            .fullScreenCover(item: $model.sourceCourse, onDismiss: { model.sourcesClosed() }) { course in
                CourseSourcesView(course: course)
            }
            .sheet(item: $model.slidesRequest) { SlidesSheet(request: $0) }
            .onOpenURL { url in
                // Files opened in padSync (document types, plan 6.3) import; links route (plan 5.3).
                if url.isFileURL {
                    model.importFiles([url], folder: nil)
                } else {
                    model.route(url.absoluteString)
                }
            }
            .alert(model.routeNotice ?? "", isPresented: Binding(get: { model.routeNotice != nil }, set: { if !$0 { model.routeNotice = nil } })) {
                Button("OK") { model.routeNotice = nil }
            }
    }

}

/// Shown while the store on disk can't be opened: why, and a way to try again. Not dismissible:
/// editing stays off until it works.
struct StorageErrorBanner: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: "externaldrive.badge.exclamationmark").font(.title3)
            Text(message).font(.callout).frame(maxWidth: .infinity, alignment: .leading)
            Button("Retry", action: retry).buttonStyle(.borderedProminent)
        }
        .padding(12)
        .foregroundStyle(.white)
        .background(Color.red.opacity(0.9))
        .accessibilityElement(children: .combine)
    }
}
