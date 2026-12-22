import Foundation
import Testing
@testable import padSync

@MainActor
struct NotebookConnectionTests {
    @Test func preferenceSurvivesSuspensionAndRelaunch() throws {
        let suite = UUID().uuidString
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let socket = SyncSocket(nearbyRole: .ipad) { nil }
        let link = try #require(socket.nearby)
        let connection = NotebookConnection(link: link, key: "ipad", defaults: defaults)
        #expect(connection.preferLocal && link.enabled)
        connection.preferLocal = false
        #expect(!link.enabled)
        connection.active = false
        connection.active = true
        #expect(!link.enabled)
        let relaunched = NotebookConnection(link: link, key: "ipad", defaults: defaults)
        #expect(!relaunched.preferLocal && !link.enabled)
        relaunched.active = false
        relaunched.preferLocal = true
        #expect(!link.enabled)
        relaunched.active = true
        #expect(link.enabled)
    }

    @Test func liveRouteFollowsTransportIndependentlyOfSavedChanges() throws {
        let sync = SyncEngine(db: try .inMemory())
        let socket = SyncSocket(nearbyRole: .mac) { nil }
        let link = try #require(socket.nearby)
        let connection = NotebookConnection(link: link, key: UUID().uuidString)
        #expect(connection.route(sync) == .waiting)
        sync.socketLive = true
        #expect(connection.route(sync) == .server)
        link.onStatus(true)
        #expect(connection.route(sync) == .local)
        sync.socketLive = false
        #expect(connection.route(sync) == .local)
        link.onStatus(false)
        #expect(connection.route(sync) == .waiting)
        #expect(PreviewRoute(local: false, server: false, status: .synced) == .waiting)
        #expect(PreviewRoute(local: false, server: false, status: .offline) == .offline)
        #expect(PreviewRoute(local: false, server: false, status: .needsLogin) == .signedOut)
        #expect(PreviewRoute(local: false, server: false, status: .localOnly) == .deviceOnly)
    }
}
