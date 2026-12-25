import AppKit
import PadModel
import SwiftUI

struct LibraryArrows: View {
    let app: MacAppModel

    var body: some View {
        HStack(spacing: 2) {
            Button(action: app.goBack) { Image(systemName: "chevron.left") }
                .help("Back (⌘[)").disabled(!app.canGoBack)
            Button(action: app.goForward) { Image(systemName: "chevron.right") }
                .help("Forward (⌘])").disabled(!app.canGoForward)
        }.buttonStyle(.padIcon(size: 26))
    }
}

/// A read-only preview. It neither opens an editor nor marks the notebook as read.
struct LibraryPagePreview: View {
    let thumbs: MacThumbnails
    let id: String
    let stamp: Int64
    let count: Int
    @Binding var expanded: Bool
    @State private var section = 0
    @State private var zoom: CGFloat = 1
    @State private var result: MacThumbnails.Rendered?
    @State private var failed = false
    @State private var attempt = 0

    var body: some View {
        VStack(spacing: 0) {
            GeometryReader { frame in
                if let result {
                    let page = result.image
                    let fit = min(frame.size.width / CGFloat(page.width), frame.size.height / CGFloat(page.height))
                    ScrollView([.horizontal, .vertical]) {
                        Image(decorative: page, scale: 1)
                            .resizable().interpolation(.high)
                            .frame(width: CGFloat(page.width) * fit * zoom, height: CGFloat(page.height) * fit * zoom)
                            .shadow(color: Pad.shadowStrong, radius: 9, y: 6)
                            .frame(minWidth: frame.size.width, minHeight: frame.size.height)
                    }
                    .scrollDisabled(zoom == 1)
                    .scrollClipDisabled(zoom == 1)
                    .id(section)
                    .accessibilityLabel("Page \(section + 1)")
                } else if failed {
                    ContentUnavailableView("No preview available", systemImage: "doc.text.magnifyingglass",
                                           description: Text(count == 0 ? "This notebook has no pages." : "Try previewing this page again."))
                } else {
                    ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            if failed || result?.complete == false {
                HStack {
                    if result != nil { Text("Some page content is unavailable.").font(Pad.sm) }
                    Button("Retry") { attempt += 1 }.buttonStyle(PadRowStyle(link: true))
                }.padding(.top, 6)
            }
            HStack(spacing: 10) {
                Button { section -= 1 } label: { Image(systemName: "chevron.left") }
                    .disabled(section == 0).help("Previous page")
                Text(count == 0 ? "No pages" : "Page \(section + 1) of \(count)").monospacedDigit()
                Button { section += 1 } label: { Image(systemName: "chevron.right") }
                    .disabled(section + 1 >= count).help("Next page")
                Spacer(minLength: 4)
                Button { zoom = max(0.5, zoom / 1.4) } label: { Image(systemName: "minus.magnifyingglass") }
                    .disabled(zoom <= 0.5).help("Zoom out")
                Button(zoom == 1 ? "Fit page" : "\(Int((zoom * 100).rounded()))%") { zoom = 1 }.help("Fit page")
                Button { zoom = min(8, zoom * 1.4) } label: { Image(systemName: "plus.magnifyingglass") }
                    .disabled(zoom >= 8).help("Zoom in")
                Divider().frame(height: 18)
                Button { expanded.toggle() } label: {
                    Image(systemName: expanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
                }.help(expanded ? "Show browser" : "Expand preview")
            }
            .buttonStyle(.plain).foregroundStyle(Pad.textMuted).font(.system(size: 13)).frame(height: 52)
        }
        .onChange(of: count) { _, n in section = min(section, max(0, n - 1)) }
        .onChange(of: section) { _, _ in zoom = 1 }
        .task(id: "\(id):\(stamp):\(section):\(count):\(attempt)") {
            failed = false
            result = nil
            // Let a quick series of arrow presses settle before fetching any PDF.
            try? await Task.sleep(for: .milliseconds(80))
            guard !Task.isCancelled else { return }
            let page = await thumbs.preview(id, index: section)
            guard !Task.isCancelled else { return }
            result = page
            failed = page == nil
        }
    }
}

/// The checkbox a row shows under the pointer, and on every row once several are selected.
struct LibraryRowCheck {
    let on: Bool
    let shown: Bool
    let toggle: () -> Void
}

struct LibraryBrowserRow<Leading: View, Trailing: View>: View {
    let title: String
    let subtitle: String
    let active: Bool
    var check: LibraryRowCheck?
    @ViewBuilder let leading: () -> Leading
    @ViewBuilder let trailing: () -> Trailing
    @State private var hovered = false

    var body: some View {
        HStack(spacing: 12) {
            leading()
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.system(size: 14, weight: .medium)).foregroundStyle(Pad.text)
                if !subtitle.isEmpty {
                    Text(subtitle).font(.system(size: 12)).foregroundStyle(active ? Pad.brand700 : Pad.slate500)
                }
            }.frame(maxWidth: .infinity, alignment: .leading)
            if let check, hovered || check.shown {
                Button(action: check.toggle) {
                    Image(systemName: check.on ? "checkmark.circle.fill" : "circle").font(.system(size: 17))
                        .foregroundStyle(check.on ? Pad.brand700 : Pad.slate500).frame(width: 28, height: 28).contentShape(Rectangle())
                }.buttonStyle(.plain).help(check.on ? "Deselect" : "Select")
            } else {
                trailing().font(.system(size: 11)).foregroundStyle(active ? Pad.brand700 : Pad.slate500)
            }
        }
        .lineLimit(1).padding(.horizontal, 10).frame(height: subtitle.isEmpty ? 43 : 67)
        .background(active ? Pad.current : hovered ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 12))
        .contentShape(Rectangle()).onHover { hovered = $0 }
    }
}
