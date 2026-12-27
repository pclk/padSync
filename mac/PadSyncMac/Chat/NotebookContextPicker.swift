import SwiftUI
import PadModel
import PDFKit

/// What goes with the message, in the composer. A narrow column drops the icon first, then takes the short name.
struct ContextChip: View {
    let name: String
    var short: String?
    let icon: String

    var body: some View {
        ViewThatFits(in: .horizontal) {
            row(name, withIcon: true)
            row(name, withIcon: false)
            row(short ?? name, withIcon: false).fixedSize()
        }
        .font(Pad.font(12, .medium)).foregroundStyle(Pad.textBody)
        .padding(.horizontal, 10).padding(.vertical, 7)
        .background(Pad.slate100, in: Capsule())
    }

    private func row(_ name: String, withIcon: Bool) -> some View {
        HStack(spacing: 5) {
            if withIcon { Image(systemName: icon) }
            Text(name).lineLimit(1)
            Image(systemName: "chevron.down").font(Pad.font(9, .semibold))
        }
    }
}

struct NotebookContextPicker: View {
    @Bindable var book: MacNotebookModel
    @Bindable var chat: MacChatModel
    @State private var open = false
    @State private var preview: MacChatModel.Attachment?
    @State private var error: String?
    @State private var preparing = false
    @State private var selection: TextSelection?
    typealias Scope = MacChatModel.ContextScope

    private var label: String {
        switch chat.contextScope {
        case .picked: "\(book.contextOptions.picked.count) picked"
        case .selection:
            if let page = book.sections.first(where: { $0.id == book.contextOptions.selectionPage }) {
                "Selection · p. \(page.index + 1)"
            } else { "Selection" }
        case .screen: book.iPadScreen == nil ? "Mac screen" : "iPad screen"
        case .activePage: book.sections.first(where: { $0.id == book.contextFocus }).map { "Page \($0.index + 1)" } ?? "This page"
        default: chat.contextScope.chip
        }
    }

    /// A scope's short name: in the picker's first row, and on the chip where the column has no room for the whole one.
    private func short(_ scope: Scope) -> String {
        switch scope {
        case .activePage: "Page"
        case .above: "+ Above"
        case .below: "+ Below"
        case .screen: book.iPadScreen == nil ? "Screen" : "iPad"
        case .wholeNotebook: "Notebook"
        default: scope.chip
        }
    }

    var body: some View {
        Button { open.toggle() } label: {
            // "Page 3" and "2 picked" are as short as they get.
            ContextChip(name: label, short: [.activePage, .picked].contains(chat.contextScope) ? nil : short(chat.contextScope),
                        icon: chat.contextScope == .screen ? "rectangle.inset.filled" : "doc.text")
        }
        .buttonStyle(.plain).help("Send with your message · " + label).accessibilityLabel(label)
        .popover(isPresented: $open, arrowEdge: .top) {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    HStack {
                        Text("Send with your message").font(Pad.baseMedium)
                        Spacer()
                        Button("Done") { open = false }.buttonStyle(.pad(.primary, small: true))
                    }
                    HStack(spacing: 3) {
                        ForEach([Scope.activePage, .above, .below, .screen]) { scope in
                            Button { choose(scope) } label: {
                                Text(short(scope)).frame(maxWidth: .infinity).padding(.vertical, 6)
                                    .background(chat.contextScope == scope ? Pad.surface : .clear, in: Capsule())
                            }.buttonStyle(.plain)
                        }
                    }.padding(3).background(Pad.slate100, in: Capsule())
                    VStack(spacing: 2) {
                        row(.selection, "lasso")
                        row(.picked, "square.stack")
                        row(.wholeNotebook, "book")
                        row(.none, "bubble.left")
                    }
                    if chat.contextScope == .picked { pages }
                    if chat.contextScope == .selection { selectionPanel }
                    if chat.contextScope == .screen {
                        Text("Only the visible area on the \(book.iPadScreen == nil ? "Mac" : "iPad"), including zoom.").foregroundStyle(Pad.textMuted)
                    }
                    if chat.contextScope != .none {
                        Divider()
                        if chat.contextScope != .selection && chat.contextScope != .screen {
                            Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 8) {
                                GridRow {
                                    Toggle("Pages with ink", isOn: $book.contextOptions.renders)
                                    Toggle("Typed notes", isOn: $book.contextOptions.notes)
                                }
                                GridRow {
                                    Toggle("Hidden solutions", isOn: $book.contextOptions.solutions)
                                    Toggle("Image files", isOn: $book.contextOptions.images)
                                }
                            }
                            Toggle("Changed in the last 24 hours", isOn: $book.contextOptions.recent)
                        }
                        Toggle("Let AI edit a copy", isOn: $book.contextOptions.edits)
                        Button(preparing ? "Preparing…" : "Preview attachments") {
                            Task { await prepare() }
                        }.disabled(preparing)
                        if let error { Text(error).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true) }
                    }
                }
                .font(Pad.sm).padding(16)
            }
            .frame(width: 374, height: pickerHeight).padControls()
            .padSheet(isPresented: Binding(get: { preview != nil }, set: { if !$0 { preview = nil } })) {
                if let preview { AttachmentPreview(bundle: preview) }
            }
        }
        .background {
            ForEach(Array([Scope.activePage, .above, .below, .screen].enumerated()), id: \.offset) { i, scope in
                Button(scope.rawValue) { choose(scope) }.keyboardShortcut(KeyEquivalent(Character(String(i + 1))), modifiers: .option)
            }.opacity(0).allowsHitTesting(false).accessibilityHidden(true)
        }
    }

    private var pickerHeight: CGFloat {
        switch chat.contextScope {
        case .none: 260
        case .screen: 350
        case .picked, .selection: 560
        default: 430
        }
    }

    private func choose(_ scope: Scope) {
        error = nil
        if scope == .selection, book.contextOptions.selectionPage != book.contextFocus {
            book.contextOptions.clearRestoredInk()
            book.contextOptions.selectionPage = book.contextFocus
            book.contextOptions.highlighted = ""
            book.contextOptions.lasso = []
            selection = nil
        }
        chat.contextScope = scope
    }

    private func row(_ scope: Scope, _ icon: String) -> some View {
        Button { choose(scope) } label: {
            HStack(spacing: 10) {
                Image(systemName: icon).frame(width: 18).foregroundStyle(Pad.textMuted)
                Text(scope.chip)
                Spacer()
                if chat.contextScope == scope { Image(systemName: "checkmark").foregroundStyle(Pad.accent) }
            }
            .padding(8).background(chat.contextScope == scope ? Pad.slate100 : .clear, in: RoundedRectangle(cornerRadius: 9))
            .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }

    private var pages: some View {
        VStack(alignment: .leading) {
            HStack {
                Button("All") { book.contextOptions.picked = Set(book.sections.map(\.id)) }
                Button("None") { book.contextOptions.picked = [] }
                Button("Current") { book.contextOptions.picked = Set([book.contextFocus].compactMap { $0 }) }
                Spacer()
                Text("\(book.contextOptions.picked.count) of \(book.sections.count)").foregroundStyle(Pad.textMuted)
            }
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 6) {
                    ForEach(book.sections) { page in
                        Toggle(isOn: Binding(get: { book.contextOptions.picked.contains(page.id) }, set: {
                            if $0 { book.contextOptions.picked.insert(page.id) } else { book.contextOptions.picked.remove(page.id) }
                        })) { Text("\(page.index + 1)   \(page.title)").lineLimit(1) }
                    }
                }
            }.frame(height: 112)
        }
    }

    @ViewBuilder private var selectionPanel: some View {
        if let page = book.sections.first(where: { $0.id == book.contextOptions.selectionPage }) {
            let text = page.selectableText
            Text("Page \(page.index + 1) · Highlight text or draw around ink").foregroundStyle(Pad.textMuted)
            if !text.isEmpty {
                TextEditor(text: .constant(text), selection: $selection).padInput().frame(height: 80)
                    .onChange(of: text) { _, _ in
                        selection = nil
                        book.contextOptions.highlighted = ""
                    }
                    .onChange(of: selection) { _, value in
                        if case .selection(let range) = value?.indices {
                            if !range.isEmpty { book.contextOptions.clearRestoredInk() }
                            book.contextOptions.highlighted = String(text[range])
                        } else { book.contextOptions.highlighted = "" }
                    }
            }
            if !page.strokes.isEmpty {
                let scale = min(312 / page.width, 215 / page.height)
                Canvas { context, _ in
                    context.scaleBy(x: scale, y: scale)
                    context.withCGContext { QuartzRenderer.drawCompiledStrokes(page.compiledStrokes, in: $0) }
                    var path = Path()
                    if let box = book.contextOptions.restoredBox { path.addRect(box) }
                    path.addLines(book.contextOptions.lasso)
                    path.closeSubpath()
                    context.fill(path, with: .color(Pad.accent.opacity(0.1)))
                    context.stroke(path, with: .color(Pad.accent), lineWidth: 1 / scale)
                }
                .frame(width: page.width * scale, height: page.height * scale)
                .background(.white).contentShape(Rectangle())
                .gesture(DragGesture(minimumDistance: 0).onChanged { point in
                    book.contextOptions.clearRestoredInk()
                    if point.translation == .zero { book.contextOptions.lasso = [] }
                    book.contextOptions.lasso.append(CGPoint(x: point.location.x / scale, y: point.location.y / scale))
                })
            }
            if text.isEmpty && page.strokes.isEmpty { Text("No selectable text or ink on this page.") }
            Button("Clear selection") {
                selection = nil
                book.contextOptions.clearRestoredInk()
                book.contextOptions.highlighted = ""
                book.contextOptions.lasso = []
            }
        }
    }

    private func prepare() async {
        preparing = true
        defer { preparing = false }
        error = nil
        do {
            var bundle = try await book.buildChatContext(scope: chat.contextScope)
            bundle.files += chat.attachments
            _ = try bundle.metadata()
            preview = bundle
        } catch { self.error = error.localizedDescription }
    }
}

private struct AttachmentPreview: View {
    let bundle: MacChatModel.Attachment
    @Environment(\.dismiss) private var dismiss
    var body: some View {
        VStack {
            HStack {
                Text(bundle.label).font(.headline)
                Spacer()
                if let tokens = bundle.tokens { Text("~\(tokens) tokens").foregroundStyle(.secondary) }
                Text(ByteCountFormatter.string(fromByteCount: Int64(bundle.bytes), countStyle: .file))
                Button("Done") { dismiss() }
            }
            ScrollView {
                VStack(alignment: .leading) {
                    ForEach(bundle.files.indices, id: \.self) { i in
                        let file = bundle.files[i]
                        Text(file["path"]?.string ?? "").font(.headline)
                        if let text = file["text"]?.string {
                            Text(text).textSelection(.enabled)
                        } else if let encoded = file["base64"]?.string, let data = Data(base64Encoded: encoded) {
                            if file["mime"]?.string == "application/pdf" {
                                ContextPDF(data: data).frame(height: 360)
                            } else if let image = NSImage(data: data) {
                                Image(nsImage: image).resizable().scaledToFit()
                            }
                        }
                    }
                }
            }
        }.padding().frame(width: 510, height: 510)
    }
}

private struct ContextPDF: NSViewRepresentable {
    let data: Data
    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.document = PDFDocument(data: data)
        view.autoScales = true
        return view
    }
    func updateNSView(_ view: PDFView, context: Context) {}
}
