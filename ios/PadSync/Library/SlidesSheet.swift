import PadModel
import SwiftUI

/// PDFs about to be notebooks, waiting for how their slides go on the page.
struct SlidesRequest: Identifiable {
    let id = UUID()
    /// What the notebooks will be called, unless one is given another name.
    var titles: [String]
    /// The first PDF, when it's on this device.
    var preview: URL?
    var make: @MainActor (SlidesChoice, _ title: String?) -> Void
}

/// Asks once for everything being imported: slides on the left half of each page, with the right to write
/// on, or as wide as the page. The last choice is the next default; Page → Paper changes it later.
struct SlidesSheet: View {
    let request: SlidesRequest
    @Environment(\.dismiss) private var dismiss
    @State private var title: String
    @State private var half: Bool?
    @State private var paper: String
    @State private var picture = SlidePicture()

    init(request: SlidesRequest) {
        self.request = request
        let last = SlidesChoice.last ?? SlidesChoice()
        _title = State(initialValue: request.titles.count == 1 ? request.titles[0] : "")
        _half = State(initialValue: last.half)
        _paper = State(initialValue: last.paper)
    }

    var body: some View {
        NavigationStack {
            Form {
                if request.titles.count == 1 {
                    Section { TextField("Title", text: $title).font(.title3) }
                }
                Section("Slides") {
                    SlideTiles(half: $half, picture: picture, paper: .object(["template": .string(paper)]))
                }
                Section {
                    Picker("Paper around the slide", selection: $paper) {
                        ForEach(SlidesChoice.papers, id: \.id) { Text($0.label).tag($0.id) }
                    }
                    .pickerStyle(.segmented)
                    .disabled(half == false)
                } header: { Text("Paper around the slide") } footer: {
                    Text("Each slide gets its own page. You can change this later in Page → Paper.")
                }
            }
            .scrollContentBackground(.hidden)
            .background(Color.chrome)
            .navigationTitle(request.titles.count == 1 ? "New notebook" : "\(request.titles.count) new notebooks")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Create") {
                        let choice = SlidesChoice(half: half ?? true, paper: paper), name = title.trimmingCharacters(in: .whitespacesAndNewlines)
                        SlidesChoice.last = choice
                        dismiss()
                        request.make(choice, name.isEmpty ? nil : name)
                    }
                    .bold().accessibilityIdentifier("slides-create")
                }
            }
        }
        .tint(Color.brand)
        .task { if let url = request.preview, let first = await SlidePicture.first(of: url) { picture = first } }
    }
}
