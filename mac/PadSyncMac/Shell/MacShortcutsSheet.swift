import SwiftUI

/// ⌘/: every shortcut in one sheet, instead of keycaps printed beside buttons.
struct MacShortcutsSheet: View {
    @Bindable var app: MacAppModel
    private let groups: [(String, [(String, String)])] = [
        ("Anywhere", (GlobalPalette.Keys.saved == .off ? [] : [(GlobalPalette.Keys.saved.title, "⌘K from any app")]) + [("⌘K", "Go to or do anything"), ("⌘1", "Library"), ("⌘2", "Cards"), ("⌘3", "To approve"), ("⌘,", "Settings"), ("⌘[ / ⌘]", "Back and forward"), ("⌘/", "This sheet")]),
        ("In ⌘K", [("Tab", "Search inside the row"), ("→", "What else it can do"), ("⌘Return", "Ask the AI what you typed"), ("⌥↑ / ⌥↓", "Previous or next group"), ("Esc", "Back, then close")]),
        ("Library", [("Return", "Open the selection"), ("⌘↑", "Go to the folder above"), ("⌘N / ⇧⌘N", "New notebook, new folder"), ("⌘-click", "Add to or take from the selection"), ("⇧-click", "Select a range"), ("⌘A", "Select all"), ("F2", "Rename"), ("⌘X / ⌘V", "Cut and paste to move"), ("Delete", "Move to Recently deleted"), ("⌘Z", "Undo")]),
        ("Notebook", [("A–Z / 0–9", "Follow iPad and type in chat"), ("⌥1–4", "Page, above, below, screen"), ("⌘+ / ⌘−", "Zoom"), ("⌘0", "Actual size")]),
        ("Commands", MacCommand.allCases.compactMap { command in command.shortcut.map { ($0, command.title) } }),
        ("Chat", [("⌘Return", "Send"), ("Return", "New line"), ("Esc", "Stop the reply")]),
        ("Cards", [("Space", "Show the answer"), ("1–4", "Again, Hard, Good, Easy"), ("A or D", "Approve"), ("X or Q", "Exclude"), ("E / W", "Edit / request change"), ("⌘Z", "Undo decision")]),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack {
                Text("Keyboard shortcuts").font(Pad.font(Pad.title, .semibold))
                Spacer()
                Button("Done") { app.shortcutsOpen = false }.buttonStyle(.pad(.secondary, small: true)).keyboardShortcut(.cancelAction)
            }
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 32, alignment: .top), GridItem(.flexible(), alignment: .top)], alignment: .leading, spacing: 18) {
                ForEach(groups, id: \.0) { group in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(group.0).font(Pad.font(Pad.small, .semibold)).foregroundStyle(Pad.textMuted)
                        ForEach(group.1, id: \.0) { k in
                            HStack {
                                Text(k.1).font(Pad.sm).foregroundStyle(Pad.textBody)
                                Spacer()
                                Text(k.0).font(Pad.numbers(12, .regular)).foregroundStyle(Pad.textMuted)
                            }
                        }
                    }
                }
            }
        }
        .padding(20)
        .frame(width: 600)
    }
}
