import PadModel
import SwiftUI

struct SourceWave: View {
    var body: some View {
        Canvas { context, size in
            let w = size.width, h = size.height
            for i in 0..<26 {
                let offset = CGFloat(i) / 25
                var path = Path()
                path.move(to: CGPoint(x: 0, y: h * (0.68 + 0.24 * offset)))
                path.addCurve(to: CGPoint(x: w * 0.36, y: h * (0.08 + 0.42 * offset)),
                              control1: CGPoint(x: w * 0.18, y: h * 0.7),
                              control2: CGPoint(x: w * 0.22, y: h * 0.16))
                path.addCurve(to: CGPoint(x: w * 0.72, y: h * (0.91 - 0.23 * offset)),
                              control1: CGPoint(x: w * 0.48, y: h * (0.02 + 0.82 * offset)),
                              control2: CGPoint(x: w * 0.57, y: h * 1.18))
                path.addCurve(to: CGPoint(x: w, y: h * (0.02 + 0.4 * offset)),
                              control1: CGPoint(x: w * 0.84, y: h * 0.62),
                              control2: CGPoint(x: w * 0.87, y: h * 0.12))
                context.stroke(path, with: .color(Pad.brand700.opacity(0.63 - offset * 0.41)), lineWidth: 0.7)
            }
        }.mask(LinearGradient(colors: [.clear, .black, .black, .black, .clear], startPoint: .leading, endPoint: .trailing))
            .frame(maxWidth: 320, maxHeight: 70).accessibilityHidden(true)
    }
}

struct MacStageProgress: View {
    let steps: [JSONValue]
    let pending: Bool
    var body: some View {
        HStack(spacing: 8) {
            ForEach(MacRunStage.allCases, id: \.rawValue) { stage in
                let events = steps.filter { MacRunStage(phase: $0.str("phase")) == stage }
                let count = events.count
                let done = events.filter { $0.str("status") == "done" }.count
                let active = events.contains { $0.str("status") == "running" } || (stage == .review && pending)
                let finished = count > 0 && done == count
                let color = finished ? Pad.emerald700 : active ? Pad.brand700 : Pad.textMuted
                VStack(spacing: 8) {
                    HStack(spacing: 2) {
                        Text(stage.rawValue)
                        Spacer(minLength: 0)
                        if finished { Image(systemName: "checkmark") }
                        else if count > 0 { Text("\(done)/\(count)").monospacedDigit() }
                    }.font(Pad.font(11, .medium)).foregroundStyle(color).lineLimit(1)
                    GeometryReader { proxy in
                        Capsule().fill(Pad.borderStrong)
                        if count > 0 {
                            Capsule().fill(color).frame(width: proxy.size.width * CGFloat(done) / CGFloat(count))
                        }
                    }.frame(height: 4)
                }.help("\(stage.rawValue) · \(done) of \(count) recorded calls complete")
            }
        }
    }
}

struct MacActivityFeed: View {
    let data: JSONValue
    let live: Bool
    @Binding var run: String
    @Binding var step: String
    let reset: () -> Void
    let showLog: () -> Void
    @State private var search = ""
    @State private var filtering = false
    @State private var stage = "All stages"
    @State private var heldIDs: Set<String>?
    @State private var following = true

    private var steps: [JSONValue] { data.rows("steps") }
    private var matching: [JSONValue] {
        let key = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return steps.reversed().filter { event in
            if let heldIDs, !heldIDs.contains(event.rowID) { return false }
            let phase = MacRunStage(phase: event.str("phase"))?.rawValue
            guard stage == "All stages" || stage == phase else { return false }
            return key.isEmpty || ["id", "title", "phase", "model", "status", "output", "outcome", "error"].contains {
                event.str($0).localizedCaseInsensitiveContains(key)
            } || event["source"]?.str("name").localizedCaseInsensitiveContains(key) == true
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 10) {
                Text("Activity").font(Pad.font(16, .semibold))
                Spacer()
                Button { filtering.toggle(); if !filtering { search = "" } } label: { Image(systemName: "magnifyingglass") }
                    .buttonStyle(.padIcon).help("Search events")
                PadSelect(selection: $stage, options: [("All stages", "All stages")] +
                    MacRunStage.allCases.dropLast().map { ($0.rawValue, $0.rawValue) }, small: true)
                    .accessibilityLabel("Stage")
                PadMenu {
                    Button("Latest run") { run = ""; resume() }
                    ForEach(data.rows("jobs"), id: \.rowID) { job in
                        Button("\(job.str("time").prefix(16)) · \(job.str("status")) · \(job.str("title"))") {
                            run = job.rowID; resume()
                        }
                    }
                } label: { Image(systemName: "clock.arrow.circlepath") }
                    .buttonStyle(.padIcon(size: 32, active: !run.isEmpty))
                    .help("Run history").accessibilityLabel("Run history")
            }.padding(.horizontal, 14).frame(height: 58)
            if filtering { PadField(placeholder: "Find an event or source", text: $search, icon: "magnifyingglass").padding(12) }
            Divider()
            ScrollViewReader { proxy in
                let visible = matching
                ScrollView {
                    LazyVStack(spacing: 1) {
                        Color.clear.frame(height: 1).id("top")
                        ForEach(visible, id: \.rowID) { event in
                            eventRow(event).id(event.rowID)
                        }
                        if visible.isEmpty {
                            Text(steps.isEmpty ? "Model calls will appear here." : "No matching events")
                                .font(Pad.sm).foregroundStyle(Pad.textMuted).padding(22)
                        }
                    }.padding(10)
                }
                .onScrollGeometryChange(for: Bool.self) { $0.contentOffset.y > 12 } action: { _, away in
                    if away { hold() }
                }
                Divider()
                HStack {
                    let usage = data["usage"] ?? .null
                    if let heldIDs {
                        let added = steps.filter { !heldIDs.contains($0.rowID) }.count
                        Label(added == 0 ? "Browsing history" : plural(added, "new event"), systemImage: "clock.arrow.circlepath")
                    } else {
                        Button { showLog() } label: {
                            Label("\(usage.num("calls")) calls · \((usage.num("input") + usage.num("output")).formatted()) tokens", systemImage: "cpu")
                        }.buttonStyle(.plain).help("View reported usage and full run log")
                    }
                    Spacer()
                    if following && run.isEmpty && step.isEmpty {
                        Text(live ? "●  Following live" : data.str("status").capitalized).foregroundStyle(Pad.emerald700)
                    } else {
                        Button { run = ""; resume(); proxy.scrollTo("top", anchor: .top) } label: {
                            Label("Jump to live", systemImage: "arrow.up.to.line")
                        }.buttonStyle(.pad(.secondary, small: true))
                    }
                }.font(Pad.xs).foregroundStyle(Pad.textMuted).padding(.horizontal, 16).frame(height: 54).background(Pad.slate50)
            }
        }.padCard(radius: 14)
        .onChange(of: data.str("jobId")) { _, _ in heldIDs = nil; following = true }
        .onChange(of: step, initial: true) { _, id in if !id.isEmpty { hold() } }
    }

    private func hold() {
        guard following else { return }
        following = false
        heldIDs = Set(steps.map(\.rowID))
    }

    private func resume() {
        following = true
        heldIDs = nil
        search = ""
        stage = "All stages"
        reset()
    }

    private func eventRow(_ event: JSONValue) -> some View {
        let selected = step == event.rowID
        let state = event.str("status")
        let running = state == "running"
        let date = event["startedAt"]?.double ?? event["createdAt"]?.double
        let subtitle = [event["source"]?.str("name") ?? "", event.str("phase").capitalized, event.str("model")]
            .filter { !$0.isEmpty }.joined(separator: " · ")
        return Button { hold(); step = event.rowID } label: {
            HStack(spacing: 12) {
                if let date {
                    Text(Date(timeIntervalSince1970: date / 1000).formatted(.dateTime.hour(.twoDigits(amPM: .omitted)).minute().second()))
                        .font(.system(size: 11, design: .monospaced)).foregroundStyle(Pad.textFaint)
                }
                Image(systemName: running ? "waveform" : state == "error" ? "exclamationmark.triangle" : "doc.text")
                    .frame(width: 30, height: 30).background(Pad.slate50, in: Circle())
                    .overlay(Circle().strokeBorder(Pad.border))
                VStack(alignment: .leading, spacing: 6) {
                    Text(event.str("title").isEmpty ? event.rowID : event.str("title")).font(Pad.smMedium).lineLimit(2)
                    Text(subtitle.isEmpty ? state.capitalized : subtitle).font(Pad.xs).lineLimit(1).foregroundStyle(Pad.textMuted)
                }.frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: state == "done" && !selected ? "checkmark" : "chevron.right").font(Pad.xs)
            }.padding(.horizontal, 10).frame(minHeight: 70)
                .foregroundStyle(selected || running ? Pad.brand700 : Pad.text)
                .background(selected || (step.isEmpty && running) ? Pad.current : .clear, in: RoundedRectangle(cornerRadius: 10))
                .contentShape(Rectangle())
        }.buttonStyle(.plain)
    }
}

struct MacEventInspector: View {
    let event: JSONValue
    let inspect: () -> Void
    let showDraft: () -> Void
    let showFile: (String) -> Void

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label("Event details", systemImage: "clock.arrow.circlepath").font(Pad.baseMedium)
                Spacer()
                Button("View draft", action: showDraft).buttonStyle(PadRowStyle(link: true))
            }.padding(.horizontal, 18).frame(height: 58)
            Divider()
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    Text(event.str("title")).font(Pad.font(20, .semibold)).textSelection(.enabled)
                    let info = ["status", "phase", "model", "effort", "account"].map { event.str($0) }.filter { !$0.isEmpty }
                    Text(info.joined(separator: " · ")).font(Pad.sm).foregroundStyle(Pad.textMuted)
                    if let start = event["startedAt"]?.double, let end = event["endedAt"]?.double {
                        Label("\(Int(max(0, end - start) / 1000)) seconds", systemImage: "timer").font(Pad.xs)
                    }
                    if let source = event["source"], !source.rowID.isEmpty {
                        Button { showFile(source.rowID) } label: { Label(source.str("name"), systemImage: "doc.text") }
                            .buttonStyle(.padSecondary)
                    }
                    ForEach(["error", "outcome", "progress", "output", "thinking"], id: \.self) { field in
                        if !event.str(field).isEmpty {
                            Text(field.capitalized).font(Pad.smMedium)
                            Text(event.str(field)).textSelection(.enabled).lineSpacing(4)
                                .frame(maxWidth: .infinity, alignment: .leading).padding(14)
                                .background(field == "error" ? Pad.rose50 : Pad.chrome, in: RoundedRectangle(cornerRadius: 9))
                        }
                    }
                    Divider()
                    Button(action: inspect) { Label("Inspect model inputs…", systemImage: "curlybraces") }.buttonStyle(PadRowStyle(link: true))
                }.frame(maxWidth: .infinity, alignment: .leading).padding(24)
            }
        }.padCard(radius: 14)
    }
}
