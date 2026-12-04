import Foundation
import Testing
@testable import padSync

/// PS-044: a settings change made offline survives a relaunch and goes once back online, with
/// the time it was made. PS-074: the Retell prompt reads the section.
@MainActor
struct DeviceSettingsStoreTests {
    /// The server's /api/prefs, merging per setting like worker/src/api/account.ts.
    final class Server: @unchecked Sendable {
        var online = false
        var stored: [String: JSONValue] = [:]
        var puts: [[String: JSONValue]] = []

        func send(_ req: URLRequest) async throws -> (Data, Int) {
            guard online else { throw URLError(.notConnectedToInternet) }
            if req.httpMethod == "PUT", let body = req.httpBody, case .object(let patch)? = try JSONValue.parse(body)["value"] {
                puts.append(patch)
                for (k, e) in patch where (stored[k]?["at"]?.int ?? -1) <= (e["at"]?.int ?? 0) { stored[k] = e }
            }
            return (JSONValue.object(["prefs": .object([DeviceSettingsStore.prefKey: .object(stored)])]).serialized(), 200)
        }
    }

    @Test func anOfflineChangeSurvivesARelaunchAndGoesWithItsOwnTime() async throws {
        let suite = "padsync-settings-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let server = Server()

        let first = DeviceSettingsStore(defaults: defaults, send: server.send)
        var rail = first.settings.rail
        rail.dock = rail.dock == .left ? .right : .left
        first.setRail(rail)
        let editedAt = try #require(first.pending[DeviceSettings.railKey]).at
        await first.flush() // offline: fails
        #expect(first.pending[DeviceSettings.railKey] != nil)
        #expect(defaults.data(forKey: DeviceSettingsStore.pendingKey) != nil)

        // Quit and relaunch, still offline: the change is there.
        let relaunched = DeviceSettingsStore(defaults: defaults, send: server.send)
        #expect(relaunched.settings.rail.dock == rail.dock)

        // Online again, no new edit: refresh sends it, with the time it was made.
        server.online = true
        try await Task.sleep(for: .milliseconds(20))
        await relaunched.refresh()
        #expect(server.puts.count == 1)
        #expect(server.puts[0][DeviceSettings.railKey]?["at"]?.int == editedAt)
        #expect(relaunched.pending.isEmpty)
        #expect(relaunched.settings.rail.dock == rail.dock)
        #expect(defaults.data(forKey: DeviceSettingsStore.cacheKey) != nil)
    }

    @Test func retellReadsTheSectionLikeTheWeb() {
        #expect(ChatPrompt.reading.first { $0.id == "r-retell" }?.context == .section)
    }
}
