import AVKit
import GRDB
import PDFKit
import SwiftUI

/// The Mac bridge's lecture and file server (src/lib/lectern.ts): where it is and a ticket, or nil
/// when no bridge serves it now.
struct LecternHost: Equatable, Sendable {
    var url: String
    var ticket: String
    var exp: Double

    @MainActor static func fetch(client: ChatClient = ChatClient()) async -> LecternHost? {
        guard let b = try? await client.json("/api/lectern"), let url = b["url"]?.string, let ticket = b["ticket"]?.string, let exp = b["exp"]?.jsNumber else { return nil }
        return LecternHost(url: url, ticket: ticket, exp: exp)
    }

    private static func seg(_ s: String) -> String { s.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(.init(charactersIn: "-._~"))) ?? s }

    /// `sourceFileUrl`: a course file through the bridge.
    func file(course: String, path: String) -> URL? {
        URL(string: "\(url)/files/\(Self.seg(course))/\(path.split(separator: "/").map { Self.seg(String($0)) }.joined(separator: "/"))?k=\(Self.seg(ticket))")
    }

    /// `lecternMedia`: a recording's video.
    func media(module: String, id: String) -> URL? {
        URL(string: "\(url)/media/\(Self.seg(module))/\(Self.seg(id)).mp4?k=\(Self.seg(ticket))")
    }
}

/// The source a citation names (FT-017, plan 7.3), opened over what cited it: the cited page of a
/// PDF or slide deck with its region marked, a recording at the cited moment, or a notebook page —
/// or, when it can't be reached here, the reference in full and why. Done returns to the answer or
/// card as it was.
struct CitationViewer: View {
    let anchor: JSONValue
    let database: AppDatabase
    var openPage: @MainActor (String, String) -> Void = { CitationViewer.openPage($0, $1) }
    @Environment(\.dismiss) private var dismiss
    @State private var resolution: Citations.Resolution?
    @State private var host: LecternHost?
    @State private var section: Entity?
    @State private var original: URL?

    /// Opens a notebook page through the one route (padsync://notebook/<id>?section=…).
    static func openPage(_ notebookId: String, _ sectionId: String) {
        let enc = { (s: String) in s.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? s }
        if let url = URL(string: "padsync://notebook/\(enc(notebookId))?section=\(enc(sectionId))") { UIApplication.shared.open(url) }
    }

    /// A reply's text with its `[cite:id]` tokens as links (`padsync-cite:id`) the viewer opens;
    /// a token with no anchor stays as written (`markCitations`).
    static func linked(_ text: String, anchors: [String: JSONValue]) -> String {
        guard !anchors.isEmpty else { return text }
        return JSRegex.replace(text, Citations.tokenPattern) { g in
            guard let id = g[1], let a = anchors[id] else { return g[0]! }
            let label = (a["label"]?.string ?? id).replacingOccurrences(of: "]", with: ")").replacingOccurrences(of: "[", with: "(")
            return "[\(label)](padsync-cite:\(id))"
        }
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    content
                    if case .ready = resolution, let q = anchor["quote"]?.string {
                        Text(q).font(.callout).foregroundStyle(.secondary).padding(.leading, 10)
                            .overlay(alignment: .leading) { Rectangle().fill(Color.secondary.opacity(0.3)).frame(width: 2) }
                    }
                }
                .padding(20)
                .frame(maxWidth: 820, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .navigationTitle(anchor["label"]?.string ?? "Source")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } } }
        }
        .task { await resolve() }
    }

    @ViewBuilder private var content: some View {
        switch resolution {
        case nil:
            ProgressView("Finding the source…").frame(maxWidth: .infinity)
        case .unavailable(let reason)?:
            VStack(alignment: .leading, spacing: 8) {
                Text("Can’t open this source here").font(.headline)
                Text((anchor["label"]?.string ?? "") + (anchor["kind"]?.string == "recording" ? " (\(Citations.clock(anchor["t"]?.jsNumber ?? 0)))" : ""))
                if let q = anchor["quote"]?.string { Text(q).foregroundStyle(.secondary) }
                Text(reason).font(.footnote).foregroundStyle(.secondary)
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.orange.opacity(0.1), in: .rect(cornerRadius: 12))
            .accessibilityElement(children: .combine)
        case .ready(let via)?:
            switch via {
            case "excerpt":
                Text("Excerpt saved with this answer").font(.caption).foregroundStyle(.secondary)
            case "section":
                VStack(alignment: .leading, spacing: 10) {
                    Text(section?.data["title"]?.string ?? "Untitled page").font(.headline)
                    let text = (section?.data["blocks"]?.array ?? []).compactMap { $0["text"]?.string }.joined(separator: "\n\n")
                    if !text.isEmpty { RichText(markdown: String(text.prefix(2000)), fontSize: 16) }
                    Button("Open the page") {
                        dismiss()
                        openPage(anchor["notebookId"]?.string ?? "", anchor["sectionId"]?.string ?? "")
                    }
                    .buttonStyle(.borderedProminent)
                }
            case "recording":
                if let host, let url = host.media(module: anchor["module"]?.string ?? "", id: anchor["recordingId"]?.string ?? "") {
                    RecordingView(url: url, start: anchor["t"]?.jsNumber ?? 0)
                }
            default:
                PDFPageView(source: pdfSource(via), page: Citations.page(anchor), region: anchor["region"], label: anchor["label"]?.string ?? "")
            }
        }
    }

    private func pdfSource(_ via: String) -> URL? {
        if let original { return original }
        if via == "cached-pdf", let id = anchor["documentId"]?.string { return PDFFiles.fileURL(for: id) }
        if via == "bridge-file", let host, let course = anchor["course"]?.string, let path = anchor["path"]?.string { return host.file(course: course, path: path) }
        return nil
    }

    private func resolve() async {
        let kind = anchor["kind"]?.string
        let needsHost = kind == "recording" || (kind != "section" && anchor["course"]?.string != nil && anchor["path"]?.string != nil)
        let sourceId = anchor["sourceId"]?.string
        let sectionId = anchor["sectionId"]?.string
        let (source, sec) = (try? await database.writer.read { db in
            (try sourceId.flatMap { try Entity.filter(key: $0).fetchOne(db) }, try sectionId.flatMap { try Entity.filter(key: $0).fetchOne(db) })
        }) ?? (nil, nil)
        section = sec
        if (kind == "pdf" || kind == "slide"), let source,
           let code = anchor["course"]?.string, let file = CourseSource(source, code: code),
           let id = file.documentId, anchor["documentId"]?.string == nil,
           (try? await PDFStore.shared.prefetch(id)) != nil {
            original = PDFFiles.localURL(id)
            resolution = .ready("cached-pdf")
            return
        }
        if needsHost { host = await LecternHost.fetch() }
        let env = Citations.Env(
            sourceState: { _ in source.map { $0.deleted || $0.data["state"]?.string == "deleted" ? "deleted" : "live" } },
            pdfCached: { PDFFiles.hasLocalFile($0) },
            bridge: host != nil,
            sectionExists: { _, _ in sec.map { !$0.deleted } ?? false })
        resolution = Citations.resolve(anchor, env)
    }
}

/// One page of a PDF, the cited region marked.
private struct PDFPageView: View {
    let source: URL?
    let page: Int
    let region: JSONValue?
    let label: String
    @State private var image: UIImage?
    @State private var error = ""

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image).resizable().scaledToFit()
                    .overlay {
                        GeometryReader { g in
                            if let r = region, let x = r["x"]?.jsNumber, let y = r["y"]?.jsNumber, let w = r["w"]?.jsNumber, let h = r["h"]?.jsNumber {
                                RoundedRectangle(cornerRadius: 3).stroke(Color.orange, lineWidth: 2)
                                    .background(Color.orange.opacity(0.2), in: .rect(cornerRadius: 3))
                                    .frame(width: g.size.width * w, height: g.size.height * h)
                                    .offset(x: g.size.width * x, y: g.size.height * y)
                            }
                        }
                    }
                    .overlay(RoundedRectangle(cornerRadius: 4).stroke(Color.secondary.opacity(0.3)))
                    .accessibilityLabel(label)
            } else if !error.isEmpty {
                Text(error).foregroundStyle(.red)
            } else {
                ProgressView("Opening page \(page)…").frame(maxWidth: .infinity, minHeight: 200)
            }
        }
        .task(id: source) { await load() }
    }

    private func load() async {
        guard let source else { error = "Couldn’t open the PDF"; return }
        let data: Data?
        if source.isFileURL { data = try? Data(contentsOf: source) } else { data = try? await URLSession.shared.data(from: source).0 }
        guard let data, let doc = PDFDocument(data: data), let p = doc.page(at: min(doc.pageCount, max(1, page)) - 1) else { error = "Couldn’t open the PDF"; return }
        let bounds = p.bounds(for: .mediaBox)
        let width: CGFloat = 1600
        image = p.thumbnail(of: CGSize(width: width, height: width * bounds.height / max(1, bounds.width)), for: .mediaBox)
    }
}

/// A recording from the cited moment.
struct RecordingView: View {
    let url: URL
    let start: Double
    @State private var player: AVPlayer?

    var body: some View {
        VideoPlayer(player: player)
            .aspectRatio(16 / 9, contentMode: .fit)
            .clipShape(.rect(cornerRadius: 10))
            .onAppear {
                try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)
                let p = AVPlayer(url: url)
                p.seek(to: CMTime(seconds: start, preferredTimescale: 600))
                p.play()
                player = p
            }
            .onDisappear {
                player?.pause()
                try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
            }
    }
}
