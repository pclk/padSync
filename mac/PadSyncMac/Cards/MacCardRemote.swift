import AppKit
import PadData
import PadModel
import Observation

/// The visible Cards step owns a single-use token. Never queue an offline gesture.
@MainActor @Observable final class MacCardRemote {
    @ObservationIgnored weak var socket: SyncSocket?
    private let displayID = UUID().uuidString
    private(set) var connected = false
    private(set) var offer: RemoteOffer?
    @ObservationIgnored private var handler: ((RemoteAction) -> Void)?
    @ObservationIgnored private var expiry: Task<Void, Never>?

    func close() {
        if let offer { _ = socket?.sendFrame(["t": "cards", "kind": "end", "token": offer.token]) }
        offer = nil
        handler = nil
    }

    func show(_ step: RemoteOffer?, handle: @escaping (RemoteAction) -> Void) {
        close()
        guard var step else { return }
        step.token = UUID().uuidString
        offer = step
        handler = handle
        if connected { announce() }
    }

    private func announce() {
        if let offer { _ = socket?.sendFrame(offer.frame(displayId: displayID, focused: NSApp.isActive)) }
    }

    func receive(_ frame: [String: Any]) {
        guard let offer else { return }
        switch frame["kind"] as? String {
        case "probe":
            _ = socket?.sendFrame(["t": "cards", "kind": "here", "displayId": displayID])
        case "find":
            connected = true
            expiry?.cancel()
            expiry = Task { [weak self] in
                do { try await Task.sleep(for: .milliseconds(Remote.presentMs)) } catch { return }
                self?.connected = false
            }
            announce()
        case "act":
            guard let raw = frame["action"] as? String, let action = RemoteAction(rawValue: raw),
                  frame["token"] as? String == offer.token, offer.labels[action] != nil else { return }
            let apply = handler
            close()
            apply?(action)
        default: break
        }
    }
}
