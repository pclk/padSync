import SwiftUI

/// Writing (plan 11.1a): the pen's and highlighter's colour and width with a sample, and where the
/// tool circle sits. The same `device.ipad` keys the editor's tool circle writes, so a change here
/// shows in the next notebook opened and on the Mac's copy of these settings. Stroke styling is
/// never changed on ink already written.
struct WritingSettingsScreen: View {
    @State private var store = DeviceSettingsStore.shared
    @AppStorage("padsync.autoLessonSpace") private var autoLessonSpace = true
    @AppStorage("padsync.pencilGestures") private var pencilGestures = true
    @AppStorage("padsync.toolCircleSwipeColors") private var swipeColors = false

    var body: some View {
        let tool = store.settings.tool
        Form {
            Section {
                Sample(color: tool.penColor, width: tool.penSize, highlight: tool.hlColor, highlightWidth: tool.hlSize)
                    .frame(height: 90)
                    .listRowBackground(Color.white)
            }
            Section("Pen") {
                Palette(colors: ToolState.penColors, names: ToolState.penColorNames, selected: tool.penColor) { c in
                    var t = tool; t.penColor = c; store.setTool(t)
                }
                LabeledContent("Width") {
                    Slider(value: Binding(get: { tool.penSize }, set: { v in var t = tool; t.penSize = v; store.setTool(t) }), in: 1...12, step: 0.2)
                        .frame(maxWidth: 320)
                        .accessibilityValue(String(format: "%.1f", tool.penSize))
                }
            }
            Section("Highlighter") {
                Palette(colors: ToolState.hlColors, names: [:], selected: tool.hlColor) { c in
                    var t = tool; t.hlColor = c; store.setTool(t)
                }
                LabeledContent("Width") {
                    Slider(value: Binding(get: { tool.hlSize }, set: { v in var t = tool; t.hlSize = v; store.setTool(t) }), in: 8...48, step: 1)
                        .frame(maxWidth: 320)
                }
            }
            Section {
                Toggle("Add writing space automatically", isOn: $autoLessonSpace)
            } header: {
                Text("Lessons")
            } footer: {
                Text("Writing near the next block adds three lines when you lift the Pencil. Drag a handle between the lesson and your notes to adjust the gap, or double-tap it to fit your writing.")
            }
            // Kept out of the tool circle's dial so it keeps to drawing (H-078).
            Section("Pencil") {
                Toggle("Double tap and squeeze", isOn: $pencilGestures)
                // L-421: the short label.
                Toggle("Swipe the tool circle for colours", isOn: $swipeColors)
                Picker("Prompts send", selection: Binding(get: { store.settings.sectionSpan }, set: { store.setSectionSpan($0) })) {
                    ForEach(SectionSpan.allCases, id: \.self) { Text($0.label).tag($0) }
                }
            }
            Section {
                let rail = store.settings.rail
                let tools = rail.toolOrder
                ForEach(Array(tools.enumerated()), id: \.element) { i, tool in
                    let shown = !rail.hidden.contains(tool.rawValue)
                    HStack(spacing: 10) {
                        Image(systemName: tool.symbol).frame(width: 24).foregroundStyle(shown ? Color.primary : Color.secondary)
                        Text(tool.label).foregroundStyle(shown ? Color.primary : Color.secondary)
                        Spacer()
                        Button { store.setRail(rail.movingTool(tool, by: -1)) } label: { Image(systemName: "chevron.up") }
                            .buttonStyle(.borderless).disabled(i == 0).accessibilityLabel("Move \(tool.label) up")
                        Button { store.setRail(rail.movingTool(tool, by: 1)) } label: { Image(systemName: "chevron.down") }
                            .buttonStyle(.borderless).disabled(i == tools.count - 1).accessibilityLabel("Move \(tool.label) down")
                        Toggle("", isOn: Binding(get: { shown }, set: { store.setRail(rail.showingTool(tool, $0)) }))
                            .labelsHidden().disabled(tool == .pen)
                            .accessibilityLabel(tool == .pen ? "The pen always shows" : "Show \(tool.label)")
                    }
                }
            } header: {
                Text("Tools in the tool circle")
            } footer: {
                Text("Applies when the next page is opened.")
            }
            Section {
                Picker("Dock", selection: Binding(get: { store.settings.rail.dock }, set: { d in var r = store.settings.rail; r.dock = d; r.free = [:]; store.setRail(r) })) {
                    Text("Left").tag(RailLayout.Dock.left)
                    Text("Right").tag(RailLayout.Dock.right)
                    Text("Bottom").tag(RailLayout.Dock.bottom)
                }
                Picker("Along the edge", selection: Binding(get: { store.settings.rail.align }, set: { a in var r = store.settings.rail; r.align = a; r.free = [:]; store.setRail(r) })) {
                    Text("Start").tag(RailLayout.Align.start)
                    Text("Middle").tag(RailLayout.Align.center)
                    Text("End").tag(RailLayout.Align.end)
                }
            } header: {
                Text("Tool circle")
            } footer: {
                Text("Choosing a dock puts a circle you moved by hand back on it. Applies when the next page is opened.")
            }
        }
        .navigationTitle("Writing")
    }
}

private struct Palette: View {
    let colors: [String]
    let names: [String: String]
    let selected: String
    let pick: (String) -> Void

    var body: some View {
        HStack(spacing: 14) {
            ForEach(colors, id: \.self) { c in
                Button { pick(c) } label: {
                    Circle().fill(Color(hex: c)).frame(width: 34, height: 34)
                        .overlay(Circle().stroke(Color.primary, lineWidth: selected.lowercased() == c.lowercased() ? 3 : 0).padding(-4))
                }
                .buttonStyle(.plain)
                .accessibilityLabel(names[c] ?? c)
                .accessibilityAddTraits(selected.lowercased() == c.lowercased() ? .isSelected : [])
            }
        }
        .padding(.vertical, 6)
    }
}

/// A short line of "handwriting" in the chosen pen over a highlighter swipe.
private struct Sample: View {
    let color: String
    let width: Double
    let highlight: String
    let highlightWidth: Double

    var body: some View {
        Canvas { ctx, size in
            var hl = Path()
            hl.move(to: CGPoint(x: 20, y: size.height * 0.62))
            hl.addLine(to: CGPoint(x: size.width * 0.55, y: size.height * 0.62))
            ctx.stroke(hl, with: .color(Color(hex: highlight).opacity(0.45)), style: StrokeStyle(lineWidth: highlightWidth, lineCap: .round))
            var ink = Path()
            let base = size.height * 0.62
            ink.move(to: CGPoint(x: 24, y: base))
            for i in 0..<36 {
                let x = 24 + Double(i) * (size.width - 60) / 36
                ink.addLine(to: CGPoint(x: x, y: base - 14 * abs(sin(Double(i) * 0.9)) - (i % 7 == 0 ? 10 : 0)))
            }
            ctx.stroke(ink, with: .color(Color(hex: color)), style: StrokeStyle(lineWidth: width, lineCap: .round, lineJoin: .round))
        }
        .accessibilityHidden(true)
    }
}

extension Color {
    /// "#rrggbb" (or "#rgb"); black when it can't be read.
    init(hex: String) {
        var s = hex.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "#", with: "")
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        let v = UInt32(s.prefix(6), radix: 16) ?? 0
        self.init(red: Double((v >> 16) & 0xff) / 255, green: Double((v >> 8) & 0xff) / 255, blue: Double(v & 0xff) / 255)
    }
}
