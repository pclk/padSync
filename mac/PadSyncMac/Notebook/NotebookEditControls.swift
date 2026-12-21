import PadModel
import SwiftUI

struct NotebookEditControls: View {
    @Bindable var editor: MacNotebookEditor

    var body: some View {
        ZStack {
            if editor.processing {
                bar {
                    ProgressView().controlSize(.small)
                    Text("Preparing image…")
                }
            } else if editor.crop != nil {
                bar {
                    Button("Reset") { editor.beginCrop() }
                    Button("Cancel") { editor.setCrop(nil) }
                    Button("Apply Crop") { editor.applyCrop() }.buttonStyle(.borderedProminent)
                }
            } else if let item = editor.selection {
                bar {
                    if item.image != nil {
                        Button { editor.beginCrop() } label: { Label("Crop", systemImage: "crop") }
                            .help("Crop image (Return)")
                    } else {
                        Button { editor.editText() } label: { Label("Edit", systemImage: "pencil") }
                            .help("Edit text (Return)")
                    }
                    Button { editor.copy() } label: { Image(systemName: "doc.on.doc") }.help("Copy (⌘C)")
                    Button { editor.duplicate() } label: { Image(systemName: "plus.square.on.square") }.help("Duplicate")
                    Button { editor.deleteSelection() } label: { Image(systemName: "trash") }.help("Delete")
                    Divider().frame(height: 16)
                    Button("Done") { editor.select(nil) }.help("Deselect (Esc)")
                }
            }
        }
        .padding(.bottom, 14)
        .sheet(item: $editor.draft, onDismiss: {
            editor.error = nil
            editor.column?.window?.makeFirstResponder(editor.column)
        }) { draft in
            NotebookTextSheet(editor: editor, draft: draft)
        }
        .alert("Notebook edit", isPresented: Binding(
            get: { editor.error != nil && editor.draft == nil },
            set: { if !$0 { editor.error = nil } }
        )) {
            Button("OK") { editor.error = nil }
        } message: { Text(editor.error ?? "") }
    }

    private func bar<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 8, content: content)
            .buttonStyle(.borderless)
            .controlSize(.small)
            .padding(.horizontal, 14).padding(.vertical, 9)
            .background(Pad.surface, in: Capsule())
            .overlay(Capsule().strokeBorder(Pad.cardBorder))
            .shadow(color: Pad.shadow, radius: 5, y: 2)
    }
}

private struct NotebookTextSheet: View {
    let editor: MacNotebookEditor
    let draft: MacNotebookEditor.Draft
    @State private var text: String
    @State private var size: Double
    @FocusState private var focused: Bool

    init(editor: MacNotebookEditor, draft: MacNotebookEditor.Draft) {
        self.editor = editor
        self.draft = draft
        _text = State(initialValue: draft.original.data["text"]?.string ?? "")
        _size = State(initialValue: draft.original.data["fontSize"]?.double ?? 20)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack {
                Text(draft.original.hlc.isEmpty ? "Add text box" : "Edit text").font(.headline)
                Spacer()
                Stepper("Size \(Int(size))", value: $size, in: 8...96)
                    .monospacedDigit().fixedSize()
            }
            TextEditor(text: $text)
                .font(.system(size: min(32, max(12, size))))
                .focused($focused)
                .padding(6)
                .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(Pad.cardBorder))
            if let error = editor.error { Text(error).foregroundStyle(.red) }
            HStack {
                Spacer()
                Button("Cancel") { editor.draft = nil }.keyboardShortcut(.cancelAction)
                Button("Save") { editor.finishText(draft.original, text: text, size: size) }
                    .keyboardShortcut(.return, modifiers: .command)
                    .buttonStyle(.borderedProminent)
                    .disabled(text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
        }
        .padding(20)
        .frame(width: 480, height: 330)
        .onAppear { focused = true }
    }
}
