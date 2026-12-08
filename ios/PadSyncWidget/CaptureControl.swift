import AppIntents
import SwiftUI
import WidgetKit

/// The Control Center and Lock Screen capture button (plan 10.5): a plain deep link into capture.
struct CaptureControl: ControlWidget {
    var body: some ControlWidgetConfiguration {
        StaticControlConfiguration(kind: "padsync.capture") {
            ControlWidgetButton(action: TakePhotoIntent()) {
                Label("padSync capture", systemImage: "camera.viewfinder")
            }
        }
        .displayName("padSync capture")
        .description("Take a photo for the page open on your iPad or Mac.")
    }
}

@main
struct PadSyncWidgets: WidgetBundle {
    var body: some Widget {
        RecentNotebooksWidget()
        ReviewWidget()
        CaptureControl()
    }
}
