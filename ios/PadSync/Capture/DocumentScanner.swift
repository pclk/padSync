import SwiftUI
import VisionKit

/// The page a document scan goes to, as a cover's item.
struct ScanRequest: Identifiable {
    let target: CaptureTarget
    var id: String { target.sectionId }
}

/// VisionKit's document camera (M-183): finds the page or whiteboard, crops and straightens it.
/// Returns the scanned pages, or none if cancelled.
struct DocumentScanner: UIViewControllerRepresentable {
    var done: ([UIImage]) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(done: done) }

    func makeUIViewController(context: Context) -> VNDocumentCameraViewController {
        let vc = VNDocumentCameraViewController()
        vc.delegate = context.coordinator
        return vc
    }

    func updateUIViewController(_ vc: VNDocumentCameraViewController, context: Context) {}

    final class Coordinator: NSObject, VNDocumentCameraViewControllerDelegate {
        let done: ([UIImage]) -> Void
        init(done: @escaping ([UIImage]) -> Void) { self.done = done }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
            done((0..<scan.pageCount).map { scan.imageOfPage(at: $0) })
        }

        func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) { done([]) }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: any Error) { done([]) }
    }
}

/// A small live meter of the microphone's level while recording (M-185).
struct LevelMeter: View {
    let level: () -> Float
    @State private var levels = Array(repeating: Float(0), count: 18)

    var body: some View {
        HStack(alignment: .center, spacing: 2) {
            ForEach(levels.indices, id: \.self) { i in
                Capsule().fill(Color.red).frame(width: 3, height: 3 + CGFloat(levels[i]) * 21)
            }
        }
        .frame(height: 24)
        .accessibilityHidden(true)
        .task {
            while !Task.isCancelled {
                levels.removeFirst()
                levels.append(level())
                try? await Task.sleep(for: .milliseconds(80))
            }
        }
    }
}
