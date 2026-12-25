import PadModel
import SwiftUI

/// The course the open folder belongs to (CourseBanner): its sources on the Mac, what's new
/// there, and what's running.
struct CourseBanner: View {
    let course: LibraryFolder
    let inside: Bool
    let sources: [MacSourcesModel.SourceItem]?
    let job: MacSourcesModel.ActiveJob?
    let onOpen: () -> Void
    @State private var hovering = false

    var body: some View {
        let code = course.courseCode ?? ""
        let live = sources?.filter { $0.state != "deleted" }
        let pending = MacSourcesModel.pendingFiles(live ?? []).reasons
        let status: String = if let job {
            job.runningLabel + (job.status == "away" ? " · waiting for the Mac" : "…")
        } else if let live {
            live.isEmpty ? "No files yet. Put them in ~/padSync/Courses/\(code)/ on the Mac, then update sources."
                : ([live.count == 1 ? "1 file" : "\(live.count) files"] + (pending.isEmpty ? ["all processed"] : pending)).joined(separator: " · ")
        } else { "…" }
        // One slim line, not a card (P-15, P-03): where the course's files stand, and one way in.
        Button(action: onOpen) {
            HStack(spacing: 8) {
                Image(systemName: "doc.on.doc").font(.system(size: 15)).foregroundStyle(Pad.textMuted)
                Text(inside ? "\(code) sources" : "Course sources").font(Pad.smMedium).foregroundStyle(Pad.text)
                if job != nil {
                    ActivityLabel(text: status, font: Pad.sm)
                } else {
                    Text(status).font(Pad.sm).foregroundStyle(pending.isEmpty ? Pad.textMuted : Pad.amber700).lineLimit(1).truncationMode(.middle)
                }
                Spacer(minLength: 8)
                HStack(spacing: 3) {
                    Text("Open Sources")
                    Image(systemName: "chevron.right").font(Pad.font(10, .semibold))
                }
                .font(Pad.smMedium)
                .foregroundStyle(Pad.brand700)
            }
            .padding(.horizontal, 12)
            .frame(height: 44)
            .background(hovering ? Pad.current : Pad.slate100, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { hovering = $0 }
        .help("Open this course's files, study pages and setup")
    }
}
