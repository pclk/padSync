import AppKit
@preconcurrency import UserNotifications

/// Notifications the page asks for (a finished reply, finished background work, new cards to
/// review) and the Dock badge (cards waiting for approval). The page only asks while nobody looks at
/// the window (src/lib/mac-app.ts), so a notification is never shown over padSync itself.
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    /// Clicking a notification: bring the window back, at `path` if it has one.
    var onOpen: (String?) -> Void = { _ in }
    /// Everything asked for, newest last: the harness reads it (TestControlServer).
    private(set) var log: [PageNotice] = []
    private(set) var badge = 0
    private var asked = false
    /// Notifications need an app with a bundle id; a bare binary (swift run) has none.
    private let center: UNUserNotificationCenter? = Bundle.main.bundleIdentifier == nil ? nil : .current()

    override init() {
        super.init()
        center?.delegate = self
    }

    func post(_ notice: PageNotice) {
        log.append(notice)
        if log.count > 50 { log.removeFirst(log.count - 50) }
        guard let center else { return }
        let content = UNMutableNotificationContent()
        content.title = notice.title
        content.body = notice.body
        // Only what needs you, while you're away, grouped by task, and silent by default (P-30).
        content.sound = nil
        content.threadIdentifier = notice.kind
        if let path = notice.path { content.userInfo = ["path": path] }
        let request = UNNotificationRequest(identifier: notice.id, content: content, trigger: nil)
        Task {
            if !asked {
                asked = true
                _ = try? await center.requestAuthorization(options: [.alert, .sound])
            }
            try? await center.add(request)
        }
    }

    func setBadge(_ count: Int) {
        badge = count
        NSApp.dockTile.badgeLabel = count > 0 ? (count > 99 ? "99+" : String(count)) : nil
    }

    // MARK: UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let path = response.notification.request.content.userInfo["path"] as? String
        await MainActor.run { onOpen(Links.safePath(path)) }
    }

    /// The window is in front: the page wouldn't have asked, but a late one isn't shown either.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        []
    }
}
