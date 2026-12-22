import SwiftUI

/// The processing preferences and estimate come back together, so the numbers
/// on screen always describe the settings saved for this course.
struct MacProcessingView: View {
    typealias Preset = MaterialsReview.Preset
    let data: MaterialsReview
    let count: Int
    let width: CGFloat
    private var wide: Bool { width >= 1050 }
    let configure: (String, [String: Any]) -> Void

    var body: some View {
        if let preset = data.presets.first(where: { $0.id == data.selected }) {
            let layout = wide ? AnyLayout(HStackLayout(alignment: .top, spacing: 24))
                              : AnyLayout(VStackLayout(alignment: .leading, spacing: 14))
            layout {
                VStack(alignment: .leading, spacing: 12) {
                    comparison
                }.frame(maxWidth: .infinity, alignment: .leading)
                VStack(alignment: .leading, spacing: 12) {
                    if count > 0 { details(preset) }
                    options(preset)
                    if !data.recent.isEmpty { history }
                }
                .frame(maxWidth: wide ? min(480, width * 0.34) : .infinity, alignment: .leading)
            }
            .font(Pad.sm).padding(16).padCard()
        }
    }

    private var comparison: some View {
        Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 8) {
            GridRow {
                Text("Processing preset").frame(maxWidth: .infinity, alignment: .leading)
                if count > 0 {
                    Text("Input").frame(maxWidth: .infinity, alignment: .leading)
                    Text("Output").frame(maxWidth: .infinity, alignment: .leading)
                    Text("Thinking").frame(maxWidth: .infinity, alignment: .leading)
                    Text("API cost").frame(maxWidth: .infinity, alignment: .leading)
                }
            }.font(Pad.xs).foregroundStyle(Pad.textMuted)
            ForEach(data.presets) { preset in
                let selected = preset.id == data.selected
                let estimate = preset.estimate
                GridRow {
                    Button {
                        if !selected { configure(preset.id, [:]) }
                    } label: {
                        HStack(spacing: 8) {
                            Image(systemName: selected ? "largecircle.fill.circle" : "circle")
                            VStack(alignment: .leading, spacing: 2) {
                                Text(preset.label + (preset.custom ? " · Custom" : "")).font(Pad.smMedium)
                                Text(!preset.commentary ? "Cited passages" : preset.fullBooks ? "Full textbooks" : "Syllabus sections")
                                    .lineLimit(1).font(Pad.xs).foregroundStyle(Pad.textMuted)
                            }
                        }.frame(maxWidth: .infinity, alignment: .leading).contentShape(Rectangle())
                    }.buttonStyle(.plain).accessibilityAddTraits(selected ? .isSelected : [])
                        .frame(minWidth: wide ? 180 : 135, alignment: .leading)
                    if count > 0 {
                        Text(range(estimate.inputTokens, compact: true))
                        Text(range(estimate.outputTokens, compact: true))
                        Text(estimate.reasoningTokens.map(short) ?? "—")
                        Text(preset.cost ?? "—")
                    }
                }.font(Pad.xs).monospacedDigit().foregroundStyle(selected ? Pad.brand700 : Pad.text)
            }
        }
    }

    private func details(_ preset: Preset) -> some View {
        let e = preset.estimate
        return VStack(alignment: .leading, spacing: 5) {
            if let excluded = e.excludedBooks, excluded > 0 {
                Text("Leaving out \(excluded) book PDF\(excluded == 1 ? "" : "s") from this estimate and update.").font(Pad.smMedium)
            }
            Text("About \(range(e.minutes)) min · \(range(e.calls)) calls · \(e.writingCalls) for writing and review")
                .font(Pad.smMedium)
            Text("\(range(e.inputTokens)) input · \(range(e.outputTokens)) output · " +
                 (e.reasoningTokens.map { "\($0.formatted()) thinking" } ?? "Thinking needs matching run history"))
            if e.mathsTokens.input > 0 {
                Text("Heavy maths transcription could add about \(e.mathsTokens.input.formatted()) input and \(e.mathsTokens.output.formatted()) output tokens.")
            }
            if preset.holdScans == true || (preset.mathsLimits?.isEmpty == false && preset.maxMathsPages != nil) {
                Text("PDF checks on · Estimates include text from files that may be held.")
            }
            Text("Estimated API prices in USD cover input and output tokens only. Thinking, images and retries can add more. Subscription usage varies.")
            DisclosureGroup("How usage is estimated") {
                Text("About \(e.sourceTokens.formatted()) source tokens at four characters per token. Input includes instructions and repeated evidence. Output assumes 10–35% of the text is selected. Thinking needs at least three matching calls. Time assumes 45 seconds per call with some running together. A dash means no estimate is available.")
                    .fixedSize(horizontal: false, vertical: true).padding(.top, 4)
            }
        }.font(Pad.xs).foregroundStyle(Pad.textMuted).padding(10)
            .frame(maxWidth: .infinity, alignment: .leading).background(Pad.brand50, in: RoundedRectangle(cornerRadius: 10))
    }

    private func options(_ preset: Preset) -> some View {
        DisclosureGroup("Customize \(preset.label)") {
            VStack(alignment: .leading, spacing: 8) {
                option(preset, "commentary", "Write explanations, summaries and personal notes", preset.commentary)
                option(preset, "plainFirst", "Show source pages while writing, except on weeks with ink", preset.plainFirst)
                    .disabled(!preset.commentary)
                option(preset, "smallParts", "Read in smaller batches of 30,000 characters", preset.smallParts)
                if let excludeBooks = preset.excludeBookPdfs {
                    option(preset, "excludeBookPdfs", "Leave out PDFs in Books, Textbooks, Readings and References folders", excludeBooks)
                }
                option(preset, "fullBooks", "Read entire textbooks, including chapters outside the syllabus", preset.fullBooks)
                    .disabled(preset.excludeBookPdfs == true)
                if let limits = preset.mathsLimits {
                    option(preset, "holdScans", "Hold PDFs when at least half the pages needed OCR", preset.holdScans == true)
                    if limits.isEmpty {
                        Text("The writer reads original pages directly. Switch to Source-faithful to transcribe and verify.")
                            .foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
                    } else {
                        Picker("New maths pages per PDF", selection: Binding(
                            get: { preset.maxMathsPages ?? -1 },
                            set: { configure(preset.id, ["maxMathsPages": $0]) }
                        )) {
                            Text("No limit").tag(-1)
                            ForEach(limits, id: \.self) { n in Text(String(n)).tag(n) }
                        }
                        Text("Held PDFs stay pending. The maths limit applies after textbook mapping and skips cached pages. Each new page can take up to three readings.")
                            .foregroundStyle(Pad.textMuted).fixedSize(horizontal: false, vertical: true)
                    }
                }
                HStack {
                    Text("Saved on this Mac for this course. Scans use no model.").foregroundStyle(Pad.textMuted)
                    Spacer()
                    Button("Reset \(preset.label)") { configure(preset.id, ["reset": true]) }
                        .disabled(!preset.custom)
                }
            }.font(Pad.xs).padding(.top, 8)
        }
    }

    private func option(_ preset: Preset, _ key: String, _ label: String, _ value: Bool) -> some View {
        Toggle(label, isOn: Binding(get: { value }, set: { configure(preset.id, ["option": key, "enabled": $0]) }))
    }

    private var history: some View {
        DisclosureGroup("Recent runs and token usage") {
            ForEach(data.recent) { run in
                let usage = run.usage
                VStack(alignment: .leading, spacing: 3) {
                    Text([run.kind.capitalized, run.model, run.effort, Date(timeIntervalSince1970: run.at / 1000).formatted()]
                        .compactMap { $0 }.joined(separator: " · "))
                    if usage.reported > 0 {
                        Text("\(usage.input.formatted()) input · \(usage.output.formatted()) output · \(usage.reported)/\(usage.calls) calls reported")
                        Text([usage.cached.map { "\($0.formatted()) cached" }, usage.reasoning.map { "\($0.formatted()) thinking" } ?? "Thinking unreported"]
                            .compactMap { $0 }.joined(separator: " · ")).foregroundStyle(Pad.textMuted)
                    } else { Text(usage.calls == 0 ? "No model calls" : "Token usage unreported") }
                }.font(Pad.xs).padding(.top, 6).frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }

    private func short(_ n: Int) -> String {
        n.formatted(.number.notation(.compactName).precision(.significantDigits(1...2)))
    }

    private func range(_ values: [Int], compact: Bool = false) -> String {
        let parts = values.map { compact ? short($0) : $0.formatted() }
        return parts.first == parts.last ? (parts.first ?? "—") : parts.joined(separator: "–")
    }
}
