import SwiftUI

// Cards on the iPhone (plan Phase 9, device roles: the phone reviews and approves). One card at a
// time, all by gesture: tap for the answer, swipe left for Again or right for Good; in Approve,
// swipe right to approve, left to exclude, hold to ask for a change. Every answer is saved on the
// phone at once (offline too) and synced; Undo takes the last one back.

/// What this sitting has done; kept so coming back within half an hour carries on the same session.
struct ReviewSession: Codable, Equatable {
    /// The last answer.
    var last: Int64
    /// Time with the answered cards on screen. A call, another app or a locked phone isn't part of it.
    var spent: Int64 = 0
    var ratings: [Int] = []
    var summary = false
    var extended = false

    static let key = "padsync.cards.session"
    static let resumeMs: Int64 = 30 * 60_000

    static func fresh() -> ReviewSession { ReviewSession(last: CardsModel.clock()) }

    static func load() -> ReviewSession {
        if let data = UserDefaults.standard.data(forKey: key), let s = try? JSONDecoder().decode(ReviewSession.self, from: data) { return s.current() }
        return fresh()
    }

    /// This session, or a new one if it was left too long ago. iOS can keep the app in memory for days,
    /// so it's asked on every return, not only at launch.
    func current(at now: Int64 = CardsModel.clock()) -> ReviewSession { now - last < Self.resumeMs ? self : ReviewSession(last: now) }

    mutating func add(_ grade: Grade, took: Int64, goal: SessionGoal, at now: Int64 = CardsModel.clock()) {
        last = now
        spent += took
        ratings.append(grade.rawValue)
        summary = reached(goal)
    }

    func save() { if let data = try? JSONEncoder().encode(self) { UserDefaults.standard.set(data, forKey: Self.key) } }

    func reached(_ goal: SessionGoal) -> Bool {
        guard !extended else { return false }
        switch goal {
        case .open: return false
        case .ten: return ratings.count >= 10
        case .twenty: return ratings.count >= 20
        case .fiveMinutes: return spent >= 5 * 60_000
        }
    }
}

/// How long something has been looked at: it stops while it's off screen or the app is away.
struct LookClock: Equatable {
    private var before: Int64 = 0
    private var since: Int64?

    mutating func run(_ on: Bool, at now: Int64 = CardsModel.clock()) {
        if on { since = since ?? now } else if let from = since { before += now - from; since = nil }
    }

    func elapsed(at now: Int64 = CardsModel.clock()) -> Int64 { before + (since.map { now - $0 } ?? 0) }
}

enum SessionGoal: String, CaseIterable, Identifiable {
    case open = "none", ten = "10", twenty = "20", fiveMinutes = "5m"
    var id: String { rawValue }
    var label: String {
        switch self {
        case .open: "Open"
        case .ten: "10 cards"
        case .twenty: "20 cards"
        case .fiveMinutes: "5 min"
        }
    }
}

enum PhoneCardsTab: String { case review, approve }

struct PhoneCardsScreen: View {
    @Environment(AppModel.self) private var model
    /// Pushes the library or Settings (PhoneShell).
    var open: (PhonePlace) -> Void = { _ in }
    @State private var tab = PhoneCardsTab.review
    @AppStorage("padsync.cards.sessionGoal") private var goal = SessionGoal.open
    @State private var menu = false
    @State private var undo: UndoToast?
    @State private var remote = false
    /// Bumped when the remote icon appears, so it pulses once and then stays still (§2, H-091).
    @State private var remotePulse = 0

    var body: some View {
        let cards = model.cards
        Group {
            switch tab {
            case .review: PhoneReview(cards: cards, goal: goal, undo: $undo) { tab = .approve }
            case .approve: PhoneApprove(cards: cards, undo: $undo) { tab = .review }
            }
        }
        .navigationTitle(tab == .review ? "Review" : "Approve")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Button { menu = true } label: {
                    VStack(spacing: 0) {
                        Text(tab == .review ? "Review" : "Approve").font(.headline)
                        Text(deckTitle).font(.caption).foregroundStyle(Color.quiet).lineLimit(1)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("cards.menu")
            }
            // A Mac or iPad shows Cards: drive it from here (H-091).
            if model.remote.screenNearby {
                ToolbarItem(placement: .topBarLeading) {
                    Button { remote = true } label: {
                        Image(systemName: "iphone.radiowaves.left.and.right")
                            .symbolEffect(.pulse, options: .nonRepeating, value: remotePulse)
                    }
                    .accessibilityLabel("Use this phone as the remote")
                    .accessibilityIdentifier("cards.remoteOffer")
                    .onAppear { remotePulse += 1 }
                }
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button("Cards menu", systemImage: "ellipsis.circle") { menu = true }
                Menu {
                    Button("Library", systemImage: "books.vertical") { open(.library) }
                    Button("Settings", systemImage: "gearshape") { open(.settings) }
                } label: { Label("Account", systemImage: "person.crop.circle") }
            }
        }
        .safeAreaInset(edge: .top) {
            if model.sync.status == .offline {
                Text("Offline. Answers are saved on this phone and sync when you’re back online.")
                    .font(.footnote).foregroundStyle(Color.quiet).padding(.horizontal, 12).padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: 10)).padding(.horizontal)
            }
        }
        // Undo within thumb reach, saying what it takes back (M-180).
        .overlay(alignment: .bottom) { UndoToastView(toast: $undo) }
        .sheet(isPresented: $menu) {
            CardsMenu(cards: cards, tab: $tab, goal: $goal, library: model.library, remote: { menu = false; remote = true }).presentationDetents([.medium, .large])
        }
        .fullScreenCover(isPresented: $remote) { PhoneRemoteView { remote = false } }
        .task {
            // useScreenNearby: ask every few seconds whether a screen shows Cards.
            while !Task.isCancelled {
                model.remote.probe()
                try? await Task.sleep(for: .seconds(Remote.probeEvery))
            }
        }
        .onAppear { cards.tick() }
    }

    private var deckTitle: String {
        model.cards.deck.isEmpty ? "All notebooks" : model.library.notebook(model.cards.deck)?.title ?? "Notebook"
    }
}

/// The deck, the view, the session length and the review settings.
struct CardsMenu: View {
    @Bindable var cards: CardsModel
    @Binding var tab: PhoneCardsTab
    @Binding var goal: SessionGoal
    let library: LibraryModel
    var remote: () -> Void = {}
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Picker("Deck", selection: $cards.deck) {
                    Text("All notebooks").tag("")
                    ForEach(cards.deckIds, id: \.self) { id in
                        Text(library.notebook(id)?.title ?? "Notebook").tag(id)
                    }
                }
                Picker("View", selection: $tab) {
                    Text("Review").tag(PhoneCardsTab.review)
                    let n = cards.waiting.count
                    Text(n > 0 ? "Approve \(n)" : "Approve").tag(PhoneCardsTab.approve)
                }
                .pickerStyle(.segmented)
                Section {
                    Button("Use as remote for the Mac or iPad", systemImage: "iphone.radiowaves.left.and.right", action: remote)
                        .accessibilityIdentifier("cards.remote")
                }
                Section {
                    Picker("Session", selection: $goal) {
                        ForEach(SessionGoal.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.segmented)
                } header: { Text("Session") } footer: {
                    Text("Stop with a summary after this many. You can always stop sooner: the next card waits.")
                }
                Section("Scheduling") {
                    Stepper("New cards a day: \(cards.newPerDay)", value: $cards.newPerDay, in: 0...500, step: 5)
                    VStack(alignment: .leading) {
                        Text("Target recall: \(Int((cards.retention * 100).rounded()))%")
                        Slider(value: $cards.retention, in: 0.7...0.99, step: 0.01)
                    }
                }
            }
            .navigationTitle("Cards")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
    }
}

// MARK: Review

struct PhoneReview: View {
    let cards: CardsModel
    let goal: SessionGoal
    @Binding var undo: UndoToast?
    var onApprove: () -> Void
    @State private var session = ReviewSession.load()
    @State private var last: CardsModel.Answered?
    @State private var error = ""
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let (queue, counts) = cards.queue
        let item = queue.first
        let done = session.ratings.count
        VStack(spacing: 0) {
            // Nothing to count without cards (P-04).
            if !cards.deckCards.isEmpty { ProgressRow(done: done, left: queue.count).accessibilityHidden(true) }
            if !cards.snapshot.loaded {
                Spacer()
            } else if cards.deckCards.isEmpty {
                EmptyMessage(title: "No cards yet", text: "Ask the chat on your Mac to make cards from a notebook.")
            } else if session.summary || item == nil {
                let note: String = if item != nil { "\(queue.count) still due." } else {
                    (cards.nextDue.map { "The next card is due in \(Cards.formatInterval($0 - cards.now))." } ?? "Nothing is scheduled.")
                        + (counts.unseen > counts.fresh ? " \(counts.unseen - counts.fresh) new waiting for tomorrow’s allowance." : "")
                }
                SessionSummary(title: item != nil ? "Session done" : "All caught up", session: session, note: note) {
                    if item != nil {
                        Button("Keep going") { session.summary = false; session.extended = true }.brandFilled()
                    } else if !cards.waiting.isEmpty {
                        Button("Approve \(cards.waiting.count) waiting", action: onApprove).brandFilled()
                    }
                    if done > 0 {
                        Button("Done") { session = .fresh() }.buttonStyle(.bordered)
                    }
                }
            } else if let item {
                AskingCard(item: item, cards: cards) { grade, took in grade_(item, grade, took) }
                    .id(item.stateId)
                    .transition(.asymmetric(insertion: .scale(scale: 0.96).combined(with: .opacity), removal: .identity))
            }
            if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red).padding(.horizontal) }
        }
        // The progress bar, read once when VoiceOver enters the review (it's too thin to find).
        .accessibilityElement(children: .contain)
        .accessibilityLabel(cards.deckCards.isEmpty ? "Review" : "Review: \(done) done, \(queue.count) left")
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .animation(.snappy(duration: 0.25), value: item?.stateId)
        .onChange(of: item?.stateId, initial: true) { _, id in cards.hold(id) }
        .onChange(of: scenePhase) { _, phase in if phase == .active { cards.tick(); session = session.current() } }
        .onChange(of: session) { _, s in s.save() }
        .onChange(of: last) { _, a in undo = a.map { a in UndoToast(message: "Marked \(a.grade.label)") { takeBack(a) } } }
        .onDisappear { undo = nil }
    }

    private func grade_(_ item: QueueItem, _ grade: Grade, _ took: Int64) {
        do {
            last = try cards.answer(item, grade, tookMs: took)
            error = ""
            session.add(grade, took: took, goal: goal)
        } catch {
            self.error = "Couldn’t save the answer: \(error.localizedDescription)"
        }
    }

    private func takeBack(_ a: CardsModel.Answered) {
        do {
            try cards.undo(a)
            if !session.ratings.isEmpty { session.ratings.removeLast() }
            session.summary = false
            last = nil
        } catch {
            self.error = "Couldn’t undo: \(error.localizedDescription)"
        }
    }
}

/// One card, all by gesture: tap for the answer, then swipe left for Again or right for Good.
struct AskingCard: View {
    let item: QueueItem
    let cards: CardsModel
    var grade: (Grade, Int64) -> Void
    @State private var revealed = false
    @State private var looked = LookClock()
    @State private var onScreen = false
    @State private var preview: [Grade: Int64] = [:]
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let hint = { (g: Grade) in preview[g].map(Cards.formatInterval) ?? "" }
        SwipeCard(
            left: revealed ? .init(label: "\(Grade.again.label) \(hint(.again))", tone: Grade.again.tone) : nil,
            right: revealed ? .init(label: "\(Grade.good.label) \(hint(.good))", tone: Grade.good.tone) : nil,
            tap: revealed ? nil : { withAnimation(.snappy(duration: 0.2)) { revealed = true } },
            choose: { side in grade(side == .left ? .again : .good, looked.elapsed()) }
        ) {
            ScrollView {
                CardFaceView(data: item.card.data, n: item.n, revealed: revealed).padding(.vertical, 4)
            }
            .scrollBounceBehavior(.basedOnSize)
        } footer: {
            if revealed {
                HStack {
                    Text("← Again \(hint(.again))").foregroundStyle(Grade.again.tone)
                    Spacer()
                    Text("Good \(hint(.good)) →").foregroundStyle(Grade.good.tone)
                }
                .font(.subheadline.weight(.semibold))
            } else {
                Text("Tap the card to show the answer").font(.subheadline).foregroundStyle(Color.quiet).frame(maxWidth: .infinity)
            }
        }
        .accessibilityIdentifier("phone-card")
        .accessibilityValue(revealed ? "Answer shown" : "Question")
        .accessibilityHint(revealed ? "Swipe left for Again, right for Good. Actions has every grade." : "Tap to show the answer.")
        .accessibilityActions {
            if revealed {
                Button("Again, \(hint(.again))") { grade(.again, looked.elapsed()) }
                Button("Hard, \(hint(.hard))") { grade(.hard, looked.elapsed()) }
                Button("Good, \(hint(.good))") { grade(.good, looked.elapsed()) }
                Button("Easy, \(hint(.easy))") { grade(.easy, looked.elapsed()) }
            } else {
                Button("Show answer") { revealed = true }
            }
        }
        .task(id: item.state) { preview = cards.preview(item) }
        .onAppear { onScreen = true }
        .onDisappear { onScreen = false }
        .onChange(of: onScreen && scenePhase == .active, initial: true) { _, on in looked.run(on) }
    }
}

struct ProgressRow: View {
    let done: Int
    let left: Int
    var body: some View {
        HStack(spacing: 8) {
            ProgressView(value: done + left == 0 ? 0 : Double(done) / Double(done + left)).tint(Color.brand)
            Text("\(left) left").font(.caption.monospacedDigit()).foregroundStyle(Color.quiet)
        }
        // Room enough to find with a finger under VoiceOver (plan 13.1).
        .frame(minHeight: 44)
        // Read as one line of text, not a control to adjust.
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Progress: \(done) done, \(left) left")
    }
}

struct SessionSummary<Actions: View>: View {
    let title: String
    let session: ReviewSession
    let note: String
    @ViewBuilder var actions: Actions

    var body: some View {
        let n = session.ratings.count
        let mins = max(1, Int((Double(session.spent) / 60_000).rounded()))
        VStack(spacing: 16) {
            Image(systemName: "rectangle.on.rectangle.angled").font(.largeTitle).foregroundStyle(.tertiary)
            Text(title).font(.title2.weight(.semibold))
            if n > 0 {
                Text("\(n) card\(n == 1 ? "" : "s") in \(mins) min").foregroundStyle(Color.quiet)
                HStack(spacing: 8) {
                    ForEach(Grade.allCases, id: \.self) { g in
                        let k = session.ratings.filter { $0 == g.rawValue }.count
                        if k > 0 {
                            Text("\(g.label) \(k)").font(.subheadline.weight(.medium).monospacedDigit()).foregroundStyle(.white)
                                .padding(.horizontal, 10).padding(.vertical, 3).background(g.tone, in: .capsule)
                        }
                    }
                }
            }
            Text(note).font(.subheadline).foregroundStyle(Color.quiet).multilineTextAlignment(.center)
            HStack { actions }.controlSize(.large)
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(uiColor: .systemBackground), in: .rect(cornerRadius: 24))
        .shadow(color: .black.opacity(0.06), radius: 12, y: 4)
        .padding(.vertical, 12)
        .accessibilityElement(children: .contain)
    }
}

struct EmptyMessage: View {
    let title: String
    let text: String
    var body: some View {
        ContentUnavailableView(title, systemImage: "rectangle.on.rectangle.angled", description: Text(text).foregroundStyle(Color.quiet))
    }
}

// MARK: Approve

struct PhoneApprove: View {
    let cards: CardsModel
    @Binding var undo: UndoToast?
    var onReview: () -> Void
    @State private var asking: Entity?
    /// The card on screen. Cards the Mac finishes meanwhile sort by concept, some of them ahead of it.
    @State private var shown: String?
    /// The card Undo took back: it goes first once it's waiting again.
    @State private var returning: String?
    @State private var error = ""

    private static let quick = (f: "I don't understand this card: explain it better or split it.",
                                s: "Something is broken in this card (formatting, maths or the source).")

    var body: some View {
        let list = cards.waiting
        let card = list.first { $0.id == returning } ?? list.first { $0.id == shown } ?? list.first
        let requests = cards.requests.count
        VStack(spacing: 0) {
            HStack {
                Text("\(list.count) waiting" + (requests > 0 ? " · \(requests) change request\(requests == 1 ? "" : "s")" : ""))
                    .font(.caption.monospacedDigit()).foregroundStyle(Color.quiet)
                Spacer()
            }
            .padding(.vertical, 8)
            if requests > 0 {
                Text("Your Mac sends change requests to the AI; the revised cards come back here to re-check.")
                    .font(.caption).foregroundStyle(Color.quiet).frame(maxWidth: .infinity, alignment: .leading).padding(.bottom, 6)
            }
            if let card {
                SwipeCard(
                    left: .init(label: "Exclude", tone: Grade.again.tone),
                    right: .init(label: "Approve", tone: Grade.good.tone),
                    hold: { asking = card },
                    choose: { side in
                        decide(card, side == .left ? ["status": .string("excluded"), "feedback": nil]
                                                   : ["status": .string("approved"), "feedback": nil, "revisionOf": nil], label: side == .left ? "exclude" : "approve")
                    }
                ) {
                    ScrollView { CandidateBody(data: card.data).padding(.vertical, 4) }.scrollBounceBehavior(.basedOnSize)
                } footer: {
                    HStack {
                        Text("← Exclude").foregroundStyle(Grade.again.tone)
                        Spacer()
                        Text("Hold to change").font(.subheadline).foregroundStyle(Color.quiet)
                        Spacer()
                        Text("Approve →").foregroundStyle(Grade.good.tone)
                    }
                    .font(.subheadline.weight(.semibold))
                }
                .id(card.id + card.hlc)
                .accessibilityIdentifier("phone-card")
                .accessibilityHint("Swipe right to approve, left to exclude, or hold to ask for a change.")
                .accessibilityActions {
                    Button("Exclude") { decide(card, ["status": .string("excluded"), "feedback": nil], label: "exclude") }
                    Button("Change…") { asking = card }
                    Button("Approve") { decide(card, ["status": .string("approved"), "feedback": nil, "revisionOf": nil], label: "approve") }
                }
                .transition(.asymmetric(insertion: .scale(scale: 0.96).combined(with: .opacity), removal: .identity))
            } else {
                ContentUnavailableView {
                    Label("Nothing waiting", systemImage: "checkmark.circle")
                } description: {
                    Text("New cards from your notebooks wait here for a first look before they’re scheduled.").foregroundStyle(Color.quiet)
                } actions: {
                    Button("Review due cards", action: onReview)
                }
            }
            if !error.isEmpty { Text(error).font(.footnote).foregroundStyle(.red) }
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .animation(.snappy(duration: 0.25), value: card?.id)
        .onChange(of: card?.id, initial: true) { _, id in
            shown = id
            if id == returning { returning = nil }
        }
        .sheet(item: $asking) { card in
            ChangeRequestSheet(quick: [Self.quick.f, Self.quick.s]) { text in
                asking = nil
                decide(card, ["status": .string("pending"), "feedback": .string(text)], label: "request")
            }
            .presentationDetents([.medium])
        }
        .onDisappear { undo = nil }
    }

    private func decide(_ card: Entity, _ changes: [String: JSONValue?], label: String) {
        do {
            let before = try cards.decide(card, changes)
            error = ""
            returning = nil
            let message = switch label { case "approve": "Approved"; case "exclude": "Excluded"; default: "Change requested" }
            undo = UndoToast(message: message) {
                try? cards.restore(before)
                returning = before.id
            }
        } catch {
            self.error = error.localizedDescription
        }
    }
}

struct ChangeRequestSheet: View {
    let quick: [String]
    var send: (String) -> Void
    @State private var text = ""
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Button("I don’t understand this card") { send(quick[0]) }
                    Button("Something is broken") { send(quick[1]) }
                }
                Section {
                    TextField("Or say what to change", text: $text, axis: .vertical).lineLimit(3...8)
                    Button("Request change") { send(text.trimmingCharacters(in: .whitespacesAndNewlines)) }
                        .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                } footer: {
                    Text("The AI revises it when the requests are sent; it comes back here to re-check.")
                }
            }
            .navigationTitle("What should change?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }
}

// MARK: The swipe card

/// A card you throw: drag it past the threshold (or flick it) left or right to choose that side;
/// the side's label and colour grow under it as you drag. Haptics mark the threshold and the choice.
/// One side of a swipe: its label and colour.
struct SwipeSide { var label: String; var tone: Color }

struct SwipeCard<Content: View, Footer: View>: View {
    typealias Side = SwipeSide
    enum Direction { case left, right }

    var left: Side?
    var right: Side?
    var tap: (() -> Void)?
    var hold: (() -> Void)?
    var choose: (Direction) -> Void
    @ViewBuilder var content: Content
    @ViewBuilder var footer: Footer

    @State private var offset: CGSize = .zero
    @State private var gone = false
    @State private var armed = false

    private let threshold: CGFloat = 110

    var body: some View {
        GeometryReader { geo in
            let side = offset.width < 0 ? left : right
            let progress = min(1, abs(offset.width) / threshold)
            VStack(spacing: 12) {
                content.frame(maxHeight: .infinity, alignment: .top)
                Divider()
                // What the swipes do, for the eye; VoiceOver has the card's hint and actions instead.
                footer.accessibilityHidden(true)
            }
            .padding(20)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(uiColor: .systemBackground), in: .rect(cornerRadius: 24))
            .overlay {
                if let side, offset.width != 0 {
                    RoundedRectangle(cornerRadius: 24).stroke(side.tone.opacity(progress), lineWidth: 3)
                }
            }
            // The stamp in the top corner the card swings away from, clear of the text (L-464).
            .overlay(alignment: offset.width < 0 ? .topTrailing : .topLeading) {
                if let side, offset.width != 0 {
                    Text(side.label).font(.headline.weight(.bold)).foregroundStyle(.white)
                        .padding(.horizontal, 12).padding(.vertical, 5).background(side.tone, in: .capsule)
                        .opacity(progress).scaleEffect(0.8 + 0.2 * progress)
                        .padding(14)
                }
            }
            .shadow(color: .black.opacity(0.08), radius: 14, y: 4)
            .offset(x: offset.width, y: offset.height * 0.25)
            .rotationEffect(.degrees(Double(offset.width / 22)), anchor: .bottom)
            .contentShape(.rect(cornerRadius: 24))
            // One element for VoiceOver and Switch Control: the whole card, with the caller's
            // identifier and actions; its texts are read inside it (plan 13.1).
            .accessibilityElement(children: .contain)
            .onTapGesture { tap?() }
            .onLongPressGesture(minimumDuration: 0.5) { if let hold { UIImpactFeedbackGenerator(style: .medium).impactOccurred(); hold() } }
            .simultaneousGesture(drag(width: geo.size.width))
            .sensoryFeedback(.selection, trigger: armed) { _, now in now }
        }
        .padding(.vertical, 8)
    }

    private func drag(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 12)
            .onChanged { v in
                guard !gone, abs(v.translation.width) > abs(v.translation.height) * 0.8 || offset != .zero else { return }
                let allowed = v.translation.width < 0 ? left != nil : right != nil
                offset = allowed ? v.translation : CGSize(width: v.translation.width * 0.15, height: 0)
                armed = allowed && abs(v.translation.width) > threshold
            }
            .onEnded { v in
                guard !gone else { return }
                let projected = v.predictedEndTranslation.width
                let dir: Direction? = (offset.width > threshold || projected > threshold * 2.4) && right != nil ? .right
                    : (offset.width < -threshold || projected < -threshold * 2.4) && left != nil ? .left : nil
                armed = false
                guard let dir else {
                    withAnimation(.spring(response: 0.3, dampingFraction: 0.75)) { offset = .zero }
                    return
                }
                gone = true
                UINotificationFeedbackGenerator().notificationOccurred(dir == .right ? .success : .warning)
                withAnimation(.easeIn(duration: 0.2)) {
                    offset = CGSize(width: (dir == .right ? 1 : -1) * (width + 200), height: offset.height + v.velocity.height * 0.05)
                } completion: {
                    choose(dir)
                }
            }
    }
}

