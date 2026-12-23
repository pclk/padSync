import AppKit
import PadModel
import SwiftUI
import UniformTypeIdentifiers

/// The drag payload for library items moved onto a folder (`DRAG_TYPE` on the web).
enum LibraryDrag {
    static let prefix = "padsync-items:"
    static func provider(_ ids: [String]) -> NSItemProvider {
        NSItemProvider(object: (prefix + ids.joined(separator: ",")) as NSString)
    }
    static func ids(_ text: String) -> [String]? {
        guard text.hasPrefix(prefix) else { return nil }
        return text.dropFirst(prefix.count).split(separator: ",").map(String.init)
    }

    /// Accepts library items or files dropped on a folder: items move there, files import there.
    static func handle(_ providers: [NSItemProvider], onItems: @escaping ([String]) -> Void, onFiles: @escaping ([URL]) -> Void) -> Bool {
        // Called back on the main actor only (each load hops there before calling them).
        nonisolated(unsafe) let onItems = onItems
        nonisolated(unsafe) let onFiles = onFiles
        var accepted = false
        for p in providers {
            if p.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
                accepted = true
                _ = p.loadObject(ofClass: URL.self) { url, _ in
                    guard let url else { return }
                    Task { @MainActor in onFiles([url]) }
                }
            } else if p.canLoadObject(ofClass: NSString.self) {
                accepted = true
                _ = p.loadObject(ofClass: NSString.self) { s, _ in
                    guard let s = s as? String, let ids = ids(s) else { return }
                    Task { @MainActor in onItems(ids) }
                }
            }
        }
        return accepted
    }
}

/// "…": the item's menu, as a button (`More actions`).
struct MoreMenu<Items: View>: View {
    @ViewBuilder let items: () -> Items
    var body: some View {
        Menu(content: items) {
            Image(systemName: "ellipsis")
                .font(Pad.font(14, .semibold))
                .foregroundStyle(Pad.textMuted)
                .frame(width: 32, height: 32)
                .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(PadIconButtonStyle(size: 32))
        .menuIndicator(.hidden)
        .fixedSize()
        .help("More actions")
    }
}

/// A folder, breadcrumb or sidebar row that takes library items and files.
struct FolderDrop: ViewModifier {
    let folder: String?
    let onItems: (([String]) -> Void)?
    let onFiles: (([URL]) -> Void)?
    @Binding var dropTarget: String?

    func body(content: Content) -> some View {
        if let folder, let onItems, let onFiles {
            content.onDrop(of: [.fileURL, .plainText], isTargeted: Binding(
                get: { dropTarget == folder },
                set: { on in
                    if on { dropTarget = folder } else if dropTarget == folder { dropTarget = nil }
                }
            )) { providers in
                dropTarget = nil
                return LibraryDrag.handle(providers, onItems: onItems, onFiles: onFiles)
            }
        } else {
            content
        }
    }
}

/// "Processing sources… 3/12 weeks" with a spinning arrow, in brand blue.
struct ActivityLabel: View {
    let text: String
    var font: Font = Pad.xs
    @State private var spin = false
    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "arrow.triangle.2.circlepath")
                .rotationEffect(.degrees(spin ? 360 : 0))
                .animation(.linear(duration: 1).repeatForever(autoreverses: false), value: spin)
                .onAppear { spin = true }
            Text(text).lineLimit(1)
        }
        .font(font)
        .foregroundStyle(Pad.brand700)
    }
}
