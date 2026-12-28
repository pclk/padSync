import AppKit
import Foundation
import Observation
import PadData
import PadModel

/// Shared preferences and server diagnostics for native macOS Settings.
@MainActor @Observable
final class MacSettingsModel {
    enum AppearancePreference: String, CaseIterable, Identifiable {
        case system = "System"
        case light = "Light"
        case dark = "Dark"
        var id: String { rawValue }

        @MainActor func apply() {
            switch self {
            case .system: NSApp.appearance = nil
            case .light: NSApp.appearance = NSAppearance(named: .aqua)
            case .dark: NSApp.appearance = NSAppearance(named: .darkAqua)
            }
        }
    }

    struct DeviceTokenRow: Identifiable, Equatable, Sendable {
        let id: String
        let name: String
        let createdAt: String
        let lastUsedAt: String?
        var courseAccess: String = "off"
    }

    private(set) var loading = false
    private(set) var error: String?
    private(set) var notice: String?

    private(set) var serverAuthed = false
    private(set) var serverLogin: String?
    private(set) var canvasConfigured = false
    private(set) var tokens: [DeviceTokenRow] = []
    private(set) var newlyCreatedToken: String?
    private(set) var allModels: [MacChatModel.CatalogChoice] = []
    var catalog: [MacChatModel.CatalogChoice] { allModels.filter { isEnabled($0) } }

    @ObservationIgnored var onChatSettingsChanged: (() -> Void)?
    private(set) var prefs: [String: JSONValue] = [:]
    private(set) var timings: [String: JSONValue] = [:]
    private(set) var canEditTiming = false
    private(set) var prefsLoaded = false
    private(set) var saving = false
    private(set) var canvasResult: String?
    var appearance: AppearancePreference = .system {
        didSet {
            UserDefaults.standard.set(appearance.rawValue, forKey: Self.appearanceKey)
            appearance.apply()
        }
    }
    private static let appearanceKey = "padsync.mac.appearance"

    @ObservationIgnored private let client: MacChatClient
    @ObservationIgnored private let store: MacStore

    init(store: MacStore, client: MacChatClient = MacChatClient()) {
        self.store = store
        self.client = client
        if let raw = UserDefaults.standard.string(forKey: Self.appearanceKey),
           let pref = AppearancePreference(rawValue: raw) {
            self.appearance = pref
            pref.apply()
        }
    }

    func refresh() async {
        guard !loading, !saving else { return }
        loading = true
        defer { loading = false }
        error = nil

        async let timingTask = try? client.json("/api/sync-config")
        async let statusTask = try? client.getStatus()
        async let tokensTask = try? client.listTokens()
        async let prefsTask = try? client.getPrefs()
        async let catalogTask = try? client.getCatalog()

        if let st = await statusTask {
            serverAuthed = st["authed"]?.bool ?? false
            serverLogin = st["login"]?.string
            canvasConfigured = st["canvas"]?["configured"]?.bool ?? false
        }
        if let rawTokens = await tokensTask {
            tokens = rawTokens.compactMap { t in
                guard let id = t["id"]?.string else { return nil }
                return DeviceTokenRow(
                    id: id,
                    name: t["name"]?.string ?? "Bridge token",
                    createdAt: t["createdAt"]?.string ?? "",
                    lastUsedAt: t["lastUsedAt"]?.string,
                    courseAccess: t["courseAccess"]?.string ?? "off"
                )
            }
        }
        let response = await prefsTask
        prefsLoaded = response?["prefs"]?.object != nil
        prefs = response?["prefs"]?.object ?? [:]
        let timing = await timingTask
        timings = timing?.object ?? [:]
        canEditTiming = timing?["admin"]?.bool == true
        allModels = MacChatModel.CatalogChoice.choices(await catalogTask ?? .null, disabled: nil)
    }

    func savePreference(_ key: String, _ value: JSONValue) async {
        // The composer can write a complete model choice before Settings has opened.
        guard prefsLoaded || key == "chat.defaultModel", !loading, !saving else { return }
        saving = true
        error = nil
        defer { saving = false }
        do {
            _ = try await client.putPref(key: key, value: value)
            prefs[key] = value
            if key == "chat.defaultModel" || key == "chat.disabledModels" { onChatSettingsChanged?() }
            flash("Saved across devices")
        } catch { self.error = error.localizedDescription }
    }

    func isEnabled(_ choice: MacChatModel.CatalogChoice) -> Bool {
        prefs["chat.disabledModels"]?[choice.account]?.array?.contains(.string(choice.model)) != true
    }

    func setEnabled(_ choice: MacChatModel.CatalogChoice, _ enabled: Bool) async {
        var hidden = prefs["chat.disabledModels"]?.object ?? [:]
        var ids = hidden[choice.account]?.array ?? []
        ids.removeAll { $0 == .string(choice.model) }
        if !enabled { ids.append(.string(choice.model)) }
        hidden[choice.account] = ids.isEmpty ? nil : .array(ids)
        await savePreference("chat.disabledModels", hidden.isEmpty ? .null : .object(hidden))
    }

    // Mirror bridge/subagent-policy.ts until the user explicitly customizes the allowlist.
    var allowedModels: [String: JSONValue] {
        if let saved = prefs["ai.subagents"]?["models"]?.object { return saved }
        var result: [String: JSONValue] = [:]
        for choice in catalog where !choice.isWork && !choice.more {
            var models = result[choice.account]?.object ?? [:]
            models[choice.model] = choice.fullRange
            result[choice.account] = .object(models)
        }
        return result
    }

    func setRange(_ choice: MacChatModel.CatalogChoice, _ range: JSONValue?) async {
        var allowed = allowedModels
        var models = allowed[choice.account]?.object ?? [:]
        models[choice.model] = range
        allowed[choice.account] = models.isEmpty ? nil : .object(models)
        await updateSubagents("models", .object(allowed))
    }

    func updateSubagents(_ field: String, _ value: JSONValue?) async {
        var policy = prefs["ai.subagents"]?.object ?? [:]
        policy[field] = value
        await savePreference("ai.subagents", .object(policy))
    }

    func saveTiming(_ changes: [String: Int]) async {
        guard canEditTiming, !loading, !saving else { return }
        saving = true
        error = nil
        defer { saving = false }
        do {
            let body = JSONValue.object(changes.mapValues { .int(Int64($0)) })
            let result = try await client.json("/api/sync-config", method: "PUT", body: body)
            if let next = result.object { timings = next }
            flash("Saved for all devices")
        } catch { self.error = error.localizedDescription }
    }

    func checkCanvas() async {
        canvasResult = "Checking…"
        do {
            let result = try await client.json("/api/canvas/status", method: "POST")
            canvasResult = result["ok"]?.bool == true ? "Connected as " + (result["name"]?.string ?? "unknown") : result["error"]?.string ?? "Connection failed"
        } catch { canvasResult = error.localizedDescription }
    }

    func createBridgeToken(name: String) async {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        do {
            let res = try await client.createToken(name: clean)
            newlyCreatedToken = res["token"]?.string
            if let rawTokens = try? await client.listTokens() {
                tokens = rawTokens.compactMap { t in
                    guard let id = t["id"]?.string else { return nil }
                    return DeviceTokenRow(
                        id: id,
                        name: t["name"]?.string ?? "Bridge token",
                        createdAt: t["createdAt"]?.string ?? "",
                        lastUsedAt: t["lastUsedAt"]?.string,
                        courseAccess: t["courseAccess"]?.string ?? "off"
                    )
                }
            }
            flash("Created bridge token")
        } catch {
            self.error = error.localizedDescription
        }
    }

    func setCourseAccess(_ id: String, level: String) async {
        guard !saving else { return }
        saving = true
        defer { saving = false }
        do {
            _ = try await client.json("/api/tokens/\(id)/courses", method: "PUT", body: .object(["access": .string(level)]))
            if let index = tokens.firstIndex(where: { $0.id == id }) { tokens[index].courseAccess = level }
            flash("Course access saved")
        } catch { self.error = error.localizedDescription }
    }

    func revokeToken(_ id: String) async {
        do {
            try await client.revokeToken(id: id)
            tokens.removeAll { $0.id == id }
            flash("Revoked token")
        } catch {
            self.error = error.localizedDescription
        }
    }

    func recoverSync() {
        store.sync.redownload()
        flash("Re-download requested")
    }

    func syncNow() {
        store.sync.requestSync(after: 0, reason: "settings")
        flash("Sync requested")
    }

    private func flash(_ msg: String) {
        notice = msg
        Task {
            try? await Task.sleep(for: .seconds(2))
            if notice == msg { notice = nil }
        }
    }
}
