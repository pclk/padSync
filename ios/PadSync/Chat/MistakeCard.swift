import UIKit

/// A review card from a lassoed handwritten mistake (FT-018), as the web makes it
/// (src/lib/mistake-cards.ts): the selected ink as a small JPEG and the page's text go to the AI as
/// an ask job, and a pending card row carrying the picture, where it came from and the job is
/// saved at once. Any open padSync (the Mac, or this app's web screens) fills the draft in when the
/// job is done; it waits in Cards → Approve and reaches review only when approved.
enum MistakeCard {
    /// The crop's size limit as a data URL (MAX_CROP_SRC).
    static let maxSrc = 180_000

    /// The same words as MISTAKE_QUESTION in src/lib/mistake-cards.ts.
    static let question = [
        "`mistake.jpg` is part of a student's handwritten working on the page in `page.txt`. It contains a mistake, or a mistake and its correction.",
        "Draft ONE flashcard that would catch this mistake next time: the front asks about the mistaken step or reasoning (not the whole problem again), the back gives the right reasoning first, briefly, then one line on what went wrong.",
        "Read every supplied file first. Write `out/card.json` as `{ \"front\", \"back\", \"why\", \"concept\" }`: Markdown, maths in LaTeX inside \\( … \\); `why` says in a line what the card tests and the mistake it targets; `concept` is the page's concept id if it names one, else omit it.",
    ].joined(separator: "\n")

    enum Failure: LocalizedError {
        case noInk, tooLarge, noJob
        var errorDescription: String? {
            switch self {
            case .noInk: "Select some handwriting first"
            case .tooLarge: "That selection is too large for a card. Select less."
            case .noJob: "Couldn't ask for the card. Check your connection."
            }
        }
    }

    /// The picture as a JPEG whose data URL fits maxSrc: smaller and lower quality until it does.
    static func jpeg(_ image: UIImage) -> Data? {
        var scale = min(1, 1600 / max(image.size.width * image.scale, image.size.height * image.scale, 1))
        while scale > 0.05 {
            let size = CGSize(width: max(1, (image.size.width * image.scale * scale).rounded()), height: max(1, (image.size.height * image.scale * scale).rounded()))
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            format.opaque = true
            let small = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
                UIColor.white.setFill()
                ctx.fill(CGRect(origin: .zero, size: size))
                image.draw(in: CGRect(origin: .zero, size: size))
            }
            for q in [0.8, 0.6] as [CGFloat] {
                if let data = small.jpegData(compressionQuality: q), dataURL(data).count <= maxSrc { return data }
            }
            scale *= 0.75
        }
        return nil
    }

    static func dataURL(_ jpeg: Data) -> String { "data:image/jpeg;base64,\(jpeg.base64EncodedString())" }

    /// The page's own text: its title and its Markdown blocks (the web sends the full page source).
    static func pageText(_ section: Entity) -> String {
        let blocks = section.data["blocks"]?.array ?? []
        let text = blocks.compactMap { $0["type"]?.string == "markdown" ? $0["text"]?.string : nil }
        return ([section.data["title"]?.string].compactMap { $0 } + text).joined(separator: "\n\n")
    }

    /// Asks for the card and saves its pending draft. Returns the card's id.
    @MainActor @discardableResult
    static func start(database: AppDatabase, client: ChatClient = ChatClient(), section: Entity, strokeIds: [String], box: CGRect, jpeg: Data, now: Date = Date()) async throws -> String {
        guard !strokeIds.isEmpty else { throw Failure.noInk }
        let src = dataURL(jpeg)
        guard src.count <= maxSrc else { throw Failure.tooLarge }
        let model = await client.defaultModel()
        var options = model.options.mapValues { JSONValue.string($0) }
        options["allowEdits"] = .bool(true)
        let body: JSONValue = .object([
            "kind": .string("ask"), "notebookId": .string(section.notebookId), "sectionId": .string(section.id),
            "agent": .string(model.agent), "options": .object(options), "question": .string(question),
            "files": .array([
                .object(["path": .string("mistake.jpg"), "mime": .string("image/jpeg"), "base64": .string(jpeg.base64EncodedString())]),
                .object(["path": .string("page.txt"), "mime": .string("text/plain"), "text": .string(String(pageText(section).prefix(60_000)))]),
            ]),
        ])
        let res = try await client.json("/api/jobs", method: "POST", body: body)
        guard let jobId = res["job"]?["id"]?.string else { throw Failure.noJob }
        let ms = Int64(now.timeIntervalSince1970 * 1000)
        let id = "card-mistake-\(UUID().uuidString.replacingOccurrences(of: "-", with: "").prefix(12).lowercased())"
        var data: [String: JSONValue] = [
            "type": .string("basic"), "front": .string(""), "back": .string(""), "status": .string("pending"), "createdAt": .int(ms),
            "mistakeRef": .object([
                "notebookId": .string(section.notebookId), "sectionId": .string(section.id),
                "strokeIds": .array(strokeIds.map { .string($0) }),
                "box": .object(["minX": .double(box.minX), "minY": .double(box.minY), "maxX": .double(box.maxX), "maxY": .double(box.maxY)]),
                "cropSrc": .string(src), "createdAt": .int(ms),
            ]),
            "drafting": .object(["jobId": .string(jobId), "at": .int(ms)]),
        ]
        if let concept = section.data["html"]?["concept"]?.string { data["concept"] = .string(concept) }
        try database.save([Entity(id: id, kind: .card, notebookId: section.notebookId, parentId: section.id, data: .object(data), hlc: "", deleted: false, dirty: true)])
        return id
    }
}
