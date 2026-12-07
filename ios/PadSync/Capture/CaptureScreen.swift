import AVFoundation
import GRDB
import PhotosUI
import SwiftUI

/// The iPhone's Capture tab (plan 10.2): the camera is live as soon as the tab shows, the page it
/// goes to is suggested from where the iPad or Mac is, and a photo or a voice note is saved on the
/// phone at once, bound to the page chosen when the shutter is pressed or recording starts.
struct CaptureScreen: View {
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

    var body: some View {
        ZStack {
            Color.black.ignoresSafeArea()
            if camera.available {
                CameraPreview(session: camera.session).ignoresSafeArea()
            } else {
                VStack(spacing: 12) {
                    Image(systemName: "camera").font(.largeTitle).foregroundStyle(.white.opacity(0.6))
                    Text(camera.denied ? "padSync can’t use the camera. Turn it on in Settings → padSync." : "No camera here. Choose a photo instead.")
                        .foregroundStyle(.white.opacity(0.8)).multilineTextAlignment(.center).padding(.horizontal, 32)
                }
            }
            if flash { Color.white.ignoresSafeArea().transition(.opacity) }
            VStack {
                destination
                Spacer()
                if !status.isEmpty {
                    Text(status).font(.footnote).foregroundStyle(.white).multilineTextAlignment(.center)
                        .padding(.horizontal, 14).padding(.vertical, 8)
                        .background(.black.opacity(0.55), in: .capsule)
                        .accessibilityIdentifier("capture.status")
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
        .onChange(of: model.voiceRequested) { _, asked in
            guard asked, recording == nil else { return }
            model.voiceRequested = false
            startVoice()
        }
        .task {
            await resolve()
            if model.voiceRequested {
                model.voiceRequested = false
                startVoice()
            }
            await camera.start()
        }
        .onDisappear { camera.stop() }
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
                        Text(origin(target)).font(.caption).opacity(0.8)
                    } else {
                        Text(resolved ? "Pick a page" : "Finding the page…").font(.subheadline.weight(.semibold))
                        Text("No page is open on your iPad or Mac").font(.caption).opacity(0.8)
                    }
                }
                Spacer(minLength: 0)
                Text("Change").font(.caption.weight(.semibold))
            }
            .foregroundStyle(.white)
            .padding(.horizontal, 14).padding(.vertical, 10)
            .glassEffect(.regular.tint(.black.opacity(0.3)), in: .capsule)
        }
        .accessibilityIdentifier("capture.target")
        .padding(.top, 8)
    }

    private func origin(_ t: CaptureTarget) -> String {
        switch t.from {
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
                HStack(spacing: 18) {
                    Button("Cancel") { recorder.cancel(); self.recording = nil }.foregroundStyle(.white)
                    Label("\(s / 60):\(String(format: "%02d", s % 60))", systemImage: "record.circle").foregroundStyle(.red)
                        .font(.title3.monospacedDigit().weight(.semibold))
                    Button("Save") { finishVoice() }.buttonStyle(.borderedProminent).tint(.red)
                        .accessibilityIdentifier("capture.saveVoice")
                }
                .padding(.horizontal, 20).padding(.vertical, 12)
                .glassEffect(.regular.tint(.black.opacity(0.3)), in: .capsule)
            }
        } else {
            HStack(alignment: .center) {
                PhotosPicker(selection: $photoItem, matching: .images) {
                    Image(systemName: "photo.on.rectangle").font(.title2).frame(width: 56, height: 56)
                }
                .foregroundStyle(.white)
                .accessibilityLabel("Choose a photo")
                Spacer()
                Button { shutter() } label: {
                    Circle().fill(.white).frame(width: 66, height: 66)
                        .overlay(Circle().stroke(.white, lineWidth: 4).padding(-7))
                }
                .accessibilityLabel("Take a photo")
                .accessibilityIdentifier("capture.shutter")
                Spacer()
                Button { startVoice() } label: {
                    Image(systemName: "mic.fill").font(.title2).frame(width: 56, height: 56)
                }
                .foregroundStyle(.white)
                .accessibilityLabel("Record a voice note")
            }
            .padding(.horizontal, 24)
        }
    }

    private func resolve() async {
        let me = model.database.device
        target = try? await model.database.writer.read { try Capture.activeTarget($0, me: me) }
        resolved = true
    }

    private func refreshPending() {
        pending = (try? model.database.writer.read { try Capture.pending($0) }) ?? 0
    }

    private func shutter() {
        guard target != nil else { picking = true; return }
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-captureTestPhoto") {
            return save(photo: Self.testPhoto())
        }
        #endif
        guard camera.available else { status = "No camera here. Choose a photo instead."; return }
        let bound = target
        withAnimation(.easeOut(duration: 0.12)) { flash = true }
        Task {
            try? await Task.sleep(for: .milliseconds(120))
            withAnimation(.easeIn(duration: 0.2)) { flash = false }
        }
        camera.capture { image in
            guard let image else { status = "Couldn’t take the photo."; return }
            save(photo: image, to: bound)
        }
    }

    private func save(photo: UIImage, to bound: CaptureTarget? = nil) {
        guard let t = bound ?? target else { picking = true; return }
        do {
            _ = try Capture.photo(photo, to: t, capture: Capture.newId(), database: model.database)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            status = "Photo saved for \(t.notebookTitle) · \(t.sectionTitle)" + (model.sync.status == .offline ? ". It goes when you’re back online." : ".")
            model.sync.requestSync(reason: "capture")
        } catch {
            status = error.localizedDescription
        }
    }

    private func startVoice() {
        guard let t = target else { picking = true; return }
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
            _ = try Capture.voice(audio, to: r.target, durationMs: ms, capture: Capture.newId(), database: model.database)
            UINotificationFeedbackGenerator().notificationOccurred(.success)
            status = "Voice note saved for \(r.target.notebookTitle) · \(r.target.sectionTitle)" + (model.sync.status == .offline ? ". It goes when you’re back online." : ".")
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
            List(library.snapshot.notebooks.filter { q.isEmpty || $0.title.lowercased().contains(q) }.sorted { ($0.createdAt) > ($1.createdAt) }, id: \.id) { nb in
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
            List(Array(sections.enumerated()), id: \.element.id) { i, s in
                Button(s.data["title"]?.string ?? "Page \(i + 1)") {
                    if let t = try? database.writer.read({ try Capture.describe($0, notebookId: notebookId, sectionId: s.id) }) { pick(t) }
                }
            }
            .overlay { if sections.isEmpty { ContentUnavailableView("No pages", systemImage: "doc") } }
            .task { sections = (try? await database.writer.read { try AppDatabase.liveSections($0, notebookId: notebookId) }) ?? [] }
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
        var granted = AVCaptureDevice.authorizationStatus(for: .video) == .authorized
        if AVCaptureDevice.authorizationStatus(for: .video) == .notDetermined { granted = await AVCaptureDevice.requestAccess(for: .video) }
        denied = !granted && AVCaptureDevice.authorizationStatus(for: .video) != .notDetermined
        guard granted, let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back) else { available = false; return }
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

    func capture(_ done: @escaping (UIImage?) -> Void) {
        self.done = done
        output.capturePhoto(with: AVCapturePhotoSettings(), delegate: self)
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
