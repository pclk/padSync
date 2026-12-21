import PadModel
import SwiftUI

extension WebController {
    func sharedTool(_ op: String, id: String = "", input: JSONValue? = nil) async throws -> JSONValue {
        var message = ["action": "nativeTool", "courseId": id, "op": op]
        if let input { message["note"] = String(decoding: input.serialized(), as: UTF8.self) }
        return try JSONValue.parse(Data(try await materials(message).utf8))
    }
}

private extension JSONValue {
    var accountKey: String { str("account") }
    var settingKey: String { str("key") }
    var gestureKey: String { str("kind") }
}

struct MacAccountTool: View {
    let item: String
    let app: MacAppModel
    @State private var data = JSONValue.null
    @State private var values: [String: JSONValue] = [:]
    @State private var revoke: JSONValue?
    @State private var error = ""
    @State private var loading = false
    @State private var saved = false

    var body: some View {
        VStack(spacing: 0) {
            if !error.isEmpty { PadInlineError(message: error, fixTitle: "Retry") { Task { await load() } }.padding() }
            Form {
                switch item {
                case "#devices": devices
                case "#models": usage
                case "#performance": performance
                default:
                    Text("Applies to the writing editor on this Mac. Other devices keep their own settings.").foregroundStyle(.secondary)
                    if item == "#gestures" { gestures } else { lasso }
                }
            }.formStyle(.grouped)
            HStack {
                if loading { ProgressView().controlSize(.small) }
                if saved { Text("Saved").foregroundStyle(.secondary) }
                Spacer()
                if item == "#gestures" || item == "#lasso" {
                    Button("Restore defaults") { Task { await load(.object([:])) } }
                    Button("Save changes") { Task { await load(.object(values)) } }.buttonStyle(.padPrimary).disabled(values.isEmpty)
                } else { Button("Refresh") { Task { await load() } } }
            }.padding()
        }
        .disabled(loading).task { await load() }
        .alert("Sign out \(revoke?.str("label") ?? "device")?", isPresented: Binding(get: { revoke != nil }, set: { if !$0 { revoke = nil } })) {
            Button("Cancel", role: .cancel) {}
            Button("Sign out", role: .destructive) {
                guard let id = revoke?.rowID, !id.isEmpty else { return }
                Task { await load(revoking: id) }
            }
        } message: { Text("Its notebooks stay on the device. Sync stops until it signs in again.") }
    }

    func load(_ input: JSONValue? = nil, revoking: String? = nil) async {
        guard !loading else { return }
        loading = true
        error = ""
        defer { loading = false }
        do {
            let client = MacChatClient()
            if let revoking {
                _ = try await client.json("/api/auth/native/revoke", method: "POST", body: .object(["sessionId": .string(revoking)]))
            }
            switch item {
            case "#devices": data = try await client.json("/api/auth/native/sessions")
            case "#models": data = try await client.json("/api/chat/usage")
            case "#performance":
                // When the web editor hasn't booted in this session, compute the exact usage forecast
                // via MacFileCodec's warm JSContext (~1 ms, zero WKWebView spawn).
                if app.webController.hasStarted {
                    data = try await app.webController.sharedTool(item, input: .object(app.settings.timings))
                } else {
                    data = try await MacFileCodec.convert(.object([
                        "op": .string("performance"),
                        "timings": .object(app.settings.timings),
                    ]))
                }
            default:
                data = try await app.webController.sharedTool(item, input: input)
                values = data["values"]?.object ?? [:]
                saved = input != nil
            }
        } catch { self.error = error.localizedDescription }
    }

    private static let isoFractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private static let isoBasic = ISO8601DateFormatter()

    static func active(_ s: JSONValue, now: Date) -> Bool {
        guard !s.rowID.isEmpty, s["revokedAt"] == nil || s["revokedAt"] == .null else { return false }
        let raw = s.str("expiresAt")
        return (isoFractional.date(from: raw) ?? isoBasic.date(from: raw) ?? .distantPast) > now
    }

    @ViewBuilder private var devices: some View {
        let rows = data["sessions"]?.array?.filter { Self.active($0, now: .now) } ?? []
        if rows.isEmpty && !loading && error.isEmpty { Text("No signed-in devices.") }
        ForEach(rows, id: \.rowID) { row in
            LabeledContent {
                if row.yes("current") { Text("This Mac") }
                else { Button("Sign out…", role: .destructive) { revoke = row } }
            } label: {
                Text(row.str("label"))
                Text("Expires " + row.str("expiresAt").prefix(10)).foregroundStyle(.secondary)
            }
        }
    }

    @ViewBuilder private var usage: some View {
        let accounts = data["accounts"]?.array ?? []
        if accounts.isEmpty && !loading && error.isEmpty { Text("No usage readings yet. Check the bridge on your Mac.") }
        ForEach(accounts, id: \.accountKey) { account in
            Section(account.str("account") + "  " + account.str("plan")) {
                ForEach(account["windows"]?.array ?? [], id: \.rowID) { line in
                    usageLine(line)
                }
            }
        }
    }

    private func usageLine(_ line: JSONValue) -> some View {
        let time = line["resetsAt"]?.jsNumber
        let reset = Date(timeIntervalSince1970: (time ?? 0) / 1000)
        let used = line["usedPercent"]?.jsNumber ?? 0
        let left: Double = reset < .now && time != nil ? 100 : max(0, 100 - used)
        return ProgressView(value: min(1, left / 100)) {
            Text(line.str("label") + " · \(Int(left.rounded()))% remaining")
        } currentValueLabel: { if reset > .now { Text("Resets " + reset.formatted()) } }
    }

    private var performance: some View {
        Group {
            Section("Estimated monthly plan usage") {
                ForEach(data["resources"]?.array ?? [], id: \.settingKey) { row in
                    LabeledContent(row.str("label"), value: (row["share"]?.jsNumber ?? 0).formatted(.percent.precision(.fractionLength(1))))
                }
            }
            Section("Web editor · last 24 hours") {
                ForEach(data["samples"]?.array ?? [], id: \.rowID) { row in
                    LabeledContent(row.rowID.capitalized, value: row["n"] == nil ? "No samples" : "\(row.num("median")) ms median · \(row.num("p95")) ms p95")
                }
            }
        }
    }

    private func field<T>(_ key: String, get: @escaping (JSONValue) -> T, set: @escaping (T) -> JSONValue) -> Binding<T> {
        Binding(get: { get(values[key] ?? .null) }, set: { values[key] = set($0); saved = false })
    }
    private func number(_ key: String, _ label: String, _ range: ClosedRange<Int>, _ step: Int) -> some View {
        let n = field(key, get: { Int($0.jsNumber ?? Double(range.lowerBound)) }, set: { .int(Int64($0)) })
        return Stepper("\(label) · \(n.wrappedValue)", value: n, in: range, step: step)
    }
    private func toggle(_ key: String, _ label: String) -> some View {
        Toggle(label, isOn: field(key, get: { $0.bool ?? false }, set: JSONValue.bool))
    }
    private func choice(_ key: String, _ label: String, _ options: [(String, String)]) -> some View {
        Picker(label, selection: field(key, get: { $0.string ?? options.first?.0 ?? "" }, set: JSONValue.string)) {
            ForEach(options, id: \.0) { Text($0.1).tag($0.0) }
        }
    }
    private var gestures: some View {
        Group {
            ForEach(data["gestures"]?.array ?? [], id: \.gestureKey) { g in
                choice(g.str("kind"), g.str("label"), (g["actions"]?.array ?? []).map { ($0.str("action"), $0.str("label")) }).help(g.str("hint"))
            }
            ForEach(data["ranges"]?.array ?? [], id: \.settingKey) { r in
                number(r.str("key"), r.str("label") + " (" + r.str("unit") + ")", r.num("min")...r.num("max"), r.num("step"))
            }
            toggle("showNote", "Show what a gesture did")
        }
    }
    private var lasso: some View {
        Group {
            choice("shape", "Shape", [("free","Free loop"), ("rect","Rectangle")])
            choice("mode", "Select", [("touch","Anything it touches"), ("enclose","What it encloses")])
            toggle("lens", "Magnifying lens")
            number("lensSize", "Lens size (pt)", 72...160, 4)
            number("lensZoom", "Lens magnification", 2...4, 1)
            number("step", "Scaling step (%)", 5...100, 5)
            toggle("circle", "Circle of actions")
            if values["circle"]?.bool == true {
                number("size", "Circle diameter (pt)", 36...96, 4)
                let actions = values["order"]?.array?.compactMap(\.string) ?? []
                ForEach(Array(actions.enumerated()), id: \.element) { index, key in
                    let label = data["actions"]?.array?.first { $0.str("action") == key }?.str("label") ?? key
                    HStack {
                        Toggle(label, isOn: field("hidden", get: { !($0.array ?? []).contains(.string(key)) }, set: { visible in
                            let other = (values["hidden"]?.array ?? []).filter { $0 != .string(key) }
                            return .array(visible ? other : other + [.string(key)])
                        }))
                        Spacer()
                        ForEach([-1,1], id: \.self) { delta in
                            Button {
                                var next = actions
                                next.swapAt(index, index + delta)
                                values["order"] = .array(next.map(JSONValue.string))
                                saved = false
                            } label: { Image(systemName: delta == 1 ? "arrow.down" : "arrow.up") }
                            .disabled(!actions.indices.contains(index + delta))
                        }
                    }
                }
            }
        }
    }
}
