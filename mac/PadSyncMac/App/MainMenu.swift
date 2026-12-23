import AppKit

/// The menu bar. Edit's items go to the first responder, so typing, copying and undo work in the
/// page as in Safari. Minimize, Close and Hide park the window (MainWindowController).
@MainActor
enum MainMenu {
    static func build(target: AppDelegate) -> NSMenu {
        let main = NSMenu()

        let app = submenu(main, "padSync")
        app.addItem(withTitle: "About padSync", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(item("Settings…", ",", #selector(AppDelegate.go(_:)), target, path: "/settings"))
        app.addItem(item("Set Up AI on This Mac…", "", #selector(AppDelegate.setUpBridge(_:)), target))
        app.addItem(.separator())
        let services = NSMenuItem(title: "Services", action: nil, keyEquivalent: "")
        services.submenu = NSMenu()
        NSApp.servicesMenu = services.submenu
        app.addItem(services)
        app.addItem(.separator())
        app.addItem(item("Hide padSync", "h", #selector(AppDelegate.hidePadSync(_:)), target))
        let others = app.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        others.keyEquivalentModifierMask = [.command, .option]
        app.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        app.addItem(.separator())
        app.addItem(withTitle: "Quit padSync", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")

        let file = submenu(main, "File")
        for command in [MacCommand.importFiles, .options, .export] { file.addItem(command.menuItem(target)) }
        file.addItem(.separator())
        file.addItem(withTitle: "Close Window", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")

        let edit = submenu(main, "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        edit.addItem(.separator())
        let find = NSMenuItem(title: "Find", action: nil, keyEquivalent: "")
        find.submenu = NSMenu(title: "Find")
        let findItem = find.submenu!.addItem(withTitle: "Find…", action: #selector(NSResponder.performTextFinderAction(_:)), keyEquivalent: "f")
        findItem.tag = NSTextFinder.Action.showFindInterface.rawValue
        edit.addItem(find)

        let view = submenu(main, "View")
        view.addItem(item("Reload Page", "r", #selector(AppDelegate.reloadPage(_:)), target))
        for command in [MacCommand.sidebar, .chat] { view.addItem(command.menuItem(target)) }
        view.addItem(.separator())
        view.addItem(item("Actual Size", "0", #selector(AppDelegate.actualSize(_:)), target))
        view.addItem(item("Zoom In", "+", #selector(AppDelegate.zoomIn(_:)), target))
        view.addItem(item("Zoom Out", "-", #selector(AppDelegate.zoomOut(_:)), target))
        view.addItem(.separator())
        let full = view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        full.keyEquivalentModifierMask = [.command, .control]

        let go = submenu(main, "Go")
        go.addItem(item("Go to or Do Anything…", "k", #selector(AppDelegate.openPalette(_:)), target))
        go.addItem(.separator())
        for command in [MacCommand.find, .resume] { go.addItem(command.menuItem(target)) }
        go.addItem(.separator())
        go.addItem(item("Back", "[", #selector(AppDelegate.goBack(_:)), target))
        go.addItem(item("Forward", "]", #selector(AppDelegate.goForward(_:)), target))
        go.addItem(.separator())
        go.addItem(item("Library", "1", #selector(AppDelegate.go(_:)), target, path: "/"))
        go.addItem(item("Cards", "2", #selector(AppDelegate.go(_:)), target, path: "/cards"))
        go.addItem(item("To Approve", "3", #selector(AppDelegate.go(_:)), target, path: "/cards?tab=approve"))
        go.addItem(item("Settings", "4", #selector(AppDelegate.go(_:)), target, path: "/settings"))

        let window = submenu(main, "Window")
        window.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        window.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        window.addItem(.separator())
        window.addItem(item("padSync", "", #selector(AppDelegate.showPadSync(_:)), target))
        window.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        NSApp.windowsMenu = window

        let help = submenu(main, "Help")
        help.addItem(item("Set Up padSync…", "", #selector(AppDelegate.showSetup(_:)), target))
        help.addItem(item("Keyboard Shortcuts", "/", #selector(AppDelegate.showShortcuts(_:)), target))
        help.addItem(item("Help and Developer Documentation", "?", #selector(AppDelegate.go(_:)), target, path: "/doc"))
        NSApp.helpMenu = help
        return main
    }

    private static func submenu(_ main: NSMenu, _ title: String) -> NSMenu {
        let top = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        let menu = NSMenu(title: title)
        top.submenu = menu
        main.addItem(top)
        return menu
    }

    private static func item(_ title: String, _ key: String, _ action: Selector, _ target: AnyObject, path: String? = nil) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
        item.target = target
        item.representedObject = path
        return item
    }
}

/// Shared by the native menus, command palette and keyboard reference.
enum MacCommand: String, CaseIterable {
    case importFiles, options, export, find, resume, sidebar, chat

    var title: String {
        switch self {
        case .importFiles: "Import…"
        case .options: "Import options…"
        case .export: "Export as PDF…"
        case .find: "Find in notebook…"
        case .resume: "Resume iPad session"
        case .sidebar: "Show or hide sidebar"
        case .chat: "Show or hide notebook chat"
        }
    }
    var icon: String {
        switch self {
        case .importFiles: "square.and.arrow.down"
        case .options: "slider.horizontal.3"
        case .export: "arrow.down.doc"
        case .find: "magnifyingglass"
        case .resume: "ipad.landscape"
        case .sidebar: "sidebar.left"
        case .chat: "bubble.right"
        }
    }
    /// Other words ⌘K finds it by.
    var words: String {
        switch self {
        case .importFiles: "add upload open file pdf epub powerpoint word"
        case .options: "add upload pdf paper choose"
        case .export: "save print download"
        case .find: "search"
        case .resume: "continue ipad session handoff"
        case .sidebar: "toggle navigation"
        case .chat: "toggle ai panel"
        }
    }
    var key: String {
        switch self {
        case .importFiles: "i"
        case .export: "e"
        case .find: "f"
        case .sidebar: "s"
        case .chat: "j"
        default: ""
        }
    }
    var shortcut: String? {
        if key.isEmpty { return nil }
        return (self == .find ? "⇧⌘" : self == .sidebar ? "⌃⌘" : "⌘") + key.uppercased()
    }
    @MainActor func menuItem(_ target: AppDelegate) -> NSMenuItem {
        let item = NSMenuItem(title: title, action: #selector(AppDelegate.runCommand(_:)), keyEquivalent: key)
        item.keyEquivalentModifierMask = self == .find ? [.command, .shift] : self == .sidebar ? [.command, .control] : [.command]
        item.target = target
        item.representedObject = rawValue
        return item
    }
    @MainActor func enabled(_ app: MacAppModel) -> Bool {
        switch self {
        case .find, .chat: app.currentNotebook != nil
        case .export: !app.exportIDs.isEmpty
        case .resume: app.canResume
        default: true
        }
    }
    @MainActor func run(_ app: MacAppModel) {
        switch self {
        case .importFiles: app.route = .library; app.importRequested += 1
        case .options: app.importOptions(folder: app.currentFolderId)
        case .export: app.exportNotebooksVectorPDF(app.exportIDs)
        case .find: app.currentNotebook?.findPages += 1
        case .resume: app.resumeSession()
        case .chat: app.currentNotebook?.showChatPanel.toggle()
        case .sidebar:
            let d = UserDefaults.standard
            d.set(!(d.object(forKey: "padsync.sidebar.visible") as? Bool ?? true), forKey: "padsync.sidebar.visible")
        }
    }
}
