import Foundation
import GRDB

/// Native structured-job completion (plan 8.6): what the hidden web view's collectors did
/// (src/components/ClientOnly.tsx), now that no web view runs.
///
/// - **Mistake drafts** (src/lib/mistake-cards.ts `collectMistakeDrafts`): a card saved with
///   `drafting.jobId` when the web app asked for a card on a lassoed mistake is filled in from
///   the job's `card.json` once the job is over, or given a write-it-yourself warning if it failed.
///   Re-read just before writing, so a draft another device filled meanwhile is left alone.
/// - **Card jobs the old web screens started** (src/lib/concept-cards.ts `apply`), carried over by
///   the legacy migration (`legacy:collectors`): their returned cards are applied once, then the
///   job is forgotten.
@MainActor
final class JobCollector {
    typealias Fetch = (String) async -> (status: Int, job: JSONValue?)?

    private let database: AppDatabase
    private let sync: SyncEngine
    private let fetch: Fetch
    private var loop: Task<Void, Never>?
    private var busy = false
    /// A draft this device asked for arrived (to say so).
    var onDrafted: (Int) -> Void = { _ in }

    init(database: AppDatabase, sync: SyncEngine, fetch: Fetch? = nil) {
        self.database = database
        self.sync = sync
        self.fetch = fetch ?? { id in
            var req = await Server.request("/api/jobs/\(id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? id)")
            req.setValue("no-store", forHTTPHeaderField: "Cache-Control")
            guard let (data, res) = try? await URLSession.shared.data(for: req), let http = res as? HTTPURLResponse else { return nil }
            return (http.statusCode, (try? JSONValue.parse(data))?["job"])
        }
    }

    /// Polls every few seconds while there is something to collect (the web's 4 s), in the foreground.
    func start() {
        guard loop == nil else { return }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.collect()
                try? await Task.sleep(for: .seconds(4))
            }
        }
    }

    func stop() {
        loop?.cancel()
        loop = nil
    }

    func collect() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        let drafted = await collectMistakeDrafts()
        if !drafted.isEmpty { onDrafted(drafted.count) }
        await collectLegacyCardJobs()
    }

    // MARK: Mistake drafts

    private static func resultFile(_ job: JSONValue?, matching name: String) -> String? {
        (job?["resultFiles"]?.array ?? []).first { f in
            let path = f["path"]?.string ?? ""
            return path == name || path.hasSuffix("/\(name)")
        }?["text"]?.string
    }

    /// `parseMistakeDraft`: front and back required; `cards[0]` or the object itself; a ``` fence allowed.
    nonisolated static func parseDraft(_ text: String) -> [String: String]? {
        let unfenced = text.replacingOccurrences(of: #"^\s*```(?:json)?\s*|\s*```\s*$"#, with: "", options: .regularExpression)
        guard let raw = try? JSONValue.parse(Data(unfenced.utf8)) else { return nil }
        let c = raw["cards"]?.array?.first ?? raw
        func s(_ k: String) -> String? { c[k]?.string.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.flatMap { $0.isEmpty ? nil : $0 } }
        guard let front = s("front"), let back = s("back") else { return nil }
        var out = ["front": front, "back": back]
        if let why = s("why") { out["why"] = why }
        if let concept = s("concept") { out["concept"] = concept }
        return out
    }

    /// `fillDraft`: the draft goes into fields still empty; no draft leaves a prompt to write it.
    nonisolated static func fill(_ card: Entity, draft: [String: String]?, error: String?) -> Entity {
        var row = card
        guard case .object(var d) = card.data else { return card }
        d["drafting"] = nil
        func empty(_ k: String) -> Bool { (d[k]?.string ?? "").isEmpty }
        if let draft {
            if empty("front") { d["front"] = .string(draft["front"]!) }
            if empty("back") { d["back"] = .string(draft["back"]!) }
            if let why = draft["why"], empty("why") { d["why"] = .string(why) }
            if let concept = draft["concept"], empty("concept") { d["concept"] = .string(concept) }
        } else {
            if empty("front") { d["front"] = .string("What went wrong in this working?") }
            if empty("back") { d["back"] = .string("_(write the right reasoning here)_") }
            d["warnings"] = .array([.string(error ?? "The AI couldn't draft this card: write it yourself.")])
        }
        row.data = .object(d)
        return row
    }

    func collectMistakeDrafts() async -> [String] {
        let drafting = (try? await database.writer.read { db in
            try Entity.fetchAll(db, sql: "SELECT * FROM entity WHERE kind = 'card' AND deleted = 0 AND json_extract(data, '$.drafting.jobId') IS NOT NULL")
        }) ?? []
        var done: [String] = []
        for card in drafting {
            guard let jobId = card.data["drafting"]?["jobId"]?.string, let res = await fetch(jobId), res.status == 200 || res.status == 404 else { continue }
            let status = res.status == 404 ? "error" : res.job?["status"]?.string ?? ""
            guard ["done", "error", "cancelled"].contains(status) else { continue }
            let draft = status == "done" ? Self.resultFile(res.job, matching: "card.json").flatMap(Self.parseDraft) : nil
            let error = status == "done" ? nil : res.job?["error"]?.string ?? "The card job ended before it drafted the card."
            // Again, now: another device may have filled it meanwhile.
            guard let now = try? await database.writer.read({ try Entity.filter(key: card.id).fetchOne($0) }), !now.deleted,
                  now.data["drafting"] != nil, now.data["drafting"] != .null else { continue }
            if (try? database.save([Self.fill(now, draft: draft, error: error)])) != nil { done.append(card.id) }
        }
        if !done.isEmpty { sync.requestSync(reason: "mistake drafts") }
        return done
    }

    // MARK: Card jobs from the old web screens

    func collectLegacyCardJobs() async {
        guard let jobs = (try? await database.writer.read { try AppDatabase.meta($0, LegacyMigration.collectorsKey) })??.object else { return }
        for (key, value) in jobs where key.hasPrefix("padsync.conceptCards.job.") {
            guard let text = value.string, let job = try? JSONValue.parse(Data(text.utf8)), let id = job["id"]?.string,
                  let res = await fetch(id), res.status == 200 || res.status == 404 else { continue }
            let status = res.status == 404 ? "error" : res.job?["status"]?.string ?? ""
            if status == "done", let file = Self.resultFile(res.job, matching: "cards.json") {
                _ = try? applyConceptCards(job: job, payload: file)
            } else if !["error", "cancelled"].contains(status) {
                continue
            }
            try? await database.writer.write { db in
                var stored = try AppDatabase.meta(db, LegacyMigration.collectorsKey)?.object ?? [:]
                stored[key] = nil
                try AppDatabase.setMeta(db, LegacyMigration.collectorsKey, .object(stored))
            }
        }
    }

    /// `apply` in concept-cards.ts: a check job sets warnings, a make job adds cards to its concept's
    /// section, a revise job rewrites the cards it was given (keeping what they were) and may add the
    /// parts of a split. Cards changed since the job started are left alone.
    @discardableResult
    func applyConceptCards(job: JSONValue, payload: String) throws -> Int {
        guard let items = (try? JSONValue.parse(Data(payload.utf8)))?["cards"]?.array else { return 0 }
        let jobId = job["id"]?.string ?? ""
        let mode = job["mode"]?.string ?? "make"
        let notebook = job["notebook"]?.string ?? ""
        let versions = job["versions"]?.object ?? [:]
        let (sections, reference) = try database.writer.read { db -> ([Entity], String) in
            let sections = try AppDatabase.liveSections(db, notebookId: notebook)
            return (sections, sections.map(Self.sectionText).joined(separator: "\n"))
        }
        let ref = Self.squash(reference)
        var rows: [Entity] = []
        for (i, item) in items.enumerated() {
            guard case .object(let o) = item else { continue }
            let itemId = o["id"]?.string
            if let itemId, versions[itemId] == nil { continue }
            let existing = try itemId.flatMap { id in try database.writer.read { try Entity.filter(key: id).fetchOne($0) } }
            if let itemId, existing == nil || existing!.deleted || existing!.notebookId != notebook || existing!.hlc != versions[itemId]?.string { continue }
            if let existing, mode == "check" {
                guard let verdict = o["verdict"]?.string, ["ok", "warning", "error"].contains(verdict), case .object(var d) = existing.data else { continue }
                d["warnings"] = .array(verdict == "ok" ? [] : [.string("\(verdict): \(o["reason"]?.string ?? "Check against the source.")")])
                var row = existing
                row.data = .object(d)
                rows.append(row)
                continue
            }
            if mode == "make" && existing != nil { continue }
            var data: [String: JSONValue] = [:]
            if let t = o["type"]?.string, t == "basic" || t == "cloze" { data["type"] = .string(t) }
            for k in ["front", "back", "concept", "why"] { if let v = o[k]?.string { data[k] = .string(v) } }
            if let quote = o["source"]?["quote"]?.string, !quote.isEmpty {
                var src: [String: JSONValue] = ["quote": .string(quote)]
                if let cite = o["source"]?["cite"]?.string, !cite.isEmpty { src["cite"] = .string(cite) }
                data["source"] = .object(src)
            }
            if let tags = o["tags"]?.array { data["tags"] = .array(tags.filter { $0.string != nil }) }
            guard let front = data["front"]?.string, !front.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            let concept = mode == "make" ? job["concept"]?.string : data["concept"]?.string
            guard let section = sections.first(where: { $0.data["html"]?["concept"]?.string == concept && concept != nil }) else { continue }
            let type = data["type"]?.string ?? (Cards.clozeNumbers(front).isEmpty ? "basic" : "cloze")
            var warnings = Cards.checks(type: type, front: front, back: data["back"]?.string ?? "", sourceQuote: data["source"]?["quote"]?.string, why: data["why"]?.string)
                .filter { !$0.hasPrefix("No source quote") }
            if let quote = data["source"]?["quote"]?.string, ref.contains(Self.squash(quote)) {} else { warnings.append("Its source quote isn't in the Reference: check it.") }
            data["concept"] = .string(concept!)
            data["status"] = .string("pending")
            data["warnings"] = .array(warnings.map { .string($0) })
            if let existing, case .object(var d) = existing.data {
                let before: JSONValue = .object(["front": d["front"] ?? .string(""), "back": d["back"] ?? .string("")])
                for (k, v) in data { d[k] = v }
                d["feedback"] = nil
                d["revisionOf"] = before
                var row = existing
                row.data = .object(d)
                rows.append(row)
            } else {
                let id = "card-\(jobId)-\(i)"
                if try database.writer.read({ try Entity.filter(key: id).fetchOne($0) }) != nil { continue }
                data["type"] = .string(type)
                data["back"] = data["back"] ?? .string("")
                data["createdAt"] = .int(Int64(Date.now.timeIntervalSince1970 * 1000))
                rows.append(Entity(id: id, kind: .card, notebookId: notebook, parentId: section.id, data: .object(data), hlc: "", deleted: false, dirty: true))
            }
        }
        if !rows.isEmpty {
            try database.save(rows)
            sync.requestSync(reason: "card job")
        }
        return rows.count
    }

    nonisolated static func squash(_ s: String) -> String { s.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression) }

    /// A section's text as the AI saw it (`sectionSource`, without the typed notes): its PDF text,
    /// title, HTML page text and Markdown blocks.
    nonisolated static func sectionText(_ s: Entity) -> String {
        var lines: [String] = []
        if let pdf = s.data["pdf"], let text = pdf["text"]?.string { lines.append(text) }
        if let title = s.data["title"]?.string { lines.append("## \(title)") }
        // The pipeline's semantic text when it made the page (plan 4.7; html-page.ts sideText).
        if let text = s.data["html"]?["semantic"]?["text"]?.string { lines.append(text) }
        else if let body = s.data["html"]?["body"]?.string { lines.append(htmlText(body)) }
        for b in s.data["blocks"]?.array ?? [] {
            if let t = b["text"]?.string { lines.append(t) } else if let c = b["code"]?.string { lines.append(c) }
        }
        return lines.joined(separator: "\n\n")
    }

    /// The text of an HTML page (`htmlText`), without a DOM: tags dropped, maths kept as `$…$`,
    /// the common entities decoded.
    nonisolated static func htmlText(_ body: String) -> String {
        var s = body.replacingOccurrences(of: #"<(script|style)[\s\S]*?</\1>"#, with: "", options: .regularExpression)
        s = s.replacingOccurrences(of: #"<(br|/li|/tr)\b[^>]*>"#, with: "\n", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"</(p|div|h[1-6]|figure|blockquote|section|ul|ol|table)>"#, with: "\n\n", options: [.regularExpression, .caseInsensitive])
        s = s.replacingOccurrences(of: #"<[^>]+>"#, with: "", options: .regularExpression)
        for (e, c) in [("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&rsquo;", "’"), ("&lsquo;", "‘"), ("&ldquo;", "“"), ("&rdquo;", "”"), ("&ndash;", "–"), ("&mdash;", "—"), ("&amp;", "&")] {
            s = s.replacingOccurrences(of: e, with: c)
        }
        return s.replacingOccurrences(of: #"[ \t]+"#, with: " ", options: .regularExpression)
            .replacingOccurrences(of: #"\n\s*\n\s*"#, with: "\n\n", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
