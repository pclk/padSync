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
            let key = await MainActor.run { DeviceSettingsStore.prefKey }
            return (JSONValue.object(["prefs": .object([key: .object(stored)])]).serialized(), 200)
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

    @Test func oldHiddenPromptButtonComesBackButLaterChoicesStick() async throws {
        let suite = "padsync-settings-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let server = Server()
        let key = DeviceSettings.railKey
        let old = #"{"hidden":["text","prompts","dialogue"],"style":"bar","dock":"right","free":{"tools":[0.8,0.4]},"size":{"prompts":56}}"#
        server.stored[key] = DeviceSettingsStore.Entry(v: old, at: 1).json
        defaults.set(JSONValue.object(server.stored).serialized(), forKey: DeviceSettingsStore.cacheKey)
        let store = DeviceSettingsStore(defaults: defaults, send: server.send)
        let restored = store.settings.rail
        #expect(restored.showsPrompts && restored.circleOrder == [.tools, .prompts])
        #expect(restored.hidden == ["text", "dialogue"])
        #expect(restored.dock == .right && restored.free[.tools] == CGPoint(x: 0.8, y: 0.4))
        #expect(restored.size[.prompts] == 56)
        server.online = true
        await store.refresh()
        #expect(store.settings.rail == restored && store.pending.isEmpty && server.puts.isEmpty)

        var rail = restored
        rail.showsPrompts = false
        store.setRail(rail)
        let relaunched = DeviceSettingsStore(defaults: defaults, send: server.send)
        #expect(relaunched.settings.rail.circleOrder == [.tools])
        await relaunched.refresh()
        #expect(!relaunched.settings.rail.showsPrompts)
        rail.showsPrompts = true
        relaunched.setRail(rail)
        await relaunched.refresh()
        #expect(relaunched.settings.rail == restored)
    }

    @Test func retellReadsTheSectionLikeTheWeb() {
        #expect(ChatPrompt.reading.first { $0.id == "r-retell" }?.context == .section)
    }

    /// Settings' editors (DeviceSettingsScreen): a change to one field keeps the others as stored,
    /// including fields the app doesn't model (the lasso's shape), and shows at once.
    @Test func settingsEditsKeepWhatTheyDontChange() async throws {
        let suite = "padsync-settings-\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let server = Server()
        server.online = true
        server.stored[DeviceSettings.lassoKey] = DeviceSettingsStore.Entry(v: #"{"shape":"rect","circle":false,"lensSize":120}"#, at: 1).json
        let store = DeviceSettingsStore(defaults: defaults, send: server.send)
        await store.refresh()
        #expect(store.settings.lasso.lensSize == 120)
        store.patch(DeviceSettings.lassoKey, ["mode": .string("enclose")])
        let lasso = try #require(store.stored(DeviceSettings.lassoKey))
        #expect(lasso["shape"]?.string == "rect" && lasso["circle"]?.bool == false && lasso["mode"]?.string == "enclose")
        #expect(store.settings.lasso.mode == .enclose)
        store.patch(DeviceSettings.gesturesKey, [GestureKind.twoTap.rawValue: .string(GestureAction.tool(.eraser).raw)])
        #expect(store.settings.gestures[.twoTap] == .tool(.eraser) && store.settings.gestures[.threeTap] == .redo)
        var prompts = store.settings.prompts
        prompts[0].label = "Mark it"
        store.set(DeviceSettings.promptsKey, .array(prompts.map(\.json)))
        #expect(store.settings.prompts == prompts)
        await store.flush()
        #expect(store.pending.isEmpty && server.stored[DeviceSettings.lassoKey]?["v"]?.string?.contains("enclose") == true)
    }
}
