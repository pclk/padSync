import Foundation

/// Handoff to the Mac: while a notebook is open, the editor publishes which notebook and page it
/// shows, so the Mac's Dock offers to continue there. The Mac app opens that page
/// (mac/PadSyncMac/App/Links.swift); without it, Safari opens the same page on the site, from the
/// activity's web address. Both apps must be signed by the same team.
enum Handoff {
    static let notebookType = "com.weiheng.padsync.notebook"

    /// The notebook's address on the site, at the page if there is one.
    static func webpageURL(notebookId: String, sectionId: String?) -> URL {
        var path = "/notebook?id=\(notebookId)"
        if let sectionId { path += "#section-\(sectionId)" }
        return Server.url(path)
    }

    static func userInfo(notebookId: String, sectionId: String?) -> [String: String] {
        var info = ["notebookId": notebookId]
        if let sectionId { info["sectionId"] = sectionId }
        return info
    }

    @MainActor
    static func activity(notebookId: String, sectionId: String?, title: String) -> NSUserActivity {
        let activity = NSUserActivity(activityType: notebookType)
        activity.title = title.isEmpty ? "Notebook" : title
        activity.isEligibleForHandoff = true
        activity.isEligibleForSearch = false
        update(activity, notebookId: notebookId, sectionId: sectionId)
        return activity
    }

    @MainActor
    static func update(_ activity: NSUserActivity, notebookId: String, sectionId: String?) {
        activity.userInfo = userInfo(notebookId: notebookId, sectionId: sectionId)
        activity.webpageURL = webpageURL(notebookId: notebookId, sectionId: sectionId)
        activity.needsSave = true
    }
}
