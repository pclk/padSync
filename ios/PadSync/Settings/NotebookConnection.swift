import PadData
import SwiftUI

/// Shared by the two native apps. The preference belongs to this device. Backgrounding
/// the iPad suspends the link without changing what the user chose.
@MainActor @Observable
final class NotebookConnection {
    private let link: NearbyLink?
    private let defaults: UserDefaults
    private let key: String
    private(set) var connected = false
    var active = true { didSet { apply() } }
    var preferLocal: Bool {
        didSet {
            defaults.set(preferLocal, forKey: key)
            apply()
        }
    }

    init(link: NearbyLink?, key: String, defaults: UserDefaults = .standard) {
        self.link = link
        self.key = key
        self.defaults = defaults
        preferLocal = defaults.object(forKey: key) as? Bool ?? true
        connected = link?.connected == true
        link?.onStatus = { [weak self] in self?.connected = $0 }
        apply()
    }

    private func apply() {
        link?.enabled = active && preferLocal
    }

    func route(_ sync: SyncEngine) -> PreviewRoute {
        PreviewRoute(local: connected, server: sync.socketLive, status: sync.status)
    }
}

/// The live path between the iPad and Mac, independent of the last saved edit.
/// A direct link can survive a brief server outage. An HTTP sync alone can't relay previews.
enum PreviewRoute: String {
    case local = "Local"
    case server = "Server"
    case waiting = "Connecting"
    case offline = "Offline"
    case signedOut = "Signed out"
    case deviceOnly = "Device only"

    init(local: Bool, server: Bool, status: SyncEngine.Status) {
        if local { self = .local }
        else if server { self = .server }
        else {
            switch status {
            case .needsLogin: self = .signedOut
            case .localOnly: self = .deviceOnly
            case .offline: self = .offline
            default: self = .waiting
            }
        }
    }

    var icon: String {
        switch self {
        case .local: "link"
        case .server: "cloud"
        case .waiting: "clock"
        case .offline: "wifi.slash"
        case .signedOut: "person.crop.circle"
        case .deviceOnly: "icloud.slash"
        }
    }

    func detail(config: SyncConfig, automatic: Bool) -> String {
        switch self {
        case .local:
            return "Ink and scrolling go directly from iPad to Mac at up to 120 updates per second. Shared PDFs can download from the Mac. Other devices use the server."
        case .server:
            let preview = switch (config.liveInkMs > 0, config.followMs > 0) {
            case (true, true): "Live ink and scrolling go through the server."
            case (true, false): "Live ink goes through the server. Scroll positions sync after you stop."
            case (false, true): "Scrolling goes through the server. Strokes sync after you lift the Pencil."
            case (false, false): "Live previews are off in Performance. The server syncs saved strokes and reading positions."
            }
            return automatic ? preview + " For a local link, choose Automatic on both devices, allow Local Network access and open both apps on the same network with the same account." : preview
        case .waiting: return "Waiting for a live connection. Saved edits can still sync separately."
        case .offline: return "Live updates are offline. Changes stay on this device until it reconnects."
        case .signedOut: return "Sign in to the same account on both devices to connect."
        case .deviceOnly: return "Sync is unavailable. Changes stay on this device."
        }
    }
}

struct NotebookConnectionSettings: View {
    @Bindable var connection: NotebookConnection
    let sync: SyncEngine

    #if os(iOS)
    @Environment(\.dynamicTypeSize) private var typeSize
    #endif

    var body: some View {
        let route = connection.route(sync)
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Notebook connection").fontWeight(.semibold)
                Spacer()
                Label(route.rawValue, systemImage: route.icon).foregroundStyle(.secondary)
            }
            #if os(iOS)
            Picker("Notebook connection", selection: $connection.preferLocal) {
                Text("Automatic").tag(true)
                Text("Server only").tag(false)
            }
            .labelsHidden()
            .segmentedUnlessLarge(typeSize)
            #else
            PadSegmented(selection: $connection.preferLocal, items: [
                .init(value: true, label: "Automatic", icon: nil, help: "Automatic"),
                .init(value: false, label: "Server only", icon: nil, help: "Server only")
            ]).accessibilityLabel("Notebook connection")
            #endif
            Text(route.detail(config: sync.config, automatic: connection.preferLocal))
            Text(connection.preferLocal
                 ? "Automatic uses the server when a local link is unavailable. Saved edits and chat always use the server."
                 : "Local connections are off on this device. Saved edits and chat always use the server.")
                .font(.footnote)
                #if os(iOS)
                .foregroundStyle(Color.quiet)
                #else
                .foregroundStyle(.secondary)
                #endif
        }
        .font(.callout)
        .fixedSize(horizontal: false, vertical: true)
    }
}

#if os(macOS)
struct NotebookConnectionButton: View {
    let connection: NotebookConnection
    let sync: SyncEngine
    @State private var showing = false

    var body: some View {
        button.popover(isPresented: $showing) {
            NotebookConnectionSettings(connection: connection, sync: sync)
                .padding(16)
                .frame(width: 330)
        }
    }

    private var button: some View {
        let route = connection.route(sync)
        return Button { showing.toggle() } label: {
            Label(route.rawValue, systemImage: route.icon)
                .font(.caption.weight(.semibold))
                .foregroundStyle(route == .local ? Pad.brand700 : Pad.textMuted)
                .padding(.horizontal, 10).frame(minHeight: 26)
                .background(.regularMaterial, in: Capsule())
                .overlay(Capsule().strokeBorder(.primary.opacity(0.1)))
                .fixedSize()
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Notebook connection, \(route.rawValue)")
        .help("Notebook connection and settings for live ink and scrolling")
    }
}
#endif
