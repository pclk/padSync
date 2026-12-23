import SwiftUI
import ImageIO
import PadModel
#if os(macOS)
import AppKit
#else
import UIKit
#endif

#if os(macOS)
private extension ButtonStyle where Self == PadButtonStyle {
    static var reviewPrimary: PadButtonStyle { .padPrimary }
}
#else
private extension PrimitiveButtonStyle where Self == BorderedProminentButtonStyle {
    static var reviewPrimary: BorderedProminentButtonStyle { .borderedProminent }
}
#endif

struct HandwritingRecord: Decodable, Identifiable {
    struct Question: Decodable, Identifiable {
        let id, quote: String
        let page: Int
    }
    struct Step: Decodable {
        let tex, status: String
        let choices: [String]
        let symbols: [String]?
        let rect, mark: [CGFloat]?
        let check: String?
        let signSuggestion: Bool?
        var focus: CGRect? {
            guard let box = mark ?? rect, box.count == 4 else { return nil }
            return CGRect(x: box[0], y: box[1], width: box[2]-box[0], height: box[3]-box[1])
        }
    }
    let steps: [Step]?
    let draft: String?
    let partial: Bool?
    struct Decision: Decodable {
        let nonce, action: String
        let text, target: String?
    }
    let id, stamp, file, status, image, reason, check: String
    let page, week: Int
    let endPage: Int?
    let choices: [String]
    let questions: [Question]
    let target, text, applied: String?
    let decision: Decision?
    var waiting: Bool { decision != nil && decision?.nonce != applied }
    var pending: Bool { status == "pending" && !waiting }
}

// A stroke selects the bounding box for a high-resolution second look.
// The original pixels stay on the Mac and all coordinates are relative to the crop.
struct HandwritingReview: View {
    let load: @MainActor () async throws -> [HandwritingRecord]
    let save: @MainActor (HandwritingRecord, [String: Any]) async throws -> Void
    var render: (() -> Void)? = nil
    @Environment(\.dismiss) private var dismiss
    @State private var rows: [HandwritingRecord] = []
    @State private var loading = true
    @State private var error: String?
    @State private var all = false

    private func reload() async {
        do { rows = try await load(); error = nil }
        catch { self.error = error.localizedDescription }
        loading = false
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text("Handwritten solutions").font(.title2.bold())
                Spacer()
                Button("Reload", systemImage: "arrow.clockwise") { Task { await reload() } }
                Button("Done") { dismiss() }
            }
            if let error { Text(error).foregroundStyle(.red) }
            if loading { ProgressView() }
            else if rows.isEmpty {
                ContentUnavailableView("No handwritten solutions", systemImage: "pencil.and.list.clipboard",
                    description: Text("Process a question sheet with its handwritten solutions on the Mac."))
            } else {
                #if os(macOS)
                PadSegmented(selection: $all, items: [
                    .init(value: false, label: "Needs review (\(rows.filter(\.pending).count))", icon: nil, help: "Needs review"),
                    .init(value: true, label: "All (\(rows.count))", icon: nil, help: "All solutions")
                ]).accessibilityLabel("Review")
                #else
                Picker("Review", selection: $all) {
                    Text("Needs review (\(rows.filter(\.pending).count))").tag(false)
                    Text("All (\(rows.count))").tag(true)
                }.pickerStyle(.segmented)
                #endif
                if rows.contains(where: \.waiting) {
                    Text("Changes saved. Render on the Mac to update study pages and grading.").foregroundStyle(.secondary)
                    if let render { Button("Render reviewed weeks") { dismiss(); render() }.buttonStyle(.reviewPrimary) }
                }
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 20) {
                        if !all && !rows.contains(where: \.pending) { Text("No uncertain readings left.").foregroundStyle(.secondary) }
                        ForEach(rows.filter { all || $0.pending }) { row in
                            HandwritingCard(row: row) { change in
                                try await save(row, change)
                                await reload()
                            }.id(row.stamp+row.id)
                            Divider()
                        }
                    }
                }
            }
        }.padding(22).task { await reload() }
        #if os(macOS)
        .frame(minWidth: 620, idealWidth: 750, minHeight: 500, idealHeight: 720)
        #endif
    }
}

private struct HandwritingCard: View {
    let row: HandwritingRecord
    let save: @MainActor ([String: Any]) async throws -> Void
    @State private var target = ""
    @State private var text = ""
    @State private var busy = false
    @State private var error: String?
    @State private var selection: CGRect?
    @State private var marking = false
    @State private var selectedStep: Int?
    @State private var didLoad = false

    private func submit(_ action: String) {
        var d: [String:Any] = ["id": row.id, "nonce": UUID().uuidString, "action": action]
        if action == "approve" { d["target"] = target; d["text"] = text }
        if action == "reread", let r = selection {
            d["rect"] = [r.minX,r.minY,r.maxX,r.maxY].map { Double($0) }
        }
        busy = true
        Task {
            defer { busy = false }
            do { try await save(d) }
            catch { self.error = error.localizedDescription }
        }
    }
    @ViewBuilder private func formula(_ value: String) -> some View {
        #if os(macOS)
        MacRichTextView(markdown: value)
        #else
        RichText(markdown: value)
        #endif
    }
    private var source: Image? {
        guard let data = Data(base64Encoded: row.image) else { return nil }
        #if os(macOS)
        return NSImage(data: data).map { Image(nsImage: $0) }
        #else
        return UIImage(data: data).map { Image(uiImage: $0) }
        #endif
    }
    private func detail(_ rect: CGRect) -> Image? {
        guard let data = Data(base64Encoded: row.image),
              let src = CGImageSourceCreateWithData(data as CFData, nil),
              let image = CGImageSourceCreateImageAtIndex(src, 0, nil) else { return nil }
        let pixels = rect.applying(CGAffineTransform(scaleX: CGFloat(image.width), y: CGFloat(image.height)))
        guard let crop = image.cropping(to: pixels.insetBy(dx: -10, dy: -10).integral) else { return nil }
        return Image(decorative: crop, scale: 1)
    }
    private func use(_ choice: String, at i: Int, in steps: [HandwritingRecord.Step]) {
        var lines = text.components(separatedBy: "\n\n")
        let index = steps.prefix(i).filter { !$0.tex.isEmpty }.count
        let options = [steps[i].tex] + steps[i].choices
        guard lines.indices.contains(index), options.contains(where: { lines[index] == "\\(\($0)\\)" }) else {
            error = "This line was edited. Change it in the solution editor to keep your edits."
            return
        }
        lines[index] = "\\(\(choice)\\)"
        text = lines.joined(separator: "\n\n")
        error = nil
    }
    @ViewBuilder private func stepReview(_ steps: [HandwritingRecord.Step]) -> some View {
        Text("\(steps.count) steps · \(steps.filter { $0.status != "confirmed" }.count) to check").font(.subheadline)
        if row.partial == true { Text("Only agreed steps and the answer are used for grading.").font(.caption) }
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 150))], alignment: .leading) {
            ForEach(steps.indices, id: \.self) { i in
                Button("Step \(i+1) · \(steps[i].status)") {
                    selectedStep = i
                    selection = steps[i].focus
                    marking = false
                }
                #if os(macOS)
                .buttonStyle(.pad(.secondary, small: true))
                #else
                .buttonStyle(.bordered).tint(steps[i].status == "confirmed" ? Color.accentColor : .orange)
                #endif
            }
        }
        if let i = selectedStep, steps.indices.contains(i) {
            let step = steps[i]
            if let selection, let image = detail(selection) {
                image.resizable().scaledToFit().frame(maxHeight: 135)
            }
            Text("Step \(i+1) · Algebra check \(step.check ?? "unknown")").font(.caption)
            if step.signSuggestion == true {
                Text("The second sign passes the algebra check. Confirm it against the handwritten correction.").font(.caption)
            }
            ForEach(step.choices.indices, id: \.self) { j in
                HStack {
                    let label = step.symbols.flatMap { $0.indices.contains(j) ? $0[j] : nil }
                    Button("Use \(label ?? "option \(j+1)")") { use(step.choices[j], at: i, in: steps) }
                    formula("\\(\(step.choices[j])\\)")
                }
            }
            if step.tex.isEmpty { Text("Check for missing working here. Add it in the editor or reread the selection.") }
        }
    }
    private func overlay(_ size: CGSize) -> some View {
        ZStack(alignment: .topLeading) {
            Color.clear
            if let r = selection {
                RoundedRectangle(cornerRadius: 7).stroke(Color.accentColor,lineWidth: 3)
                    .frame(width: r.width*size.width, height: r.height*size.height)
                    .offset(x:r.minX*size.width, y:r.minY*size.height)
            }
        }.contentShape(Rectangle()).gesture(DragGesture(minimumDistance: 0).onChanged { value in
            guard size.width > 0, size.height > 0 else { return }
            let x = min(0.98,max(0,value.location.x/size.width-0.01))
            let y = min(0.96,max(0,value.location.y/size.height-0.02))
            let point = CGRect(x:x,y:y,width:0.02,height:0.04)
            selection = selection?.union(point) ?? point
        }).allowsHitTesting(marking)
    }
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Week \(row.week) · \(row.file) · p. \(row.page)\(row.endPage.map { "–\($0)" } ?? "")").font(.headline)
            Text("\(row.waiting ? "Awaiting render" : row.status.capitalized) · Answer check \(row.check)").foregroundStyle(.secondary)
            if !row.reason.isEmpty { Text(row.reason) }
            if let source {
                source.resizable().scaledToFit().overlay { GeometryReader { proxy in overlay(proxy.size) } }
                    .accessibilityLabel("Handwritten working")
            }
            HStack {
                Toggle("Mark a detail", isOn: $marking)
                    #if os(iOS)
                    .toggleStyle(.button)
                    #endif
                if marking { Text("Circle the area to read again.").font(.caption) }
                if selection != nil { Button("Clear") { selection = nil } }
            }
            if let steps = row.steps, !steps.isEmpty { stepReview(steps) }
            #if os(macOS)
            PadSelect(selection: $target, options: [("", "Choose question")] + row.questions.enumerated().map { i, q in
                (q.id, "Page \(q.page) · \(i+1) · \(q.quote.prefix(72))")
            }, title: "Link to question", expands: true, menuWidth: 380)
            #else
            Picker("Link to question", selection: $target) {
                Text("Choose question").tag("")
                ForEach(Array(row.questions.enumerated()), id:\.element.id) { i,q in
                    Text("Page \(q.page) · \(i+1) · \(q.quote.prefix(72))").tag(q.id)
                }
            }
            #endif
            if let question = row.questions.first(where: { $0.id == target }) { formula(question.quote) }
            if let draft = row.draft { Button("Restore steps") { text = draft } }
            HStack {
                ForEach(row.choices.indices,id:\.self) { i in Button("Reading \(i+1)") { text = row.choices[i] } }
            }
            #if os(macOS)
            PadTextArea(placeholder: "Edit solution", text: $text, minHeight: 85, font: .system(.body, design: .monospaced))
                .accessibilityLabel("Edit solution")
            #else
            TextEditor(text:$text).font(.system(.body,design:.monospaced)).frame(minHeight:85)
                .overlay(RoundedRectangle(cornerRadius:6).stroke(.secondary.opacity(0.35))).accessibilityLabel("Edit solution")
            #endif
            if !text.isEmpty { formula(text) }
            if let error { Text(error).foregroundStyle(.red) }
            HStack {
                Button("Approve solution") { submit("approve") }.buttonStyle(.reviewPrimary)
                    .disabled(text.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty || text.utf16.count>4000 || target.isEmpty)
                Button(selection == nil ? "Read again" : "Reread selection") { submit("reread") }
                Button("Keep image only") { submit("image") }
                if busy { ProgressView() }
            }.disabled(busy)
        }.onAppear {
            guard !didLoad else { return }
            target = row.decision?.target ?? row.target ?? ""
            text = row.decision?.text ?? row.draft ?? row.text ?? row.choices.first ?? ""
            didLoad = true
        }
    }
}
