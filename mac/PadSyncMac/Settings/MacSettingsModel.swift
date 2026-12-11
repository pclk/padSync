import AppKit
import Foundation
import Observation
import PadData
import PadModel

/// Native macOS Settings model (`⌘,`): manages Account status, Appearance, Default AI Model,
/// Sync diagnostics, Mac Bridge status & Device Tokens—without booting `WKWebView`.
@MainActor @Observable
final class MacSettingsModel {
    enum AppearancePreference: String, CaseIterable, Identifiable {
        case system = "System"
        case light = "Light"
        case dark = "Dark"
        var id: String { rawValue }

        func apply() {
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
    }

    private(set) var loading = false
    private(set) var error: String?
    private(set) var notice: String?

    private(set) var serverAuthed = false
    private(set) var serverLogin: String?
    private(set) var canvasConfigured = false
    private(set) var tokens: [DeviceTokenRow] = []
    private(set) var newlyCreatedToken: String?
    private(set) var catalog: [MacChatModel.CatalogChoice] = []

    var defaultAgent: String = "claude"
    var defaultModel: String = ""
    var appearance: AppearancePreference = .system {
        didSet {
            UserDefaults.standard.set(appearance.rawValue, forKey: Self.appearanceKey)
            appearance.apply()
        }
    }
    var followIdleSeconds: Int = 5 {
        didSet {
            UserDefaults.standard.set(followIdleSeconds, forKey: Self.followIdleKey)
        }
    }

    private static let appearanceKey = "padsync.mac.appearance"
    private static let followIdleKey = "padsync.mac.followIdleSeconds"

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
        let savedIdle = UserDefaults.standard.integer(forKey: Self.followIdleKey)
        if savedIdle > 0 { self.followIdleSeconds = savedIdle }
    }

    func refresh() async {
        loading = true
        defer { loading = false }
        error = nil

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
                    lastUsedAt: t["lastUsedAt"]?.string
                )
            }
        }
        if let prefs = await prefsTask,
           let def = prefs["prefs"]?["chat.defaultModel"]?.object {
            defaultAgent = def["agent"]?.string ?? "claude"
            defaultModel = def["options"]?["model"]?.string ?? ""
        }
        if let cat = await catalogTask {
            var choices: [MacChatModel.CatalogChoice] = []
            for acc in cat["accounts"]?.array ?? [] {
                let agent = acc["agent"]?.string ?? "claude"
                for m in acc["models"]?.array ?? [] {
                    let mid = m["id"]?.string ?? m.string ?? ""
                    let label = m["label"]?.string ?? (mid.isEmpty ? agent.capitalized : "\(agent.capitalized) · \(mid)")
                    let key = "\(agent):\(mid)"
                    if !choices.contains(where: { $0.id == key }) {
                        choices.append(.init(id: key, agent: agent, model: mid, label: label))
                    }
                }
            }
            if !choices.isEmpty { catalog = choices }
        }
    }

    func saveDefaultModel(agent: String, model: String) async {
        defaultAgent = agent
        defaultModel = model
        var opts: [String: JSONValue] = [:]
        if !model.isEmpty { opts["model"] = .string(model) }
        do {
            _ = try await client.putPref(
                key: "chat.defaultModel",
                value: .object(["agent": .string(agent), "options": .object(opts)])
            )
            flash("Saved default model")
        } catch {
            self.error = error.localizedDescription
        }
    }

    func createBridgeToken(name: String) async {
        let clean = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        do {
            let res = try await client.createToken(name: clean)
            newlyCreatedToken = res["token"]?.string
            await refresh()
            flash("Created bridge token")
        } catch {
            self.error = error.localizedDescription
        }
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
