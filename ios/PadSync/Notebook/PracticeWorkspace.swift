import PencilKit
import SwiftUI

/// The original stays on the page. This workspace temporarily occupies its
/// block, with one canvas per attempt and a stationary version strip.
struct PracticeWorkspace: View {
    let model: QuestionPractice
    let column: CGFloat
    let tool: ToolState
    let close: () -> Void
    @State private var inkError: String?

    var body: some View {
        HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 10) {
                versions
                Divider()
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        if let check = model.check {
                            practiceCheck(check)
                        } else if model.picking {
                            steps
                        } else {
                            problem
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                .scrollBounceBehavior(.basedOnSize)
                .id(model.check?.id ?? (model.picking ? "steps" : model.current))
                feedback
                if !model.isOriginal && model.check == nil && !model.picking {
                    HStack {
                        Button(action: model.tryAgain) {
                            Label(model.retrying ? "Earlier work" : "Try again", systemImage: model.retrying ? "eye" : "arrow.counterclockwise")
                        }
                        Spacer()
                        Button(role: .destructive, action: model.deleteVersion) {
                            Label("Delete version", systemImage: "trash")
                        }
                        .disabled(model.working || model.book.pending != nil)
                    }.buttonStyle(.borderless).frame(minHeight: 48)
                }
            }
            .padding(.horizontal, 24).padding(.vertical, 12).frame(width: column)
            Divider()
            ZStack(alignment: .topLeading) {
                Canvas { ctx, size in
                    var dots = Path()
                    for x in stride(from: 12.0, to: size.width, by: 24) {
                        for y in stride(from: 12.0, to: size.height, by: 24) {
                            dots.addEllipse(in: CGRect(x: x, y: y, width: 2, height: 2))
                        }
                    }
                    ctx.fill(dots, with: .color(.secondary.opacity(0.32)))
                }
                Text(model.isOriginal ? "Try again" : "Version \(model.version.label)")
                    .font(.system(size: 16, weight: .medium)).foregroundStyle(.secondary).padding(14)
                let owner = model.current
                PracticePad(database: model.database, key: model.padKey, tool: tool, canWrite: {
                    owner == "original" || model.book.versions.contains { $0.id == owner }
                }) { inkError = $0 }
                    .id(model.padKey)
                if let inkError { Text(inkError).foregroundStyle(.red).padding().background(.background) }
            }
        }
        .font(.system(size: 20))
        .tint(Color(red: 0.28, green: 0.33, blue: 0.83))
        .controlSize(.large)
        .background(.white)
        .overlay(alignment: .top) { Divider() }
        .overlay(alignment: .bottom) { Divider() }
        .environment(\.colorScheme, .light)
    }

    private var versions: some View {
        HStack(spacing: 8) {
            Button("Original", action: close).accessibilityHint("Return to your lesson and handwriting")
            ScrollViewReader { scroll in
                ScrollView(.horizontal) {
                    HStack(spacing: 4) {
                        Button { model.select("original") } label: {
                            Image(systemName: "arrow.counterclockwise").frame(minWidth: 32, minHeight: 32)
                        }
                        .id("original")
                        .tint(model.isOriginal ? Color.indigo : Color.secondary)
                        .accessibilityLabel("Retry original question")
                        ForEach(model.book.versions) { v in
                            Button { model.select(v.id) } label: {
                                Text(v.label).frame(minWidth: 32, minHeight: 32)
                            }
                            .id(v.id)
                            .tint(v.id == model.current ? Color.indigo : Color.secondary)
                            .accessibilityLabel("Version \(v.label)")
                            .accessibilityAddTraits(v.id == model.current ? .isSelected : [])
                        }
                    }
                }
                .onChange(of: model.current, initial: true) { _, id in scroll.scrollTo(id, anchor: .center) }
            }
            Button { model.generate() } label: { Label("New", systemImage: "plus").fixedSize() }
                .buttonStyle(.borderedProminent).disabled(model.working || model.book.pending != nil)
        }
        .buttonStyle(.bordered)
        .frame(height: 60)
    }

    private var problem: some View {
        VStack(alignment: .leading, spacing: 12) {
            RichText(markdown: model.version.question, fontSize: 21)
            Button(action: model.showAnswer) {
                HStack {
                    Text("Answer")
                    Spacer()
                    Image(systemName: model.revealed ? "chevron.up" : "chevron.down")
                }
            }.buttonStyle(.bordered)
            if model.revealed {
                RichText(markdown: model.version.answer, fontSize: 20)
                Button("Test a step", action: model.chooseStep).buttonStyle(.bordered)
            }
        }
    }

    private var steps: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button { model.chooseStep() } label: { Label("Answer", systemImage: "chevron.left") }
            Text("Tap the part you want to practise.").foregroundStyle(.secondary)
            let parts = PracticeSource.steps(model.version.answer)
            AnswerPhrases {
                ForEach(Array((parts.isEmpty ? [model.version.answer] : parts).enumerated()), id: \.offset) { _, part in
                    Button { model.test(part) } label: {
                        HStack {
                            InlineText(fontSize: 20).text(part).multilineTextAlignment(.leading)
                            if model.version.checks.contains(where: { $0.step == part }) {
                                Image(systemName: "checkmark.circle").accessibilityLabel("Question saved")
                            }
                        }
                    }.buttonStyle(.bordered).disabled(model.working)
                }
            }
        }
    }

    private func practiceCheck(_ check: QuestionPractice.Check) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Button { model.chooseStep() } label: { Label("Steps", systemImage: "chevron.left") }
                Spacer()
                Button("Replace") { model.test(check.step, replace: true) }
                Button(role: .destructive, action: model.deleteCheck) { Image(systemName: "trash") }
                    .accessibilityLabel("Delete step question")
            }.buttonStyle(.bordered).disabled(model.working)
            InlineText(fontSize: 18).text(check.step).foregroundStyle(.secondary)
            RichText(markdown: check.question, fontSize: 21)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 145))]) {
                ForEach(check.choices.indices, id: \.self) { i in
                    Button { model.pick(i) } label: {
                        HStack {
                            InlineText(fontSize: 20).text(check.choices[i])
                            if model.choice == i { Image(systemName: i == check.correct ? "checkmark" : "xmark") }
                        }.frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .tint(model.choice == i ? (i == check.correct ? Color.green : Color.red) : Color.indigo)
                }
            }
            if let choice = model.choice {
                if choice == check.correct {
                    Text("Correct").foregroundStyle(.green)
                    RichText(markdown: check.explanation, fontSize: 19)
                } else {
                    Text("Try another answer.").foregroundStyle(.secondary)
                }
            }
        }
    }

    @ViewBuilder private var feedback: some View {
        if model.working {
            HStack {
                ProgressView()
                Text("Waiting for the Mac…")
                Spacer()
                Button("Stop", action: model.stop)
            }
        } else if let error = model.failure {
            HStack {
                Text(error).lineLimit(2).font(.system(size: 17))
                Spacer()
                Button("Retry", action: model.retryJob).disabled(!model.canRetry)
                Button("Dismiss", action: model.stop)
            }
        } else if let message = model.undoText {
            HStack {
                Text(message)
                Spacer()
                Button("Undo", action: model.undo)
            }.padding(.horizontal, 14).frame(minHeight: 48).background(.indigo.opacity(0.09), in: .rect(cornerRadius: 10))
        }
    }
}

private struct AnswerPhrases: Layout {
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        positions(subviews, width: proposal.width ?? 600, at: nil)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        _ = positions(subviews, width: bounds.width, at: bounds.origin)
    }

    private func positions(_ views: Subviews, width: CGFloat, at origin: CGPoint?) -> CGSize {
        var x: CGFloat = 0, y: CGFloat = 0, bottom: CGFloat = 0
        for view in views {
            let size = view.sizeThatFits(.init(width: width, height: nil))
            if x > 0 && x + size.width > width { x = 0; y = bottom + 8 }
            if let origin {
                view.place(at: CGPoint(x: origin.x + x, y: origin.y + y), anchor: .topLeading, proposal: .init(size))
            }
            x += size.width + 8
            bottom = max(bottom, y + size.height)
        }
        return CGSize(width: width, height: bottom)
    }
}

/// The delegate holds an immutable key. A delayed PencilKit callback can only
/// write to the drawing that emitted it, even after another tab was selected.
struct PracticePad: UIViewRepresentable {
    let database: AppDatabase
    let key: String
    let tool: ToolState
    let canWrite: () -> Bool
    let error: (String?) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(database: database, key: key, canWrite: canWrite, error: error) }

    func makeUIView(context: Context) -> QuietCanvasView {
        let canvas = QuietCanvasView()
        canvas.backgroundColor = .clear
        canvas.isOpaque = false
        canvas.isScrollEnabled = false
        canvas.scrollsToTop = false
        canvas.drawingPolicy = Tools.drawingPolicy
        context.coordinator.load(canvas)
        return canvas
    }

    func updateUIView(_ canvas: QuietCanvasView, context: Context) {
        let pen = Tools.canvasTool(for: tool)
        if let pen { canvas.tool = pen }
        canvas.drawingGestureRecognizer.isEnabled = pen != nil && canvas.delegate != nil
    }

    static func dismantleUIView(_ canvas: QuietCanvasView, coordinator: Coordinator) {
        if canvas.delegate != nil { coordinator.save(canvas) }
        canvas.delegate = nil
    }

    @MainActor final class Coordinator: NSObject, PKCanvasViewDelegate {
        let database: AppDatabase
        let key: String
        let canWrite: () -> Bool
        let error: (String?) -> Void
        private var previous: Data?

        init(database: AppDatabase, key: String, canWrite: @escaping () -> Bool = { true }, error: @escaping (String?) -> Void) {
            self.database = database
            self.key = key
            self.canWrite = canWrite
            self.error = error
        }

        func load(_ canvas: PKCanvasView) {
            do {
                let key = key
                if let value = try database.writer.read({ try AppDatabase.meta($0, key) }) {
                    guard let data = Data(base64Encoded: value.string ?? "") else { throw CocoaError(.fileReadCorruptFile) }
                    canvas.drawing = try PKDrawing(data: data)
                    previous = data
                }
                canvas.delegate = self
            } catch {
                Task { self.error("Couldn’t read this drawing. Reopen the question.") }
            }
        }

        func canvasViewDrawingDidChange(_ canvasView: PKCanvasView) { save(canvasView) }

        func save(_ canvas: PKCanvasView) {
            guard canWrite() else { return }
            if previous == nil && canvas.drawing.strokes.isEmpty { return }
            let data = canvas.drawing.dataRepresentation()
            guard previous != data else { return }
            do {
                let key = key
                try database.writer.write { try AppDatabase.setMeta($0, key, .string(data.base64EncodedString())) }
                previous = data
            } catch {
                self.error("Couldn’t save this drawing on the iPad.")
            }
        }
    }
}
