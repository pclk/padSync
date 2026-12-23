import SwiftUI

extension View {
    func padDialog(_ title: String, isPresented: Binding<Bool>, message: String = "",
                   action: String = "OK", cancel: String? = nil, destructive: Bool = false,
                   perform: @escaping () -> Void = {}) -> some View {
        padSheet(isPresented: isPresented) {
            PadDialog(title: title, message: message, action: action, cancel: cancel, warning: destructive) { result in
                // Some actions need the item that backs isPresented until they have run.
                if result != nil { perform() }
                isPresented.wrappedValue = false
            }
        }
    }
}

struct PadDialog: View {
    let title: String
    let message: String
    var action = "OK"
    var cancel: String?
    var warning = false
    var prompt: String?
    let finish: (String?) -> Void
    @State private var input = ""
    @FocusState private var focused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top, spacing: 14) {
                PadIconTile(icon: warning ? "exclamationmark.triangle" : "info.circle",
                            tint: warning ? Pad.rose700 : Pad.brand700, fill: warning ? Pad.rose50 : Pad.brand50)
                ScrollView {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(title).font(Pad.font(16, .semibold)).foregroundStyle(Pad.text)
                        if !message.isEmpty { Text(message).font(Pad.sm).foregroundStyle(Pad.textBody).lineSpacing(3) }
                    }.frame(maxWidth: .infinity, alignment: .leading).textSelection(.enabled)
                }.frame(maxHeight: 260).fixedSize(horizontal: false, vertical: true)
            }
            if let prompt {
                TextField("", text: $input).focused($focused).padInput()
                    .accessibilityLabel(title)
                    .onAppear { input = prompt; focused = true }
            }
            HStack(spacing: 10) {
                Spacer()
                if let cancel {
                    Button(cancel) { finish(nil) }.buttonStyle(.padSecondary).keyboardShortcut(.cancelAction)
                }
                Button(action) { finish(input) }
                    .buttonStyle(.pad(warning && cancel != nil ? .dangerOutline : .primary))
                    .keyboardShortcut(warning && cancel != nil ? nil : .defaultAction)
            }
        }
        .padding(24).frame(width: 440).background(Pad.surface)
        .onExitCommand { finish(nil) }
    }

    /// AppKit commands can also originate from the menu bar, with no visible main window.
    @MainActor
    static func present(_ title: String, message: String = "", action: String = "OK", cancel: String? = nil,
                        warning: Bool = false, prompt: String? = nil, parent: NSWindow? = nil) async -> String? {
        let panel = NSPanel(contentRect: .zero, styleMask: [.titled, .fullSizeContentView], backing: .buffered, defer: false)
        panel.titleVisibility = .hidden
        panel.titlebarAppearsTransparent = true
        panel.isReleasedWhenClosed = false
        panel.isFloatingPanel = true
        var result: String?
        let view = PadDialog(title: title, message: message, action: action, cancel: cancel,
                             warning: warning, prompt: prompt) { [weak panel] value in
            guard let panel else { return }
            result = value
            if let parent = panel.sheetParent { parent.endSheet(panel) }
            else { NSApp.stopModal() }
        }
        let host = NSHostingView(rootView: view.padControls())
        panel.contentView = host
        panel.setContentSize(host.fittingSize)
        if let parent, parent.isVisible, parent.alphaValue > 0 {
            _ = await parent.beginSheet(panel)
        } else {
            panel.center()
            NSApp.runModal(for: panel)
        }
        panel.orderOut(nil)
        return result
    }
}
