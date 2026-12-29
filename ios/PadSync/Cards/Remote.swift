import SwiftUI
import UIKit

/// The cards remote's frames over the signed-in sync socket (plan 3.5, 9.4): every screen that
/// takes part listens here. Nothing is queued for later: a frame sent while the socket is down is
/// simply not sent, and the remote re-discovers when it's back.
@MainActor @Observable
final class RemoteHub {
    @ObservationIgnored weak var socket: SyncSocket?
    @ObservationIgnored private var listeners: [UUID: ([String: Any]) -> Void] = [:]
    /// The phone: a Mac or iPad answered a probe within `Remote.nearbyMs`.
    private(set) var screenNearbyAt: Date?

    func received(_ frame: [String: Any]) {
        if frame["kind"] as? String == "here" { screenNearbyAt = .now }
        for l in listeners.values { l(frame) }
    }

    @discardableResult
    func send(_ frame: [String: Any]) -> Bool {
        var f = frame
        f["t"] = "cards"
        return socket?.sendFrame(f) ?? false
    }

    func listen(_ handler: @escaping ([String: Any]) -> Void) -> UUID {
        let id = UUID()
        listeners[id] = handler
        return id
    }

    func stopListening(_ id: UUID?) { if let id { listeners[id] = nil } }

    var screenNearby: Bool { screenNearbyAt.map { Date.now.timeIntervalSince($0) * 1000 < Double(Remote.nearbyMs) } ?? false }

    /// The phone reviewing on its own asks every few seconds whether a screen shows Cards
    /// (`useScreenNearby`); asking doesn't make a screen change what it shows.
    func probe() { send(["kind": "probe"]) }
}

extension RemoteTone {
    var color: Color {
        switch self {
        case .good: Color(red: 0.086, green: 0.639, blue: 0.29)
        case .hard: Color(red: 0.851, green: 0.467, blue: 0.024)
        case .bad: Color(red: 0.863, green: 0.149, blue: 0.149)
        case .info: Color(red: 0.294, green: 0.4, blue: 0.933)
        }
    }
}

// MARK: The phone

/// The iPhone as the remote (`CardRemote`): looks for a display every second, shows the step it
/// offers (never the answer), and a swipe or tap acts on that step's token once. The screen stays
/// on while it's open; leaving, Done or going to the background lets it lock again.
struct PhoneRemoteView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    let close: () -> Void
    @State private var offer: RemoteOffer?
    @State private var found = false
    @State private var idle = false
    @State private var sent: String?
    @State private var listener: UUID?
    @State private var lastSeen = Date.distantPast
    @State private var display: (id: String, focused: Bool)?
    /// No screen answered within 3 s: say what to check (L-466).
    @State private var slow = false

    var body: some View {
        VStack(spacing: 12) {
            HStack(spacing: 8) {
                Circle().fill(found ? Color.green : Color.secondary.opacity(0.4)).frame(width: 10, height: 10)
                Text(found ? "Screen connected" : "Connecting to your Mac or iPad…").font(.headline)
                Spacer()
                Button("Done", action: close).accessibilityIdentifier("remote.done")
            }
            HStack {
                Text(offer?.title ?? (found || !slow ? "" : "Open Cards on the Mac or iPad, signed in to the same account."))
                    .font(.subheadline).foregroundStyle(Color.quiet).lineLimit(2)
                Spacer()
                if let label = offer?.labels[.undo] {
                    Button(label, systemImage: "arrow.uturn.backward") { act(.undo) }.buttonStyle(.bordered)
                }
            }
            ZStack {
                if let offer {
                    SwipeCard(left: side(offer, .left), right: side(offer, .right), tap: offer.labels[.tap] != nil ? { act(.tap) } : nil,
                              choose: { act($0 == .left ? .left : .right) }) {
                        VStack(alignment: .leading, spacing: 12) {
                            if let badge = offer.badge {
                                Text(badge.text.uppercased()).font(.caption.weight(.semibold)).foregroundStyle(.white)
                                    .padding(.horizontal, 10).padding(.vertical, 3).background(badge.tone.color, in: .capsule)
                            }
                            if let s = offer.snippet { ScrollView { RichText(markdown: s, fontSize: 19) } }
                        }
                    } footer: {
                        footer(offer)
                    }
                    .id(offer.token)
                    .accessibilityIdentifier("remote-card")
                    .accessibilityActions {
                        ForEach([RemoteAction.tap, .left, .right], id: \.self) { a in
                            if let l = offer.labels[a] { Button(offer.hints?[a].map { "\(l), \($0)" } ?? l) { act(a) } }
                        }
                    }
                } else if idle && found {
                    Text("Open Review or Approve in Cards on the Mac or iPad.").multilineTextAlignment(.center).foregroundStyle(Color.quiet)
                } else if idle {
                    VStack(spacing: 16) {
                        Text("No Mac or iPad is showing Cards right now.").foregroundStyle(Color.quiet)
                        Button("Review on this phone", action: close).brandFilled()
                    }
                } else {
                    ProgressView()
                }
            }
            .frame(maxHeight: .infinity)
        }
        .padding()
        .background(Color(uiColor: .secondarySystemBackground))
        .task { await run() }
        .task {
            try? await Task.sleep(for: .seconds(3))
            slow = true
        }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = true }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            model.remote.stopListening(listener)
        }
        .onChange(of: scenePhase) { _, phase in
            // In the background the offer is stale and the screen may lock.
            UIApplication.shared.isIdleTimerDisabled = phase == .active
            if phase != .active { offer = nil; display = nil; found = false }
        }
        .task(id: offer?.token) {
            idle = false
            guard offer == nil else { return }
            try? await Task.sleep(for: .milliseconds(900))
            if offer == nil { idle = true }
        }
    }

    private func side(_ o: RemoteOffer, _ a: RemoteAction) -> SwipeSide? {
        o.labels[a].map { .init(label: $0, tone: Remote.tone(o, a).color) }
    }

    @ViewBuilder private func footer(_ o: RemoteOffer) -> some View {
        let h = o.hints ?? [:]
        if o.labels[.left] != nil || o.labels[.right] != nil {
            HStack {
                if let l = o.labels[.left] { Text("← \(l)\(h[.left].map { " \($0)" } ?? "")").foregroundStyle(Remote.tone(o, .left).color) }
                Spacer()
                if let r = o.labels[.right] { Text("\(r)\(h[.right].map { " \($0)" } ?? "") →").foregroundStyle(Remote.tone(o, .right).color) }
            }
            .font(.subheadline.weight(.semibold))
        } else if let t = o.labels[.tap] {
            Text("Tap: \(t)").font(.subheadline).foregroundStyle(Color.quiet).frame(maxWidth: .infinity)
        }
    }

    private func run() async {
        listener = model.remote.listen { f in
            let kind = f["kind"] as? String
            if kind == "end", let token = f["token"] as? String, offer?.token == token { offer = nil }
            guard kind == "offer", let id = f["displayId"] as? String else { return }
            let focused = f["focused"] as? Bool == true
            // Stay with one display; move only to one that has the focus when this one hasn't.
            if let d = display, d.id != id, !focused || d.focused { return }
            guard let next = Remote.readOffer(f), next.token != sent else { return }
            display = (id, focused)
            lastSeen = .now
            found = true
            if offer != next { offer = next }
        }
        while !Task.isCancelled {
            if Date.now.timeIntervalSince(lastSeen) * 1000 > Double(Remote.presentMs) {
                display = nil
                found = false
                offer = nil
            }
            model.remote.send(["kind": "find"])
            try? await Task.sleep(for: .seconds(Remote.findEvery))
        }
    }

    /// Acts once on the step shown: the token is spent before anything else happens, and the next
    /// step comes as a fresh offer after the display has saved (or failed to).
    private func act(_ action: RemoteAction) {
        guard let o = offer, o.labels[action] != nil else { return }
        sent = o.token
        model.remote.send(["kind": "act", "token": o.token, "action": action.rawValue])
        let dir = Remote.direction(action)
        if dir != 0 { UINotificationFeedbackGenerator().notificationOccurred(dir > 0 ? .success : .warning) }
        else { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
        offer = nil
    }
}

// MARK: The iPad display

/// The display side's steps (plan 9.4), apart from the screen so it can be tested: answers
/// `probe` with `here` and `find` with the current step's offer; an `act` on that step's token is
/// applied once; a step that didn't move on (a failed save) is offered again under a new token.
@MainActor @Observable
final class RemoteDisplayModel {
    static let displayId = UUID().uuidString
    let cards: CardsModel
    let send: ([String: Any]) -> Void
    private(set) var revealed = false
    private(set) var token = UUID().uuidString
    private(set) var used = false
    private(set) var phoneSeen = Date.distantPast
    private(set) var last: CardsModel.Answered?
    private(set) var flash: (label: String, tone: RemoteTone)?
    private(set) var error: String?
    @ObservationIgnored private var shownAt = CardsModel.clock()
    @ObservationIgnored private var step = ""
    /// The prompt on this screen (its `stateId`).
    @ObservationIgnored private var asked: String?
    var active = true
    /// How long a spent token waits for its step to move on before the step is offered again.
    @ObservationIgnored var rearmAfter: Duration = .seconds(2)

    init(cards: CardsModel, send: @escaping ([String: Any]) -> Void) {
        self.cards = cards
        self.send = send
        asked = cards.queue.queue.first?.stateId
        cards.hold(asked)
        step = currentStep()
    }

    /// How an empty deck gets its first cards, in the iPhone's words.
    static let makeCards = "Ask the chat on your Mac to make cards from a notebook."

    var phoneHere: Bool { Date.now.timeIntervalSince(phoneSeen) * 1000 < Double(Remote.presentMs) }

    private func currentStep() -> String { cards.queue.queue.first.map { "\($0.stateId):\(revealed)" } ?? "done" }

    func offer() -> RemoteOffer {
        let counts = cards.queue.counts
        let title = "\(counts.due) due · \(counts.fresh) new"
        let undo: [RemoteAction: String] = last != nil ? [.undo: "Undo"] : [:]
        guard let item = cards.queue.queue.first else {
            let none = cards.snapshot.loaded && cards.deckCards.isEmpty
            return RemoteOffer(token: token, stage: "done", title: none ? "No cards yet" : "All caught up", snippet: none ? Self.makeCards : "Nothing to review right now.", labels: undo)
        }
        let snippet = Remote.promptSnippet(type: item.card.type, front: item.card.front, n: item.card.type == "cloze" ? item.n : nil)
        if !revealed {
            return RemoteOffer(token: token, stage: "question", title: title, snippet: snippet, labels: [.tap: "Show answer"].merging(undo) { a, _ in a })
        }
        let preview = cards.preview(item)
        return RemoteOffer(token: token, stage: "answer", title: title, snippet: snippet, labels: [.left: "Again", .right: "Good"].merging(undo) { a, _ in a },
                           hints: [.left: preview[.again].map(Cards.formatInterval) ?? "", .right: preview[.good].map(Cards.formatInterval) ?? ""])
    }

    private func sendOffer() {
        guard active, !used else { return }
        send(offer().frame(displayId: Self.displayId, focused: true))
    }

    /// The step on screen changed (an answer, a reveal, sync): the old token ends, a new one is offered.
    func refresh() {
        let item = cards.queue.queue.first?.stateId
        if item != asked {
            // Another card, whatever moved it on: its answer waits for a tap.
            asked = item
            revealed = false
            cards.hold(item)
        }
        let now = currentStep()
        guard now != step else { return }
        step = now
        send(["kind": "end", "token": token])
        token = UUID().uuidString
        used = false
        shownAt = CardsModel.clock()
        if phoneHere { sendOffer() }
    }

    func close() {
        active = false
        send(["kind": "end", "token": token])
    }

    func received(_ f: [String: Any]) {
        guard active else { return }
        switch f["kind"] as? String {
        case "probe":
            send(["kind": "here", "displayId": Self.displayId])
        case "find":
            phoneSeen = .now
            refresh()
            sendOffer()
        case "act":
            guard let t = f["token"] as? String, t == token, !used, let raw = f["action"] as? String, let action = RemoteAction(rawValue: raw) else { return }
            let o = offer()
            guard let label = o.labels[action] else { return }
            used = true
            apply(action, label: label, tone: Remote.tone(o, action))
            refresh()
            let spent = token
            if used {
                // Normally the step moved on; if not, offer it again under a new token.
                Task { [weak self] in
                    try? await Task.sleep(for: self?.rearmAfter ?? .seconds(2))
                    guard let self, self.token == spent, self.used else { return }
                    self.token = UUID().uuidString
                    self.used = false
                    self.sendOffer()
                }
            }
        default: break
        }
    }

    private func apply(_ action: RemoteAction, label: String, tone: RemoteTone) {
        if action != .tap {
            flash = (label, tone)
            Task { [weak self] in try? await Task.sleep(for: .milliseconds(800)); self?.flash = nil }
        }
        switch action {
        case .tap:
            revealed = true
        case .undo:
            guard let a = last else { return }
            do { try cards.undo(a); last = nil; revealed = false; cards.tick() } catch { self.error = error.localizedDescription }
        case .left, .right, .again, .easy:
            guard let item = cards.queue.queue.first else { return }
            let grade: Grade = action == .left || action == .again ? .again : action == .easy ? .easy : .good
            do {
                last = try cards.answer(item, grade, tookMs: CardsModel.clock() - shownAt)
                revealed = false
                cards.tick()
                error = nil
            } catch { self.error = "Couldn't save that answer: \(error.localizedDescription)" }
        }
    }
}

/// The iPad as a display for the iPhone remote (plan 9.4, §11 decision 5): the deck's card large;
/// only the phone grades. Answers are written here (CardsModel).
struct RemoteDisplayView: View {
    /// Shown in the Cards screen itself rather than over it, so there is nothing to dismiss.
    var inline = false
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @State private var display: RemoteDisplayModel?
    @State private var listener: UUID?

    var body: some View {
        let cards = model.cards
        let item = cards.queue.queue.first
        let phoneHere = display?.phoneHere ?? false
        VStack(spacing: 20) {
            HStack {
                Label(phoneHere ? "iPhone remote connected" : "Open Cards → Use as remote on your iPhone", systemImage: phoneHere ? "iphone.radiowaves.left.and.right" : "iphone")
                    .font(.headline).foregroundStyle(phoneHere ? .green : Color.quiet)
                Spacer()
                Text("\(cards.queue.counts.due) due · \(cards.queue.counts.fresh) new").monospacedDigit().foregroundStyle(Color.quiet)
                if !inline { Button("Done") { dismiss() }.buttonStyle(.bordered) }
            }
            if let item {
                let revealed = display?.revealed ?? false
                ScrollView {
                    CardFaceView(data: item.card.data, n: item.n, revealed: revealed, fontSize: 30).padding(40)
                }
                .background(Color(uiColor: .systemBackground), in: .rect(cornerRadius: 28))
                .overlay {
                    if let flash = display?.flash {
                        Text(flash.label).font(.system(size: 64, weight: .heavy)).foregroundStyle(.white)
                            .padding(.horizontal, 36).padding(.vertical, 14).background(flash.tone.color, in: .capsule)
                            .transition(.scale.combined(with: .opacity))
                    }
                }
                .animation(.spring, value: display?.flash?.label)
                Text(revealed ? "Swipe on your iPhone: left Again, right Good" : "Tap the card on your iPhone to show the answer").foregroundStyle(Color.quiet)
            } else if !cards.snapshot.loaded {
                Spacer()
            } else if cards.deckCards.isEmpty {
                ContentUnavailableView("No cards yet", systemImage: "rectangle.on.rectangle.angled", description: Text(RemoteDisplayModel.makeCards).foregroundStyle(Color.quiet))
            } else {
                ContentUnavailableView("All caught up", systemImage: "checkmark.circle", description: Text("Nothing to review right now.").foregroundStyle(Color.quiet))
            }
            if let error = display?.error { Text(error).foregroundStyle(.red) }
        }
        .padding(32)
        .background(Color.canvas)
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = true
            let d = RemoteDisplayModel(cards: model.cards) { [remote = model.remote] in remote.send($0) }
            display = d
            listener = model.remote.listen { [weak d] in d?.received($0) }
        }
        .onDisappear {
            UIApplication.shared.isIdleTimerDisabled = false
            display?.close()
            model.remote.stopListening(listener)
        }
        .onChange(of: cards.queue.queue.first?.stateId) { _, _ in display?.refresh() }
        .onChange(of: scenePhase) { _, p in
            display?.active = p == .active
            if p != .active { model.remote.send(["kind": "end", "token": display?.token ?? ""]) }
        }
    }
}
