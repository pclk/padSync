import BackgroundTasks
import Foundation
import GRDB
import UIKit
import UserNotifications
import WidgetKit

/// "Cards to review" reminders on the iPhone (docs/developer/11-studying.md). A free Apple ID can't receive push
/// notifications, so the app schedules local ones from the cards in its own store: one a day at
/// `hour` for the next week, counting what will be waiting then, and the icon's badge for what is
/// waiting now. Rescheduled whenever the app goes to the background, so reviewing on any device
/// moves them once this one has synced.
enum CardReminders {
    static let hour = 9
    static let days = 7
    /// The web's default (src/lib/settings.ts useCardsPerDay).
    static let defaultNewPerDay = 20
    static let prefix = "padsync.cards."
    /// Where the web view's daily new-card setting is kept here, for a launch before the page loads.
    static let newPerDayKey = "padsync.cards.newPerDay"

    /// The daily new-card limit the web app last told the app (WebScreen's `cardsNewPerDay`), 0–500.
    static var storedNewPerDay: Int {
        get {
            let v = UserDefaults.standard.object(forKey: newPerDayKey) as? Int
            return v.flatMap { (0...500).contains($0) ? $0 : nil } ?? defaultNewPerDay
        }
        set {
            guard (0...500).contains(newValue) else { return }
            UserDefaults.standard.set(newValue, forKey: newPerDayKey)
        }
    }

    /// What each card asks, as in src/lib/cards.ts promptsOf: once for a basic card, once per cloze number.
    nonisolated static func prompts(front: String, cloze: Bool) -> [Int] {
        guard cloze, let re = try? NSRegularExpression(pattern: #"\{\{c(\d+)::"#) else { return [0] }
        let ns = Set(re.matches(in: front, range: NSRange(front.startIndex..., in: front)).compactMap { m in
            Range(m.range(at: 1), in: front).flatMap { Int(front[$0]) }
        }.filter { $0 > 0 })
        return ns.isEmpty ? [0] : ns.sorted()
    }

    /// One thing a card asks: when it's due and when it was first answered (both nil if never).
    struct Prompt: Equatable, Sendable {
        var due: Date?
        var first: Date?
    }

    /// Every prompt of the live cards. Suspended and deleted cards are left out, and so are cards
    /// still waiting in the approval queue or excluded there (`status`, src/lib/cards.ts buildQueue).
    nonisolated static func prompts(cards: [Entity], states: [String: Entity]) -> [Prompt] {
        cards.filter { card in
            let status = card.data["status"]?.string
            return !card.deleted && card.data["suspended"]?.bool != true && (status == nil || status == "approved")
        }.flatMap { card in
            prompts(front: card.data["front"]?.string ?? "", cloze: card.data["type"]?.string == "cloze").map { n -> Prompt in
                guard let s = states["\(card.id):\(n)"], !s.deleted, (s.data["reps"]?.double ?? 0) > 0,
                      let due = s.data["due"]?.double else { return Prompt() }
                let date = { (ms: Double?) in ms.map { Date(timeIntervalSince1970: $0 / 1000) } }
                return Prompt(due: date(due), first: date(s.data["firstAt"]?.double))
            }
        }
    }

    /// How many are waiting at `date`: due by then, plus that day's new cards (today's allowance
    /// less those already introduced today).
    nonisolated static func waiting(_ prompts: [Prompt], at date: Date, now: Date, calendar: Calendar = .current, newPerDay: Int = defaultNewPerDay) -> Int {
        let due = prompts.count { $0.due.map { $0 <= date } ?? false }
        let unseen = prompts.count { $0.due == nil }
        let today = calendar.isDate(date, inSameDayAs: now)
        let introduced = today ? prompts.count { $0.first.map { calendar.isDate($0, inSameDayAs: now) } ?? false } : 0
        return due + min(max(0, newPerDay - introduced), unseen)
    }

    /// The reminders ahead of `now`: (id, when, count), only for days with something waiting.
    nonisolated static func plan(_ prompts: [Prompt], now: Date, calendar: Calendar = .current, newPerDay: Int = defaultNewPerDay) -> [(id: String, at: Date, count: Int)] {
        (0..<days).compactMap { d in
            guard let day = calendar.date(byAdding: .day, value: d, to: calendar.startOfDay(for: now)),
                  let at = calendar.date(bySettingHour: hour, minute: 0, second: 0, of: day), at > now else { return nil }
            let count = waiting(prompts, at: at, now: now, calendar: calendar, newPerDay: newPerDay)
            return count > 0 ? ("\(prefix)\(d)", at, count) : nil
        }
    }

    /// The daily reminder is opt-in (plan 9.5): permission is asked only when it's turned on in
    /// Settings, never by scheduling. On by default once allowed, so an install that already had
    /// reminders keeps them.
    static let enabledKey = "padsync.cards.reminders"
    static var enabled: Bool {
        get { UserDefaults.standard.object(forKey: enabledKey) as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: enabledKey) }
    }
    static let category = "padsync.cards.reminder"
    static let reviewAction = "review"
    static let laterAction = "later"
    static let laterId = "padsync.cards.later"

    /// The notification's actions: Review now opens the app at Cards; Remind me later asks again in an hour.
    static func registerCategory(center: UNUserNotificationCenter = .current()) {
        let review = UNNotificationAction(identifier: reviewAction, title: "Review now", options: [.foreground])
        let later = UNNotificationAction(identifier: laterAction, title: "Remind me later", options: [])
        center.setNotificationCategories([UNNotificationCategory(identifier: category, actions: [review, later], intentIdentifiers: [])])
    }

    /// The reminder's words: generic, since an exact count on the Lock Screen goes stale as soon as
    /// another device reviews. The badge carries the count, updated whenever the app runs.
    static func content() -> UNMutableNotificationContent {
        let content = UNMutableNotificationContent()
        content.title = "Cards to review"
        content.body = "Some cards are waiting for you."
        content.sound = .default
        content.categoryIdentifier = category
        content.userInfo = ["path": "/cards"]
        return content
    }

    /// The Review widget's snapshot (plan 10.5): the count now and each hour of the next day.
    static func publishSnapshot(_ list: [Prompt], now: Date, newPerDay: Int) {
        guard AppGroup.folder != nil else { return }
        let points = (0...24).map { h -> ReviewSnapshot.Point in
            let at = now.addingTimeInterval(Double(h) * 3600)
            return .init(at: at, count: list.isEmpty ? 0 : waiting(list, at: at, now: now, newPerDay: newPerDay))
        }
        let snap = ReviewSnapshot(made: now, points: points)
        guard snap != ReviewSnapshot.load() else { return }
        snap.save()
        WidgetCenter.shared.reloadTimelines(ofKind: "ReviewCards")
    }

    /// Remind me later: once more, an hour from now.
    static func remindLater(center: any ReminderCenter = SystemReminderCenter(), now: Date = .now) async {
        let trigger = UNTimeIntervalNotificationTrigger(timeInterval: max(60, now.addingTimeInterval(3600).timeIntervalSinceNow), repeats: false)
        try? await center.add(UNNotificationRequest(identifier: laterId, content: content(), trigger: trigger))
    }

    /// Turns the reminder on from Settings: asks for permission (the only place that does), then schedules.
    static func turnOn(database: AppDatabase, center: any ReminderCenter = SystemReminderCenter()) async -> Bool {
        enabled = true
        let allowed = (try? await center.requestAuthorization()) == true
        await schedule(database: database, center: center)
        return allowed
    }

    /// Replaces the reminders and the badge with what the store's cards say. Never asks for
    /// permission (Settings does). With no cards (the last one deleted, here or elsewhere), or the
    /// reminder off, clears this app's reminders; the badge follows the cards when allowed. A store
    /// that can't be read changes nothing.
    static func schedule(database: AppDatabase, center: any ReminderCenter = SystemReminderCenter(), newPerDay: Int? = nil, now: Date = .now, enabled on: Bool? = nil) async {
        let cards: [Entity], states: [String: Entity]
        do {
            (cards, states) = try await database.writer.read { db in
                (try Entity.filter(sql: "kind = 'card' AND deleted = 0").fetchAll(db),
                 Dictionary(try Entity.filter(sql: "kind = 'cardstate'").fetchAll(db).map { ($0.id, $0) }) { a, _ in a })
            }
        } catch {
            return
        }
        let limit = newPerDay ?? storedNewPerDay
        let ours = await center.pendingIds().filter { $0.hasPrefix(prefix) }
        if cards.isEmpty {
            publishSnapshot([], now: now, newPerDay: limit)
            center.removePending(ours)
            let allowed = await center.isAuthorized()
            if !ours.isEmpty || allowed { try? await center.setBadge(0) }
            return
        }
        let list = prompts(cards: cards, states: states)
        publishSnapshot(list, now: now, newPerDay: limit)
        guard await center.isAuthorized() else {
            // Notifications off (never allowed, denied, or turned off since): ones queued while
            // they were on can never arrive; leave nothing of ours pending.
            center.removePending(ours)
            return
        }
        center.removePending(ours)
        try? await center.setBadge(waiting(list, at: now, now: now, newPerDay: limit))
        guard on ?? enabled else { return }
        for r in plan(list, now: now, newPerDay: limit) {
            let content = content()
            content.badge = r.count as NSNumber
            let parts = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute], from: r.at)
            try? await center.add(UNNotificationRequest(identifier: r.id, content: content, trigger: UNCalendarNotificationTrigger(dateMatching: parts, repeats: false)))
        }
    }
}

/// What reminders need of the notification center (tests stand in for it).
protocol ReminderCenter {
    func pendingIds() async -> [String]
    func removePending(_ ids: [String])
    func add(_ request: UNNotificationRequest) async throws
    func setBadge(_ count: Int) async throws
    /// Allowed to notify already: never asks.
    func isAuthorized() async -> Bool
    func requestAuthorization() async throws -> Bool
}

struct SystemReminderCenter: ReminderCenter {
    private var center: UNUserNotificationCenter { .current() }
    func pendingIds() async -> [String] { await center.pendingNotificationRequests().map(\.identifier) }
    func removePending(_ ids: [String]) { if !ids.isEmpty { center.removePendingNotificationRequests(withIdentifiers: ids) } }
    func add(_ request: UNNotificationRequest) async throws { try await center.add(request) }
    func setBadge(_ count: Int) async throws { try await center.setBadgeCount(count) }
    func isAuthorized() async -> Bool { [.authorized, .provisional, .ephemeral].contains(await center.notificationSettings().authorizationStatus) }
    func requestAuthorization() async throws -> Bool { try await center.requestAuthorization(options: [.alert, .sound, .badge]) }
}

/// Keeps the phone's badge and reminders current when cards are reviewed on another device (plan
/// 9.5): a background app refresh pulls the changes and reschedules. iOS decides when it runs.
@MainActor
enum CardRefresh {
    static let identifier = "padsync.cards.refresh"
    private static var registered = false

    static func register(database: AppDatabase, sync: SyncEngine) {
        guard !registered else { return }
        registered = true
        BGTaskScheduler.shared.register(forTaskWithIdentifier: identifier, using: .main) { task in
            guard let task = task as? BGAppRefreshTask else { return }
            MainActor.assumeIsolated {
                submit()
                let work = Task {
                    sync.wake(reason: "background refresh")
                    try? await Task.sleep(for: .seconds(8))
                    await CardReminders.schedule(database: database)
                    task.setTaskCompleted(success: true)
                }
                task.expirationHandler = { work.cancel() }
            }
        }
        submit()
    }

    /// Asks for the next refresh, no sooner than a few hours from now.
    static func submit() {
        let request = BGAppRefreshTaskRequest(identifier: identifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 4 * 3600)
        try? BGTaskScheduler.shared.submit(request)
    }
}
