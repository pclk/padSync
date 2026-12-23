import ImageIO
import PadModel
import SwiftUI
import UniformTypeIdentifiers

extension MacChatModel {
    func chooseFiles() {
        let picker = NSOpenPanel()
        picker.allowedContentTypes = [.image, .pdf]
        picker.allowsMultipleSelection = true
        if picker.runModal() == .OK { attach(picker.urls) }
    }

    func pasteFiles() {
        let board = NSPasteboard.general
        if let urls = board.readObjects(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true]) as? [URL], !urls.isEmpty {
            attach(urls)
        } else if let data = board.data(forType: .pdf) {
            attach(data, name: "Clipboard.pdf")
        } else if let data = board.data(forType: .png) {
            attach(data, name: "Clipboard.png")
        } else if let image = NSImage(pasteboard: board), let data = image.tiffRepresentation {
            attach(data, name: "Clipboard.png")
        } else { error = "Copy an image or PDF first." }
    }

    /// Validates an encoded image header without decoding millions of pixels on the main thread.
    private static func hasReadableImageHeader(_ bytes: Data) -> Bool {
        guard let source = CGImageSourceCreateWithData(bytes as CFData, nil),
              CGImageSourceGetCount(source) > 0,
              let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let w = props[kCGImagePropertyPixelWidth] as? Int,
              let h = props[kCGImagePropertyPixelHeight] as? Int else { return false }
        return w > 0 && h > 0
    }

    func attach(_ urls: [URL]) {
        for url in urls where url.isFileURL {
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            do {
                guard (try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0) <= AskBundles.maxBytes else {
                    error = "\(url.lastPathComponent) exceeds the 3.2 MB message limit."
                    continue
                }
                attach(try Data(contentsOf: url), name: url.lastPathComponent)
            } catch { self.error = error.localizedDescription }
        }
    }

    private func attach(_ bytes: Data, name: String) {
        let data: Data
        let mime: String
        let ext: String
        if bytes.starts(with: Data("%PDF-".utf8)) {
            data = bytes
            mime = "application/pdf"
            ext = "pdf"
        } else if bytes.starts(with: [0xff, 0xd8]), Self.hasReadableImageHeader(bytes) {
            // Fast path: JPEG bytes go straight through without decoding/re-encoding to PNG on MainActor.
            data = bytes
            mime = "image/jpeg"
            ext = "jpg"
        } else if bytes.starts(with: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Self.hasReadableImageHeader(bytes) {
            // Fast path: PNG bytes go straight through without re-encoding.
            data = bytes
            mime = "image/png"
            ext = "png"
        } else if let image = NSBitmapImageRep(data: bytes), let png = image.representation(using: .png, properties: [:]) {
            data = png
            mime = "image/png"
            ext = "png"
        } else { error = "\(name) isn’t a readable image or PDF."; return }
        guard attachments.count < AskBundles.maxFiles,
              Attachment(files: attachments).bytes + data.count <= AskBundles.maxBytes else {
            error = "The message limit is 64 files and 3.2 MB including page context. Remove a file or choose a smaller image."
            return
        }
        let stem = (name as NSString).deletingPathExtension.prefix(60).map { $0.isLetter || $0.isNumber ? $0 : "-" }
        let path = "attachments/\(String(stem))-\(UUID().uuidString.prefix(6)).\(ext)"
        attachments.append(.object(["path": .string(path), "mime": .string(mime), "base64": .string(data.base64EncodedString())]))
    }
}

struct AttachmentStrip: View {
    @Bindable var model: MacChatModel
    var body: some View {
        HStack {
            PadMenu {
                Button("Choose images or PDFs…", action: model.chooseFiles)
                Button("Paste image or PDF", action: model.pasteFiles)
                Divider()
                Text("Up to 64 files · 3.2 MB with pages")
            } label: { Image(systemName: "paperclip") }
            .buttonStyle(.padIcon).fixedSize().help("Attach an image or PDF")
            if !model.attachments.isEmpty {
                ScrollView(.horizontal) {
                    HStack {
                        ForEach(model.attachments, id: \.self) { file in
                            Button { model.attachments.removeAll { $0 == file } } label: {
                                Label((file["path"]?.string ?? "").description.components(separatedBy: "/").last ?? "File", systemImage: "xmark.circle")
                            }.buttonStyle(.pad(.ghost, small: true)).help("Remove attachment")
                        }
                    }
                }
                Text("\(MacChatModel.Attachment(files: model.attachments).bytes / 1000) / 3200 KB").font(Pad.xs)
            } else {
                Text("Images or PDFs · 3.2 MB with pages").font(Pad.xs).foregroundStyle(Pad.textMuted)
            }
            Spacer(minLength: 0)
        }.padding(.horizontal, 12).padding(.top, 8)
    }
}

struct TurnReceipt: View {
    let turn: JSONValue
    var body: some View {
        let files = turn["attachments"]?.array ?? []
        let context = turn["context"]
        let label = context?["label"]?.string ?? "Attachments"
        if !files.isEmpty || (context?["sectionIds"]?.array?.isEmpty == false) {
            DisclosureGroup("Sent · \(label) · \(files.count) files") {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(Array(files.enumerated()), id: \.offset) { _, file in
                        Text("\(file["path"]?.string ?? "File") · \((file["size"]?.int ?? 0) / 1000) KB")
                    }
                }.frame(maxWidth: .infinity, alignment: .leading)
            }.font(Pad.xs).foregroundStyle(Pad.textMuted)
        }
    }
}
