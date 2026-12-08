import SwiftUI
import UIKit
import UserNotifications
import WebKit
import WidgetKit

@main
struct PadSyncApp: App {
    @State private var model = AppModel(openDatabase: PadSyncApp.storeForLaunch)

    /// The store on disk, or (Debug, `-uiTesting`) a fresh one in memory that never syncs, so UI
    /// tests start from nothing and can't touch real notebooks.
    nonisolated static func storeForLaunch() throws -> AppDatabase {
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
            sync.active = openNotebook != nil
            if openNotebook != nil { sync.wake(reason: "notebook opened") }
            updateSocket()
        }
    }

    /// A web page to show (the reader's Cards button, a cards reminder), with the notebook closed.
    var webRoute: WebRoute?
    /// The iPhone: notebooks open read-only, and cards reminders are scheduled (CardReminders).
    let isPhone = UIDevice.current.userInterfaceIdiom == .phone

    /// The native store. While `storageError` is set, a stand-in that refuses every write.
    private(set) var database: AppDatabase
    private(set) var sync: SyncEngine
    /// The native library and importer (plan 6), over the current store.
    private(set) var library: LibraryModel
    private(set) var importer: Importer
    private(set) var cards: CardsModel
    private(set) var today: TodayModel
    /// The cards remote's frames over the signed-in socket (plan 9.4).
    let remote = RemoteHub()
    @ObservationIgnored private(set) var jobs: JobCollector
    /// Why the store on disk couldn't be opened (disk full, a corrupt file): editing and sync stay
    /// off until `retryOpenDatabase()` opens it, so nothing is kept only in memory.
    private(set) var storageError: String?
    var isStorageDurable: Bool { storageError == nil }
    @ObservationIgnored private let openDatabase: () throws -> AppDatabase
    @ObservationIgnored private let notifications = NotificationRouter()
    @ObservationIgnored private let socket = SyncSocket()
    @ObservationIgnored private var foreground = true
    @ObservationIgnored private var backgroundedAt: Date?
    @ObservationIgnored private let cookieWatcher = CookieWatcher()
    @ObservationIgnored private var handwriting: HandwritingIndex?
    /// When a widget link, a notification or the Share inbox last chose what to show: resuming
    /// started before then gives way to it.
    @ObservationIgnored private var routedAt = Date.distantPast
    /// The push before suspension, cancelled if iOS's background time runs out.
    @ObservationIgnored private var backgroundFlush: Task<Void, Never>?

    init(openDatabase: @escaping () throws -> AppDatabase = AppDatabase.openShared) {
        self.openDatabase = openDatabase
        let opened: AppDatabase
        do {
            opened = try openDatabase()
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
        today = TodayModel(database: opened, sync: engine)
        jobs = JobCollector(database: opened, sync: engine)
        attach(sync)
        Account.shared.onChange = { [weak self] session in
            guard let self else { return }
            if session == nil {
                // Signed out here, or revoked from the Mac: the web half goes too, and nothing
                // syncs until a new sign-in.
                Task { await Server.clearSessionCookie() }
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
        cookieWatcher.onSessionChange = { [weak self] session in
            guard let self, !Account.shared.nativeOnly else { return }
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
        // The native-to-web check drives its own store against the local Worker: the test host app stays out of that room.
        if isStorageDurable, !ProcessInfo.processInfo.arguments.contains("-uiTesting"),
           Server.testBase == nil || ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil { sync.start() }
        #if DEBUG
        TestControlServer.startIfRequested(model: self)
        WorkloadProfiler.startIfRequested()
        // `-openNotebook <id>` opens a notebook at launch, for checking the editor in the simulator.
        let args = ProcessInfo.processInfo.arguments
        // `-seedLibrary`: a few folders, notebooks and a book in an empty store, for the simulator.
        if args.contains("-seedLibrary"), isStorageDurable { DebugSeed.library(library, database: database) }
        if args.contains("-seedCards"), isStorageDurable { DebugSeed.cards(library, database: database) }
        if args.contains("-uiTesting") { UserDefaults.standard.removeObject(forKey: ReviewSession.key) }
        if let i = args.firstIndex(of: "-openNotebook"), i + 1 < args.count { openNotebook = NotebookRoute(id: args[i + 1]) }
        #endif
        updateSocket()
        updateJobs()
        // Unit tests run inside the app: keep them on the web screens.
        if isStorageDurable, openNotebook == nil, ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil {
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
            if NativeShell.enabled {
                // Whatever the web screens kept only on this device comes into the native store
                // first (plan 1.6), then shared PDFs are imported natively.
                Task { [database] in
                    await LegacyMigration.run(database: database)
                    self.sync.requestSync(reason: "legacy migration")
                }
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
    /// The harness signs out (nil) and in again: the session the native requests carry changes,
    /// and the cookie watcher reacts as it does to the web view's cookie.
    func testSetSession(_ session: String?) {
        Server.testSession = session
        cookieWatcher.cookiesDidChange(in: WKWebsiteDataStore.default().httpCookieStore)
    }
    #endif

    func cardsNewPerDay(_ n: Int) {
        guard n != CardReminders.storedNewPerDay || UserDefaults.standard.object(forKey: CardReminders.newPerDayKey) == nil else { return }
        CardReminders.storedNewPerDay = n
        if isPhone { Task { [database] in await CardReminders.schedule(database: database) } }
    }

    /// Wires the socket to this store's sync engine.
    private func attach(_ sync: SyncEngine) {
        sync.socket = socket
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
        sync.onWake = { [socket, weak self] reason in
            if reason == "online" { socket.wake() }
            // Back online or in the foreground: questions asked offline go now (AskOutbox, FT-032).
            if reason == "online" || reason == "foreground", let database = self?.database {
                Task { await AskOutbox.drain(database: database) }
            }
            // Back online or in the foreground: settings changed while away go now.
            if reason == "online" || reason == "foreground", ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil {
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
            openNotebook = nil
            // The stand-in's engine stops; its late replies can't reach the store that replaces it.
            sync.stop()
            let wasSignedIn = sync.isSignedIn
            database = opened
            sync = SyncEngine(db: opened)
            if !wasSignedIn { sync.signedOut() }
            library = LibraryModel(database: opened, sync: sync)
            importer = Importer(database: opened, sync: sync)
            cards = CardsModel(database: opened, sync: sync)
            today = TodayModel(database: opened, sync: sync)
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
    enum ShellRequest: Equatable { case cards, capture, today, library }
    var shellRequest: ShellRequest?
    /// A shortcut asked capture to start recording a voice note (CaptureScreen takes it once).
    var voiceRequested = false
    /// Why a link can't open here (a Mac-only page): shown once, then cleared.
    var routeNotice: String?

    /// The one route (plan 5.3) for every way in: padsync:// links (widget, shortcuts, Handoff),
    /// notifications, Today and the reader's buttons. App paths (/notebook?id=…#section-…, /cards,
    /// /today) and padsync://notebook/<id>?section=…&offset=…, padsync://cards, padsync://capture.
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
            case "cards": return route("/cards" + (query["notebook"].map { "?notebook=\($0)" } ?? ""))
            case "capture":
                if query["mode"] == "voice" { voiceRequested = true }
                return route("/?capture=1")
            case "today": return route("/today")
            default: return route("/")
            }
        }
        guard NativeShell.enabled else { return openWeb(path) }
        let query = Dictionary((url.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { a, _ in a })
        routedAt = .now
        switch url.path {
        case "/notebook":
            guard let id = query["id"] else { return }
            let section = url.fragment.flatMap { $0.hasPrefix("section-") ? String($0.dropFirst("section-".count)) : nil }
            open(notebook: id, at: section.map { RouteTarget(sectionId: $0) })
        case "/cards":
            if let deck = query["notebook"] { cards.deck = deck }
            openNotebook = nil
            shellRequest = .cards
        case "/today":
            openNotebook = nil
            shellRequest = isPhone ? .cards : .today
        case "/" where query["capture"] == "1":
            openNotebook = nil
            shellRequest = isPhone ? .capture : .library
        case "/", "":
            openNotebook = nil
            shellRequest = .library
        default:
            // Course sources, the chat, settings for the AI: the Mac's (plan §2.3).
            routeNotice = "That opens on your Mac."
        }
    }

    /// Shows a page of the web app (a path such as /cards?notebook=…), closing the notebook.
    func openWeb(_ path: String) {
        routedAt = .now
        openNotebook = nil
        webRoute = WebRoute(path: path)
    }

    /// Imports files natively (plan 6.3) into a folder, or as books.
    func importFiles(_ urls: [URL], folder: String?, asBook: Bool = false) {
        Task {
            let made = await importer.run(urls, folder: folder, asBook: asBook)
            if made.count == 1 { open(notebook: made[0]) }
        }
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
        openNotebook = NotebookRoute(id: id, target: target)
    }

    /// Back to the library from a notebook: the web screen shows `/`, whatever page (Cards, say)
    /// it was on underneath; already on `/`, it is left as it was (its scroll and search).
    func openLibrary() {
        routedAt = .now
        openNotebook = nil
        // The native shell is underneath; the web screens need their library loaded.
        if !NativeShell.enabled { webRoute = WebRoute(path: "/", reloadIfCurrent: false) }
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
        if NativeShell.enabled {
            // Imported natively; each file leaves the inbox once its notebook is saved.
            routedAt = .now
            Task {
                let made = await importer.drainInbox()
                if made.count == 1 { openNotebook = NotebookRoute(id: made[0]) }
            }
            return true
        }
        // The library imports them: show it, wherever the web view was (Settings, Cards); already
        // there, it stays as it is and the event below starts the import.
        routedAt = .now
        openNotebook = nil
        webRoute = WebRoute(path: "/", reloadIfCurrent: false)
        // The web view may still be loading; the library also checks when it mounts.
        NotificationCenter.default.post(name: Inbox.waiting, object: nil)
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
        socket.active = isStorageDurable && foreground && ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil
    }

    /// The job collectors run in the foreground with the native screens (the web screens run their own).
    func updateJobs() {
        if foreground && isStorageDurable && NativeShell.enabled && ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil {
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
            foreground = false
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

/// Tells the app when the web view's sign-in cookie changes: signed in, signed out (nil) or replaced.
@MainActor
final class CookieWatcher: NSObject, WKHTTPCookieStoreObserver {
    var onSessionChange: (String?) -> Void = { _ in }
    private var lastSession: String?
    /// The session at launch is known (or a change has been seen), so a sign-out is a change from it.
    private var seeded = false

    override init() {
        super.init()
        WKWebsiteDataStore.default().httpCookieStore.add(self)
        Task { @MainActor in
            let session = await Server.sessionCookie()?.value
            guard !seeded else { return }
            seeded = true
            lastSession = session
        }
    }

    nonisolated func cookiesDidChange(in store: WKHTTPCookieStore) {
        Task { @MainActor in
            let session = await Server.sessionCookie()?.value
            seeded = true
            guard session != lastSession else { return }
            lastSession = session
            onSessionChange(session)
        }
    }
}

/// A page of the web app to load; a new id loads it again even if the path is the same, unless
/// `reloadIfCurrent` is false and the web view is already there.
struct WebRoute: Identifiable, Hashable {
    let id = UUID()
    let path: String
    var reloadIfCurrent = true

    /// Whether the web view, showing `current`, must load this route.
    func needsLoad(from current: URL?) -> Bool {
        guard !reloadIfCurrent, let current, let target = URL(string: path, relativeTo: Server.baseURL) else { return true }
        return current.host != target.host || current.path != target.path || (current.query ?? "") != (target.query ?? "")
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

/// The web app (library, chat, settings) with the native notebook editor over it.
struct RootView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(Appearance.key) private var theme = Appearance.system
    @AppStorage(NativeShell.key) private var nativeShell = true

    var body: some View {
        @Bindable var model = model
        Group {
            if nativeShell {
                // Native screens (plan 5.2): no web view is mounted at launch.
                Group { if model.isPhone { PhoneShell() } else { PadShell() } }
                    .id(ObjectIdentifier(model.database))
                    .sheet(item: $model.webRoute) { route in
                        NavigationStack {
                            WebFallbackView(path: route.path)
                                .navigationBarTitleDisplayMode(.inline)
                                .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { model.webRoute = nil } } }
                        }
                    }
            } else {
                webRoot
            }
        }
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
            .preferredColorScheme(nativeShell ? theme.scheme : nil)
            // The widget's padsync://notebook/<id> links.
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

    /// The previous web screens, kept behind the Settings switch (plan 13.5).
    @ViewBuilder private var webRoot: some View {
        @Bindable var model = model
        WebScreen(database: model.database, covered: model.openNotebook != nil, route: model.webRoute,
                  onCardsNewPerDay: { [model] n in model.cardsNewPerDay(n) },
                  onStoreWrite: { [sync = model.sync] in sync.requestSync(reason: "web store write") }) { id in
            model.openNotebook = NotebookRoute(id: id)
        }
            // A store reopened by Retry gets a web view (and store bridge) of its own.
            .id(ObjectIdentifier(model.database))
            .ignoresSafeArea()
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
