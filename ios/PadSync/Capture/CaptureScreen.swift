import AVFoundation
import GRDB
import PhotosUI
import SwiftUI
import VisionKit

/// The iPhone's Capture tab (plan 10.2): the camera is live as soon as the tab shows, the page it
/// goes to is suggested from where the iPad or Mac is, and a photo or a voice note is saved on the
/// phone at once, bound to the page chosen when the shutter is pressed or recording starts.
struct CaptureScreen: View {
    /// The Capture tab is the one showing. The tab view builds every tab at launch, so the camera
    /// (and its permission prompt) waits for this rather than for the view to appear.
    var active = true
    @Environment(AppModel.self) private var model
    @State private var target: CaptureTarget?
    @State private var resolved = false
    @State private var picking = false
    @State private var status = ""
    @State private var pending = 0
    @State private var camera = CameraController()
    @State private var recorder = VoiceRecorder()
    @State private var recording: (target: CaptureTarget, started: Date)?
    @State private var photoItem: PhotosPickerItem?
    @State private var flash = false
    /// The last capture saved, so it can be moved to another page (H-093).
    @State private var last: (id: String, target: CaptureTarget)?
    @State private var moving = false
    @State private var inboxId: String?
    /// The flash for the next photo, and whether the shutter scans a document instead (M-183).
    @AppStorage("padsync.capture.flash") private var flashOn = false
    @AppStorage("padsync.capture.scan") private var scanOn = false
    @State private var scanning: CaptureTarget?

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if camera.available {
                CameraPreview(session: camera.session).ignoresSafeArea()
            } else {
                VStack(spacing: 12) {
                    Image(systemName: "camera").font(.largeTitle).foregroundStyle(.white.opacity(0.6))
                    Text(camera.denied ? "padSync can’t use the camera." : "No camera here. Choose a photo instead.")
                        .foregroundStyle(.white.opacity(0.8)).multilineTextAlignment(.center).padding(.horizontal, 32)
                    // The one fix, right at the problem (P-29, L-472).
                    if camera.denied {
                        Button("Open Settings") { if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) } }
                            .brandFilled()
                    }
                }
            }
            if flash { Color.white.ignoresSafeArea().transition(.opacity) }
            VStack {
                destination
                if camera.available { cameraOptions }
                Spacer()
                if !status.isEmpty {
                    HStack(spacing: 10) {
                        Text(status).font(.footnote).foregroundStyle(.white).multilineTextAlignment(.center)
                            .accessibilityIdentifier("capture.status")
                        if last != nil {
                            Button("Move") { moving = true }.font(.footnote.weight(.semibold)).foregroundStyle(.white)
                                .padding(.horizontal, 10).padding(.vertical, 4).background(.white.opacity(0.2), in: .capsule)
                                .accessibilityIdentifier("capture.move")
                        }
                    }
                    .padding(.horizontal, 14).padding(.vertical, 8)
                    .background(.black.opacity(0.55), in: .capsule)
                }
                if pending > 0 {
                    Text("\(pending) waiting to send").font(.caption).foregroundStyle(.white.opacity(0.8)).padding(.top, 4)
                }
                controls.padding(.vertical, 18)
            }
            .padding(.horizontal)
        }
        .toolbarVisibility(.hidden, for: .navigationBar)
        .sheet(isPresented: $picking) {
            CaptureTargetPicker(database: model.database, library: model.library) { t in
                target = t
                picking = false
            }
        }
        .sheet(isPresented: $moving) {
            CaptureTargetPicker(database: model.database, library: model.library) { t in
                moving = false
                move(to: t)
            }
        }
        .fullScreenCover(item: Binding(get: { scanning.map(ScanRequest.init) }, set: { if $0 == nil { scanning = nil } })) { req in
            DocumentScanner { pages in
                scanning = nil
                for page in pages { save(photo: page, to: req.target) }
            }
            .ignoresSafeArea()
        }
        .onChange(of: model.voiceRequested) { _, asked in
            guard asked, recording == nil else { return }
            model.voiceRequested = false
            startVoice()
        }
        // The camera starts the moment Capture is tapped, not after the page is found (H-092).
        .task(id: active) { if active { await camera.start() } else { camera.stop() } }
        .task {
            await resolve()
            if model.voiceRequested {
                model.voiceRequested = false
                startVoice()
            }
        }
        .onChange(of: photoItem) { _, item in
            guard let item else { return }
            photoItem = nil
            Task {
                if let data = try? await item.loadTransferable(type: Data.self), let image = UIImage(data: data) { save(photo: image) }
            }
        }
        .task(id: status) { refreshPending() }
    }

    private var destination: some View {
        Button { picking = true } label: {
            HStack(spacing: 10) {
                Image(systemName: target?.from == .ipad ? "ipad" : target?.from == .desktop ? "desktopcomputer" : "doc.text")
                VStack(alignment: .leading, spacing: 1) {
                    if let target {
                        Text("\(target.notebookTitle) · \(target.sectionTitle)").font(.subheadline.weight(.semibold)).lineLimit(1)
                        HStack(spacing: 5) {
                            // Live: the page is open on the iPad or Mac now (L-469). The glass darkens the system's green, so this one is fixed.
                            if isLive(target) { Circle().fill(Color(UIColor(padHex: 0x30D158))).frame(width: 7, height: 7).accessibilityHidden(true) }
                            Text(origin(target)).font(.caption).opacity(0.8)
                        }
                    } else {
                        Text(resolved ? "Quick captures" : "Finding the page…").font(.subheadline.weight(.semibold))
                        Text("No page is open on your iPad or Mac").font(.caption).opacity(0.8)
                    }
                }
                Spacer(minLength: 0)
                HStack(spacing: 3) {
                    Text("Change")
                    Image(systemName: "chevron.up.chevron.down").imageScale(.small)
                }
                .font(.caption.weight(.semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .glassEffect(.regular.tint(.black.opacity(0.3)), in: .capsule)
        }
        .accessibilityIdentifier("capture.target")
        .padding(.top, 8)
    }

    private func isLive(_ t: CaptureTarget) -> Bool {
        guard t.from == .ipad || t.from == .desktop, let at = t.seenAt else { return false }
        return Int64(Date.now.timeIntervalSince1970 * 1000) - at < 5 * 60_000
    }

    /// The flash and the document scan, at the top right of the viewfinder (M-183).
    private var cameraOptions: some View {
        HStack(spacing: 10) {
            Spacer()
            Button { flashOn.toggle() } label: {
                Image(systemName: flashOn ? "bolt.fill" : "bolt.slash.fill").frame(width: 44, height: 44)
            }
            .glassEffect(.regular.tint(.black.opacity(0.3)), in: .circle)
            .accessibilityLabel(flashOn ? "Flash on" : "Flash off")
            if VNDocumentCameraViewController.isSupported {
                Button { scanOn.toggle() } label: {
                    Image(systemName: "doc.viewfinder").frame(width: 44, height: 44)
                        .foregroundStyle(scanOn ? Color.yellow : Color.white)
                }
                .glassEffect(.regular.tint(.black.opacity(0.3)), in: .circle)
                .accessibilityLabel(scanOn ? "Document scan on" : "Document scan off")
                .accessibilityHint("Crops and straightens a page or whiteboard")
            }
        }
        .foregroundStyle(.white)
        .padding(.top, 6)
    }

    private func origin(_ t: CaptureTarget) -> String {
        switch t.from {
        case .inbox: return "No page is open on your iPad or Mac"
        case .picked: return "Picked here"
        case .ipad, .desktop:
            let device = t.from == .ipad ? "iPad" : "Mac"
            guard let at = t.seenAt else { return "Open on your \(device)" }
            let ago = Int64(Date.now.timeIntervalSince1970 * 1000) - at
            return ago < 5 * 60_000 ? "Open on your \(device)" : "Last seen on your \(device) \(Cards.formatInterval(ago)) ago"
        }
    }

    @ViewBuilder private var controls: some View {
        if let recording {
            TimelineView(.periodic(from: .now, by: 0.5)) { ctx in
                let s = Int(ctx.date.timeIntervalSince(recording.started))
                HStack(spacing: 14) {
                    Button("Cancel") { recorder.cancel(); self.recording = nil }.foregroundStyle(.white)
                    // The microphone's level, so you can see it hears you (M-185).
                    LevelMeter { recorder.level }
                    Text("\(s / 60):\(String(format: "%02d", s % 60))").foregroundStyle(.red)
                        .font(.title3.monospacedDigit().weight(.semibold))
                    Button("Save") { finishVoice() }.buttonStyle(.borderedProminent).tint(.red)
                        .accessibilityIdentifier("capture.saveVoice")
                }
                .padding(.horizontal, 20).padding(.vertical, 12)
                .glassEffect(.regular.tint(.black.opacity(0.3)), in: .capsule)
            }
        } else {
            HStack(alignment: .center) {
                // Glass behind the side buttons keeps them legible over a bright whiteboard (L-471).
                PhotosPicker(selection: $photoItem, matching: .images) {
                    Image(systemName: "photo.on.rectangle").font(.title3).frame(width: 48, height: 48)
                }
                .foregroundStyle(.white)
                .glassEffect(.regular.tint(.black.opacity(0.3)), in: .circle)
                .accessibilityLabel("Choose a photo")
                Spacer()
                Button { shutter() } label: {
                    Circle().fill(.white).frame(width: 66, height: 66)
                        .overlay(Circle().stroke(.white, lineWidth: 4).padding(-7))
                        .opacity(canShoot ? 1 : 0.35)
                }
                .disabled(!canShoot)
                .accessibilityLabel("Take a photo")
                .accessibilityIdentifier("capture.shutter")
                Spacer()
                Button { startVoice() } label: {
                    Image(systemName: "mic.fill").font(.title3).frame(width: 48, height: 48)
                }
                .foregroundStyle(.white)
                .glassEffect(.regular.tint(.black.opacity(0.3)), in: .circle)
                .accessibilityLabel("Record a voice note")
            }
            .padding(.horizontal, 24)
        }
    }

    /// Without a camera to use, the shutter is off; the message above it says why.
    private var canShoot: Bool {
        #if DEBUG
        if Self.usesTestPhoto { return true }
        #endif
        return camera.available
    }

    #if DEBUG
    private static let usesTestPhoto = ProcessInfo.processInfo.arguments.contains("-captureTestPhoto")
    #endif

    private func resolve() async {
        let me = model.database.device
        target = try? await model.database.writer.read { try Capture.activeTarget($0, me: me) }
        resolved = true
    }

    private func refreshPending() {
        pending = (try? model.database.writer.read { try Capture.pending($0) }) ?? 0
    }

    /// The page a capture goes to now: the one shown, or Quick captures when there's none (H-093).
    private func destinationNow() -> CaptureTarget? {
        if let target { return target }
        let t = Capture.inbox(library: model.library, database: model.database, known: inboxId)
        inboxId = t?.notebookId
        return t
    }

    private func shutter() {
        guard let bound = destinationNow() else { picking = true; return }
        #if DEBUG
        if Self.usesTestPhoto {
            return save(photo: Self.testPhoto(), to: bound)
        }
        #endif
        guard camera.available else { return }
        if scanOn, VNDocumentCameraViewController.isSupported { scanning = bound; return }
        withAnimation(.easeOut(duration: 0.12)) { flash = true }
        Task {
            try? await Task.sleep(for: .milliseconds(120))
            withAnimation(.easeIn(duration: 0.2)) { flash = false }
        }
        camera.capture(flash: flashOn) { image in
            guard let image else { status = "Couldn’t take the photo."; return }
            save(photo: image, to: bound)
        }
    }

    private func save(photo: UIImage, to bound: CaptureTarget? = nil) {
        guard let t = bound ?? destinationNow() else { picking = true; return }
        do {
            let row = try Capture.photo(photo, to: t, capture: Capture.newId(), database: model.database)
            last = (row.id, t)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            status = "Photo saved for \(t.notebookTitle) · \(t.sectionTitle)" + (model.sync.status == .offline ? ". It goes when you’re back online." : ".")
            model.sync.requestSync(reason: "capture")
        } catch {
            status = error.localizedDescription
        }
    }

    private func startVoice() {
        guard let t = destinationNow() else { picking = true; return }
        Task {
            do {
                try await recorder.start()
                recording = (t, .now)
            } catch {
                status = error.localizedDescription
            }
        }
        recorder.onInterrupted = { recording = nil; status = "The recording stopped: something else took the microphone." }
    }

    private func finishVoice() {
        guard let r = recording else { return }
        let ms = Int64(Date.now.timeIntervalSince(r.started) * 1000)
        recording = nil
        guard let audio = recorder.finish() else { status = "Couldn’t save the recording."; return }
        do {
            let row = try Capture.voice(audio, to: r.target, durationMs: ms, capture: Capture.newId(), database: model.database)
            last = (row.id, r.target)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            status = "Voice note saved for \(r.target.notebookTitle) · \(r.target.sectionTitle)" + (model.sync.status == .offline ? ". It goes when you’re back online." : ".")
            model.sync.requestSync(reason: "capture")
        } catch {
            status = error.localizedDescription
        }
    }

    /// The last capture to another page, picked after the fact (H-093).
    private func move(to t: CaptureTarget) {
        guard let l = last else { return }
        do {
            let id = try Capture.move(l.id, to: t, database: model.database)
            last = (id, t)
            status = "Moved to \(t.notebookTitle) · \(t.sectionTitle)."
            model.sync.requestSync(reason: "capture")
        } catch {
            status = error.localizedDescription
        }
    }

    #if DEBUG
    /// A stand-in photo for the simulator, which has no camera (plan 10.2's image injection).
    static func testPhoto() -> UIImage {
        UIGraphicsImageRenderer(size: CGSize(width: 800, height: 600)).image { ctx in
            UIColor.white.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 800, height: 600))
            ("∑ whiteboard" as NSString).draw(at: CGPoint(x: 120, y: 260), withAttributes: [.font: UIFont.systemFont(ofSize: 64)])
        }
    }
    #endif
}

/// Pick a notebook, then a page in it.
struct CaptureTargetPicker: View {
    let database: AppDatabase
    let library: LibraryModel
    var pick: (CaptureTarget) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var query = ""

    var body: some View {
        NavigationStack {
            let q = query.lowercased()
            // Recently edited first, as in the library (L-473).
            List(Library.select(library.snapshot.notebooks.filter { !library.isArchived($0) }, query: "", sort: .recent, edited: library.snapshot.edited)
                    .filter { q.isEmpty || $0.title.lowercased().contains(q) }, id: \.id) { nb in
                NavigationLink(nb.title) { SectionList(database: database, notebookId: nb.id, pick: pick).navigationTitle(nb.title) }
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always))
            .navigationTitle("Send to")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } }
        }
    }

    private struct SectionList: View {
        let database: AppDatabase
        let notebookId: String
        var pick: (CaptureTarget) -> Void
        @State private var sections: [Entity] = []
        var body: some View {
            List {
                // The newest page in one tap (L-474).
                if let latest = sections.last {
                    Section {
                        Button { choose(latest) } label: {
                            Label("Latest page · \(latest.data["title"]?.string ?? "Page \(sections.count)")", systemImage: "arrow.down.to.line")
                        }
                    }
                }
                Section {
                    ForEach(Array(sections.enumerated()), id: \.element.id) { i, s in
                        Button(s.data["title"]?.string ?? "Page \(i + 1)") { choose(s) }
                    }
                }
            }
            .overlay { if sections.isEmpty { ContentUnavailableView("No pages", systemImage: "doc") } }
            .task { sections = (try? await database.writer.read { try AppDatabase.liveSections($0, notebookId: notebookId) }) ?? [] }
        }

        private func choose(_ s: Entity) {
            if let t = try? database.writer.read({ try Capture.describe($0, notebookId: notebookId, sectionId: s.id) }) { pick(t) }
        }
    }
}

/// The back camera, live while the Capture tab shows.
@MainActor @Observable
final class CameraController: NSObject {
    @ObservationIgnored let session = AVCaptureSession()
    @ObservationIgnored private let output = AVCapturePhotoOutput()
    @ObservationIgnored private var configured = false
    @ObservationIgnored private var done: ((UIImage?) -> Void)?
    private(set) var available = false
    private(set) var denied = false

    func start() async {
        // Ask only where there is a camera to use. iOS asks on a simulator too, over the whole screen.
        guard let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else { available = false; return }
        var granted = AVCaptureDevice.authorizationStatus(for: .video) == .authorized
        if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined { granted = await AVCaptureDevice.requestAccess(for: .video) }
        denied = !granted && AVCaptureDevice.authorizationStatus(for: .video) != .notDetermined
        guard granted else { available = false; return }
        if !configured {
            session.beginConfiguration()
            session.sessionPreset = .photo
            if let input = try? AVCaptureDeviceInput(device: device), session.canAddInput(input) { session.addInput(input) }
            if session.canAddOutput(output) { session.addOutput(output) }
            session.commitConfiguration()
            configured = true
        }
        available = true
        // Off the main thread, as AVFoundation asks; the session is used from one place at a time.
        nonisolated(unsafe) let session = session
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            DispatchQueue.global(qos: .userInitiated).async {
                session.startRunning()
                done.resume()
            }
        }
    }

    func stop() {
        nonisolated(unsafe) let session = session
        DispatchQueue.global(qos: .userInitiated).async { session.stopRunning() }
    }

    func capture(flash: Bool = false, _ done: @escaping (UIImage?) -> Void) {
        self.done = done
        let settings = AVCapturePhotoSettings()
        let mode: AVCaptureDevice.FlashMode = flash ? .on : .off
        if output.supportedFlashModes.contains(mode) { settings.flashMode = mode }
        output.capturePhoto(with: settings, delegate: self)
    }
}

extension CameraController: AVCapturePhotoCaptureDelegate {
    nonisolated func photoOutput(_ output: AVCapturePhotoOutput, didFinishProcessingPhoto photo: AVCapturePhoto, error: (any Error)?) {
        let image = photo.fileDataRepresentation().flatMap(UIImage.init(data:))
        Task { @MainActor in
            self.done?(image)
            self.done = nil
        }
    }
}

struct CameraPreview: UIViewRepresentable {
    let session: AVCaptureSession

    final class PreviewView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var preview: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }

    func makeUIView(context: Context) -> PreviewView {
        let v = PreviewView()
        v.preview.session = session
        v.preview.videoGravity = .resizeAspectFill
        return v
    }

    func updateUIView(_ uiView: PreviewView, context: Context) {}
}
