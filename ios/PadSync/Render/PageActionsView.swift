import SwiftUI
import UIKit

/// What a reveal, fold or source on a printed page shows when a finger taps it (plan 7.1): a card
/// floating by the chip, like the web's RevealCard. The page underneath never moves (§6.5).
struct PageActionCard: View {
    let title: String
    let markdown: String

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                Text(title).font(.headline)
                RichText(markdown: markdown, fontSize: 17)
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minWidth: 320, idealWidth: 480, maxWidth: 520, minHeight: 80, maxHeight: 420)
    }
}

/// A tap region of the artifact for VoiceOver and Switch Control: a button where the chip is drawn.
final class PageActionElement: UIAccessibilityElement {
    var activate: () -> Bool = { false }
    override func accessibilityActivate() -> Bool { activate() }
}

extension ArtifactGeometry.Action {
    var rect: CGRect { CGRect(x: x, y: y, width: w, height: h) }

    /// What VoiceOver says for it.
    var spokenLabel: String {
        switch kind {
        case "reveal": "Show \(data["label"]?.string ?? "answer")"
        case "link": data["text"]?.string ?? "Link"
        case "fold": data["text"]?.string.map { "Open \($0)" } ?? "Open"
        case "source": data["text"]?.string.map { "Source: \($0)" } ?? "Source"
        case "clip": "Play the recording"
        default: data["text"]?.string ?? kind
        }
    }
}
