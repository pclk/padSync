import PadModel
import SwiftUI

/// Estimated input + output. The explanation is also visible on the confirmation sheet.
struct MacWeekPrice {
    let label: String
    let detail: String

    init(_ value: JSONValue?) {
        if let value, !value.str("label").isEmpty {
            label = value.str("label")
            detail = value.str("detail")
        } else if value == nil {
            label = "Checking saved work…"
            detail = "Looking for saved writing and textbook checks on this Mac."
        } else {
            label = "Token estimate unavailable"
            detail = "Couldn’t verify saved work on this Mac. This action may use AI tokens."
        }
    }

    static func load(_ input: JSONValue, location: Bridge.Location) async -> JSONValue {
        guard input["job"] != nil, FileManager.default.fileExists(atPath: location.repository + "/bridge/week-estimate.ts") else { return .null }
        let result = await Bridge.run(location, ["week-estimate"], input: String(decoding: input.serialized(), as: UTF8.self))
        guard result.code == 0, let line = result.output.split(separator: "\n").last(where: { $0.hasPrefix("{") }) else { return .null }
        return (try? JSONValue.parse(Data(line.utf8))) ?? .null
    }
}

struct MacWeekAction: View {
    let title: String
    let icon: String
    let summary: String
    let price: MacWeekPrice
    let action: () -> Void
    @State private var explaining = false
    @State private var hovering = false

    var body: some View {
        HStack(alignment: .center, spacing: 6) {
            VStack(alignment: .leading, spacing: 5) {
                Button(action: action) {
                    HStack(alignment: .top, spacing: 12) {
                        Image(systemName: icon).font(Pad.baseMedium).foregroundStyle(Pad.brand700)
                            .frame(width: 22, height: 19)
                        VStack(alignment: .leading, spacing: 5) {
                            Text(title).font(Pad.font(15, .semibold)).foregroundStyle(Pad.text)
                            Text(summary).font(Pad.sm).foregroundStyle(Pad.textBody)
                                .fixedSize(horizontal: false, vertical: true)
                        }.multilineTextAlignment(.leading).frame(maxWidth: .infinity, alignment: .leading)
                    }.contentShape(Rectangle())
                }.buttonStyle(.plain).accessibilityHint(price.label)
                Button { explaining.toggle() } label: {
                    HStack(spacing: 6) {
                        Text(price.label).fixedSize(horizontal: false, vertical: true)
                        Image(systemName: "info.circle")
                    }.font(Pad.font(12, .medium)).foregroundStyle(Pad.brand700)
                        .multilineTextAlignment(.leading).frame(minHeight: 19).contentShape(Rectangle())
                }
                .buttonStyle(.plain).padding(.leading, 34)
                .help(price.detail).accessibilityHint("How token usage is estimated")
                .popover(isPresented: $explaining) {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(title).font(Pad.smMedium)
                        Text(price.detail).font(Pad.sm).foregroundStyle(Pad.textBody)
                            .fixedSize(horizontal: false, vertical: true)
                    }.padding(16).frame(width: 275).background(Pad.surface)
                }
            }
            Button(action: action) {
                Image(systemName: "chevron.right").font(Pad.xs).foregroundStyle(Pad.textFaint)
                    .frame(width: 18, height: 42).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityHidden(true)
        }
        .padding(10).background(hovering ? Pad.current : .clear, in: RoundedRectangle(cornerRadius: 11))
        .padding(.horizontal, -10)
        .onHover { hovering = $0 }
    }
}
