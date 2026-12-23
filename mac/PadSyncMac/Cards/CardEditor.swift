import PadModel
import SwiftUI

/// The same fields for an inline edit and a new card. Bind to a copy of the version the
/// user started editing, so a remote edit cannot become the base of a stale draft.
struct CardEditor: View {
    let model: MacCardsModel
    let notebooks: [LibraryNotebook]
    let card: ReviewCard?
    let defaultDeck: String
    var dismiss: (() -> Void)?
    @State private var base: ReviewCard?
    @State private var deck = ""
    @State private var draft = Draft()
    @State private var saved = Draft()
    @State private var message: String?
    @State private var deleting = false
    @State private var answer = false

    struct Draft: Equatable {
        var front = "", back = "", type = "basic", quote = "", cite = ""
        var suspended = false
        init(_ card: ReviewCard? = nil) {
            if let card {
                front = card.front
                back = card.back
                type = card.type
                quote = card.sourceQuote
                cite = card.data["source"]?["cite"]?.string ?? ""
                suspended = card.suspended
            }
        }
        var valid: Bool {
            !front.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                (type != "cloze" || !Cards.clozeNumbers(front).isEmpty)
        }
        var preview: String {
            guard type == "cloze" else { return front }
            return Remote.promptSnippet(type: type, front: front, n: Cards.clozeNumbers(front).first)
        }
    }

    private func reset(_ row: ReviewCard?) {
        base = row
        draft = Draft(row)
        saved = draft
        message = nil
    }

    private func save() {
        guard !deleting, draft.valid else { return }
        do {
            if let base {
                guard draft != saved else { dismiss?(); return }
                var data = base.data
                data["front"] = .string(draft.front)
                data["back"] = .string(draft.back)
                data["type"] = .string(draft.type)
                data["suspended"] = .bool(draft.suspended)
                if draft.quote != saved.quote || draft.cite != saved.cite {
                    var source = data["source"]?.object ?? [:]
                    source["quote"] = .string(draft.quote)
                    source["cite"] = .string(draft.cite)
                    data["source"] = .object(source)
                    data["sourceQuote"] = nil
                }
                self.base = try model.edit(base, data: data)
            } else {
                guard notebooks.contains(where: { $0.id == deck }) else { return }
                model.selectedID = try model.createCard(notebookId: deck, front: draft.front, back: draft.back,
                    type: draft.type, suspended: draft.suspended, quote: draft.quote, cite: draft.cite)
            }
            saved = draft
            message = nil
            dismiss?()
        } catch { message = error.localizedDescription }
    }

    var body: some View {
        VStack(spacing: 12) {
            HStack {
                Text(card == nil ? "New card" : "Edit card").font(.headline)
                Spacer()
                if let base, dismiss == nil {
                    PadMenu {
                        Button("Delete card", role: .destructive) {
                            do {
                                try model.change(base) { $0.deleted = true }
                                deleting = true
                            } catch { message = error.localizedDescription }
                        }
                    } label: { Image(systemName: "ellipsis") }.buttonStyle(.padIcon).fixedSize().help("More actions")
                }
            }
            if let message {
                PadInlineError(message: message, fixTitle: "Reload") { reset(card) }
            }
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    if card == nil {
                        PadSelect(selection: $deck,
                            options: [("", "Choose a notebook")] + notebooks.map { ($0.id, $0.title) }, title: "Notebook", expands: true)
                    }
                    PadSegmented(selection: $draft.type, items: [
                        .init(value: "basic", label: "Basic", icon: nil, help: "Basic"),
                        .init(value: "cloze", label: "Cloze", icon: nil, help: "Cloze")
                    ]).accessibilityLabel("Type")
                    Text(draft.type == "cloze" ? "Text · use {{c1::answer}}" : "Front").font(Pad.smMedium)
                    PadTextArea(placeholder: "Question", text: $draft.front)
                    Text(draft.type == "cloze" ? "Extra" : "Back").font(Pad.smMedium)
                    PadTextArea(placeholder: "Answer", text: $draft.back)
                    DisclosureGroup("Source and scheduling") {
                        PadTextArea(placeholder: "Source quote", text: $draft.quote, minHeight: 62)
                        PadField(placeholder: "Reference", text: $draft.cite)
                        Toggle("Suspend reviews", isOn: $draft.suspended)
                    }
                    PadSegmented(selection: $answer, items: [
                        .init(value: false, label: "Question", icon: nil, help: "Question"),
                        .init(value: true, label: "Answer", icon: nil, help: "Answer")
                    ]).accessibilityLabel("Preview")
                    MacRichTextView(markdown: answer && draft.type == "cloze"
                        ? Remote.promptSnippet(type: "cloze", front: draft.front, n: nil) : draft.preview, fontSize: 16)
                    if answer { MacRichTextView(markdown: draft.back, fontSize: 15) }
                }.padding(4)
            }
            if let dismiss {
                HStack {
                    Spacer()
                    Button("Cancel", action: dismiss).keyboardShortcut(.cancelAction)
                    Button("Save", action: save).buttonStyle(.padPrimary).keyboardShortcut(.defaultAction)
                        .disabled(!draft.valid || (card == nil && deck.isEmpty))
                }
            } else if !draft.valid { Text("Enter a question and a valid deletion for cloze cards.").font(Pad.xs) }
        }
        .padding(20)
        .frame(width: dismiss == nil ? nil : 500, height: dismiss == nil ? nil : 530)
        .onAppear { deck = defaultDeck; reset(card) }
        .onChange(of: card) { _, next in if saved == draft { reset(next) } }
        .task(id: draft) {
            guard dismiss == nil, draft != saved else { return }
            do { try await Task.sleep(for: .milliseconds(250)) } catch { return }
            save()
        }
        .onDisappear {
            if dismiss == nil && draft != saved && !deleting {
                save()
                if let message { model.changeError = message }
            }
        }
    }
}
