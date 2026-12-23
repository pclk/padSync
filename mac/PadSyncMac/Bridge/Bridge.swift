import Foundation

/// The Mac bridge (bridge/ in the repo): a Node program launchd keeps running, which the app only
/// shows and steers (docs/developer/06-mac-app.md). It stays Node and stays a launchd agent, because it
/// must run with no window open; the app never runs jobs itself.
enum Bridge {
    static let label = "sg.padsync.bridge"
    static var plistURL: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/LaunchAgents/\(label).plist")
    }
    static var logURL: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Library/Logs/padsync-bridge.log")
    }

    /// Where the bridge's script and Node are: the installed launchd agent says exactly, else a
    /// repository the person chose.
    struct Location: Equatable, Sendable {
        var node: String?
        var script: String

        var repository: String { ((script as NSString).deletingLastPathComponent as NSString).deletingLastPathComponent }

        /// From the agent's plist (bridge/lib.ts launchdPlist): `[node, script, "run"]`.
        static func fromPlist(_ data: Data) -> Location? {
            guard let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
                  let args = plist["ProgramArguments"] as? [String], args.count >= 2,
                  args[1].hasSuffix("bridge/padsync-bridge.ts") else { return nil }
            return Location(node: args[0], script: args[1])
        }

        /// A repository folder, if it holds the bridge.
        static func inRepository(_ folder: String, exists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }) -> Location? {
            let script = (folder as NSString).appendingPathComponent("bridge/padsync-bridge.ts")
            return exists(script) ? Location(node: nil, script: script) : nil
        }
    }

    /// `node bridge/padsync-bridge.ts status --json` (bridge/padsync-bridge.ts statusJson).
    struct Status: Decodable, Equatable, Sendable {
        struct Auth: Decodable, Equatable, Sendable { let ok: Bool; let device: String?; let error: String? }
        struct Account: Decodable, Equatable, Sendable { let id: String; let label: String; let models: Int }
        let setUp: Bool
        let server: String?
        let installed: Bool
        let running: Bool
        let pid: Int?
        let logFile: String?
        let auth: Auth?
        let agents: [String: String?]?
        let accounts: [Account]?

        static func parse(_ output: String) -> Status? {
            // Anything Node printed before the JSON (warnings) is skipped: the JSON is the last line.
            guard let line = output.split(separator: "\n").last(where: { $0.hasPrefix("{") }) else { return nil }
            return try? JSONDecoder().decode(Status.self, from: Data(line.utf8))
        }

        enum Health: Equatable { case working, stopped, notInstalled, notSetUp, tokenRejected }

        var health: Health {
            if !setUp { return .notSetUp }
            if auth?.ok == false { return .tokenRejected }
            if !installed { return .notInstalled }
            return running ? .working : .stopped
        }

        /// The lines the menu-bar item shows, first the one that matters most.
        var summary: [String] {
            var lines: [String]
            switch health {
            case .notSetUp: return ["Set up this Mac to answer AI requests", "Chat replies and course jobs run on this Mac."]
            case .tokenRejected: lines = ["This Mac's sign-in was rejected", auth?.error ?? "Reconfigure this Mac."]
            case .notInstalled: lines = ["AI on this Mac is set up but not installed"]
            case .stopped: lines = ["AI on this Mac is stopped"]
            case .working: lines = ["AI is ready on this Mac" + (pid.map { " (pid \($0))" } ?? "")]
            }
            if let device = auth?.device { lines.append("Device: \(device)") }
            if let server { lines.append("Server: \(server)") }
            let found = (agents ?? [:]).filter { $0.value != nil }.keys.sorted()
            let missing = (agents ?? [:]).filter { $0.value == nil }.keys.sorted()
            if !found.isEmpty { lines.append("Agents: " + found.joined(separator: ", ")) }
            if !missing.isEmpty { lines.append("Not found: " + missing.joined(separator: ", ")) }
            for a in accounts ?? [] { lines.append("\(a.label): \(a.models) model\(a.models == 1 ? "" : "s")") }
            return lines
        }
    }

    struct RunResult: Sendable { let code: Int32; let output: String }

    struct SetUpResult: Sendable { let ok: Bool; let title: String; let detail: String }

    /// Saves `token` for `server` (`setup`, the token on stdin) and, with `install`, installs the
    /// launchd agent. The menu's Set Up This Mac to Answer AI Requests… and the end-to-end check both come through here.
    static func setUp(_ location: Location, server: URL, token: String, install: Bool = true) async -> SetUpResult {
        let setup = await run(location, ["setup", "--server", server.absoluteString], input: token)
        guard setup.code == 0 else { return SetUpResult(ok: false, title: "The bridge's set-up failed", detail: setup.output) }
        guard install else { return SetUpResult(ok: true, title: "The bridge is set up", detail: setup.output) }
        let installed = await run(location, ["install"])
        guard installed.code == 0 else { return SetUpResult(ok: false, title: "Installing the bridge failed", detail: installed.output) }
        return SetUpResult(ok: true, title: "The bridge is set up", detail: "It runs in the background and starts when you log in.")
    }

    static func status(_ location: Location) async -> (Status?, RunResult) {
        let result = await run(location, ["status", "--json"])
        return (Status.parse(result.output), result)
    }

    /// Cached resolved `node` executable path so repeated status polls skip spawning a `/bin/zsh -lc` login shell.
    private static let cachedNodePath: String? = {
        for candidate in ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"] {
            if FileManager.default.isExecutableFile(atPath: candidate) { return candidate }
        }
        return nil
    }()

    /// Runs the bridge with `args`, `input` on stdin. Through a login shell only when Node's path isn't
    /// known, so Homebrew's node is found without paying login-shell startup on every poll.
    static func run(_ location: Location, _ args: [String], input: String? = nil) async -> RunResult {
        let process = Process()
        let nodePath = (location.node.flatMap { FileManager.default.isExecutableFile(atPath: $0) ? $0 : nil }) ?? cachedNodePath
        if let node = nodePath {
            process.executableURL = URL(fileURLWithPath: node)
            process.arguments = [location.script] + args
        } else {
            process.executableURL = URL(fileURLWithPath: "/bin/zsh")
            process.arguments = ["-lc", "exec node \"$0\" \"$@\"", location.script] + args
        }
        process.currentDirectoryURL = URL(fileURLWithPath: location.repository)
        return await launch(process, input: input)
    }

    /// `launchctl kickstart -k`: stops the running bridge and starts it again.
    static func restart() async -> RunResult {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        process.arguments = ["kickstart", "-k", "gui/\(getuid())/\(label)"]
        return await launch(process, input: nil)
    }

    private static func launch(_ process: Process, input: String?) async -> RunResult {
        let out = Pipe(), inPipe = Pipe()
        process.standardOutput = out
        process.standardError = out
        process.standardInput = inPipe
        return await withCheckedContinuation { done in
            process.terminationHandler = { p in
                let data = out.fileHandleForReading.readDataToEndOfFile()
                done.resume(returning: RunResult(code: p.terminationStatus, output: String(decoding: data, as: UTF8.self)))
            }
            do {
                try process.run()
                // The token goes on stdin, never in the arguments, where `ps` would show it.
                if let input { inPipe.fileHandleForWriting.write(Data((input + "\n").utf8)) }
                try? inPipe.fileHandleForWriting.close()
            } catch {
                done.resume(returning: RunResult(code: -1, output: error.localizedDescription))
            }
        }
    }
}
