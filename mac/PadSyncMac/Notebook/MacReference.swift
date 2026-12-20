import AVKit
import GRDB
import PadData
import PadModel
import PDFKit
import SwiftUI

/// Citation locations are supplied by the assistant. Only look under the course root or
/// use the signed bridge address from the current account, never an arbitrary URL.
enum MacReference {
    static func components(_ path: String) -> [String]? {
        let parts = path.components(separatedBy: "/")
        return parts.allSatisfy { !$0.isEmpty && $0 != "." && $0 != ".." && !$0.contains("\\") } ? parts : nil
    }

    static func localFile(_ anchor: JSONValue, home: URL = FileManager.default.homeDirectoryForCurrentUser) -> URL? {
        let course = anchor.str("course"), path = anchor.str("path")
        guard components(course)?.count == 1, components(path) != nil else { return nil }
        let root = home.appendingPathComponent("padSync/Courses").resolvingSymlinksInPath()
        let url = MacSourcesModel.localFileURL(courseCode: course, relativePath: path, homeDirectory: home).resolvingSymlinksInPath()
        guard url.path.hasPrefix(root.path + "/" + course + "/"), FileManager.default.fileExists(atPath: url.path) else { return nil }
        return url
    }

    static func bridgeURL(_ anchor: JSONValue) async throws -> URL {
        let parts: [String]
        if anchor.str("kind") == "recording" {
            parts = ["media", anchor.str("module"), anchor.str("recordingId") + ".mp4"]
        } else {
            guard let paths = components(anchor.str("path")) else { throw unavailable }
            parts = ["files", anchor.str("course")] + paths
        }
        guard parts.allSatisfy({ components($0)?.count == 1 }) else { throw unavailable }
        let response = try await MacChatClient().json("/api/lectern", timeout: 10)
        guard var url = URL(string: response.str("url")), let host = url.host,
              url.scheme == "https" || (url.scheme == "http" && ["localhost", "127.0.0.1"].contains(host)),
              !response.str("ticket").isEmpty else { throw unavailable }
        for part in parts { url.appendPathComponent(part) }
        return url.appending(queryItems: [.init(name: "k", value: response.str("ticket"))])
    }
    static var unavailable: MacChatClient.Failure {
        .server("Can’t reach the source. Check the original file and the Mac bridge, then retry.")
    }
}

struct MacRecording: View {
    let reference: JSONValue
    var playerHeight: CGFloat? = nil
    @State private var player: AVPlayer?
    @State private var failed = false
    @State private var retry = 0

    static func anchor(_ lecture: JSONValue?) -> JSONValue? {
        guard let lecture, (lecture["t"]?.jsNumber ?? 0) < 1_000_000_000, let id = lecture["id"], let module = lecture["module"] else { return nil }
        return Citations.parseAnchor(.object(["kind": "recording", "module": module, "recordingId": id,
            "label": .string(lecture.str("title").isEmpty ? "Lecture" : lecture.str("title")), "t": lecture["t"] ?? 0]))
    }

    var body: some View {
        Group {
            if failed {
                PadInlineError(message: "Recording unavailable at " + Citations.clock(reference["t"]?.jsNumber ?? 0) + ". Check the bridge and the original recording.",
                               fixTitle: "Retry") { retry += 1 }
            } else if let player {
                VideoPlayer(player: player).frame(height: playerHeight)
            } else { ProgressView("Opening recording…").controlSize(.small) }
        }
        .frame(maxWidth: .infinity)
        .task(id: retry) {
            failed = false
            do {
                let url = try await MacReference.bridgeURL(reference)
                let asset = AVURLAsset(url: url)
                guard try await asset.load(.isPlayable) else { throw MacReference.unavailable }
                try Task.checkCancellation()
                let next = AVPlayer(playerItem: AVPlayerItem(asset: asset))
                let time = CMTime(seconds: reference["t"]?.jsNumber ?? 0, preferredTimescale: 600)
                await next.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero)
                try Task.checkCancellation()
                player = next
            } catch { if !Task.isCancelled { failed = true } }
        }
        .onDisappear { player?.pause(); player = nil }
    }
}

struct MacSessionBar: View {
    @Bindable var model: MacNotebookModel
    @State private var expanded = true
    var body: some View {
        VStack(spacing: 6) {
            HStack {
                if let page = model.contextOptions.selectionPage, let box = model.contextOptions.restoredBox {
                    Button("Show selected ink") {
                        model.requestJump(page, offset: max(0, box.minY - 60))
                        model.showChatPanel = true
                        model.chat.contextScope = .selection
                    }
                    Button("Clear selection") { model.restorePassage(nil) }
                }
                Spacer()
                if let lecture = model.lecture {
                    Button { expanded.toggle() } label: {
                        Label(lecture.str("label") + " · " + Citations.clock(lecture["t"]?.jsNumber ?? 0),
                              systemImage: expanded ? "chevron.up" : "chevron.down")
                    }.lineLimit(1)
                    Button { model.lecture = nil } label: { Image(systemName: "xmark") }.help("Close recording")
                }
            }.buttonStyle(.borderless)
            if let lecture = model.lecture, expanded {
                MacRecording(reference: lecture, playerHeight: 185).id(lecture.serialized())
            }
        }.padding(.horizontal, 16).padding(.vertical, 6).background(Pad.surface)
    }
}

struct MacSourceViewer: View {
    let app: MacAppModel
    let reference: JSONValue
    @State private var document: PDFDocument?
    @State private var section: Entity?
    @State private var reason = ""
    @State private var retry = 0
    @State private var recording = false
    @State private var quoteHeight: CGFloat = 84
    private var excerpt: Bool { Citations.parseAnchor(reference)?["kind"]?.string == "excerpt" }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !reference.str("quote").isEmpty {
                ScrollView {
                    Text(reference.str("quote")).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .onGeometryChange(for: CGFloat.self) { min(84, $0.size.height.rounded(.up)) } action: { quoteHeight = $0 }
                }
                .frame(height: excerpt ? nil : quoteHeight)
                .padding(.leading, 10)
                .overlay(alignment: .leading) { Capsule().fill(Pad.accent).frame(width: 3) }
            }
            if excerpt {
                Text("Excerpt saved with this answer").font(.caption).foregroundStyle(.secondary)
            } else if !reason.isEmpty {
                PadInlineError(message: reason, fixTitle: "Retry") { retry += 1 }
            } else if let section {
                ScrollView {
                    MacRichTextView(markdown: String(MacNotebookModel.pageText(section.data).prefix(6000)))
                }
                Button("Open notebook page") {
                    app.tool = nil
                    app.openNotebook(section.notebookId, sectionId: section.id)
                }.buttonStyle(.padPrimary)
            } else if recording {
                MacRecording(reference: reference)
            } else if let document {
                ReferencePDF(document: document, page: Citations.page(reference), region: reference["region"])
            } else { ProgressView("Finding source…") }
            Spacer(minLength: 0)
        }
        .padding(18)
        .task(id: retry) {
            reason = ""
            do { try await resolve() }
            catch { if !Task.isCancelled { reason = MacReference.unavailable.localizedDescription } }
        }
    }

    private func resolve() async throws {
        guard let anchor = Citations.parseAnchor(reference), (anchor["t"]?.jsNumber ?? 0) < 1_000_000_000, (anchor["page"]?.jsNumber ?? anchor["slide"]?.jsNumber ?? 1) <= 1_000_000 else {
            reason = "This reference doesn’t give a usable source location."
            return
        }
        if excerpt { return }
        let (source, sec) = try await app.store.database.writer.read { db in
            (try anchor["sourceId"]?.string.flatMap { try Entity.filter(key: $0).fetchOne(db) },
             try anchor["sectionId"]?.string.flatMap { try Entity.filter(key: $0).fetchOne(db) })
        }
        let env = Citations.Env(sourceState: { _ in source.map { $0.deleted || $0.data.str("state") == "deleted" ? "deleted" : "live" } },
            pdfCached: { PDFFiles.validId($0) && PDFFiles.hasLocalFile($0) }, bridge: true,
            sectionExists: { id, _ in sec?.kind == .section && sec?.notebookId == id && sec?.deleted == false })
        var resolution = Citations.resolve(anchor, env)
        let documentID = anchor.str("documentId")
        if anchor.str("kind") != "section", anchor.str("kind") != "recording",
           PDFFiles.validId(documentID), !documentID.hasPrefix("local-"), !PDFFiles.hasLocalFile(documentID),
           source?.deleted != true, source?.data.str("state") != "deleted", MacReference.localFile(anchor) == nil,
           (try? await app.store.pdfURL(documentId: documentID)) != nil {
            resolution = Citations.resolve(anchor, env)
        }
        switch resolution {
        case .unavailable(let error): reason = error
        case .ready("excerpt"): return
        case .ready("section"): section = sec
        case .ready("recording"): recording = true
        case .ready(let via):
            final class PDFBox: @unchecked Sendable {
                let document: PDFDocument
                init(_ document: PDFDocument) { self.document = document }
            }
            let file = via == "cached-pdf" ? PDFFiles.fileURL(for: anchor.str("documentId")) : MacReference.localFile(anchor)
            let pdf: PDFDocument?
            if let file {
                pdf = await Task.detached(priority: .userInitiated) { PDFDocument(url: file).map(PDFBox.init) }.value?.document
            } else {
                let (bytes, response) = try await URLSession.shared.data(from: MacReference.bridgeURL(anchor))
                guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw MacReference.unavailable }
                pdf = await Task.detached(priority: .userInitiated) { PDFDocument(data: bytes).map(PDFBox.init) }.value?.document
            }
            guard let pdf, Citations.page(anchor) <= pdf.pageCount else {
                reason = "The cited page is missing or the PDF couldn’t be read."
                return
            }
            document = pdf
        }
    }
}

struct ReferencePDF: NSViewRepresentable {
    let document: PDFDocument
    var page = 1
    var region: JSONValue?
    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.displayMode = .singlePageContinuous
        view.autoScales = true
        return view
    }
    func updateNSView(_ view: PDFView, context: Context) {
        guard view.document !== document else { return }
        view.document = document
        guard let p = document.page(at: page - 1) else { return }
        if let r = region {
            let b = p.bounds(for: .cropBox)
            let rect = CGRect(x: b.minX + (r["x"]?.jsNumber ?? 0) * b.width,
                y: b.maxY - ((r["y"]?.jsNumber ?? 0) + (r["h"]?.jsNumber ?? 0)) * b.height,
                width: (r["w"]?.jsNumber ?? 0) * b.width, height: (r["h"]?.jsNumber ?? 0) * b.height)
            let annotation = PDFAnnotation(bounds: rect, forType: .square, withProperties: nil)
            annotation.color = .systemOrange
            annotation.interiorColor = .systemOrange.withAlphaComponent(0.2)
            p.addAnnotation(annotation)
        }
        view.go(to: p)
    }
}
