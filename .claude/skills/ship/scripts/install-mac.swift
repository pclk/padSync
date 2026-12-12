// Run with swift after the Release build. Debug, XCTest and installed copies
// share a bundle ID. Only the bundle we're replacing may be asked to quit.
import AppKit

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
}

func run(_ executable: String, _ arguments: [String]) throws {
    let task = Process()
    task.executableURL = URL(fileURLWithPath: executable)
    task.arguments = arguments
    try task.run()
    task.waitUntilExit()
    if task.terminationStatus != 0 { fail("\(executable) exited \(task.terminationStatus)") }
}

let source = CommandLine.arguments[1]
let destination = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true).standardizedFileURL
guard FileManager.default.isExecutableFile(atPath: source + "/Contents/MacOS/padSync") else {
    fail("Missing Release executable in \(source)")
}

// Serialize just the replacement across worktrees. The kernel releases the
// lock even if this process is cancelled. Leave the lock file in place.
let lockPath = NSHomeDirectory() + "/.padsync-mac-install.lock"
let fd = open(lockPath, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
guard fd >= 0 else { fail("Cannot open \(lockPath)") }
defer { close(fd) }
let deadline = Date().addingTimeInterval(60)
while flock(fd, LOCK_EX | LOCK_NB) != 0 {
    guard errno == EWOULDBLOCK, Date() < deadline else { fail("Cannot acquire \(lockPath)") }
    Thread.sleep(forTimeInterval: 0.2)
}

let installed = NSWorkspace.shared.runningApplications.filter {
    $0.bundleURL?.standardizedFileURL.path == destination.path
}
for app in installed { app.terminate() }
let quitDeadline = Date().addingTimeInterval(15)
while installed.contains(where: { !$0.isTerminated }) {
    guard Date() < quitDeadline else { fail("\(destination.path) did not quit. Installation stopped before copying.") }
    RunLoop.current.run(until: Date().addingTimeInterval(0.1))
}
try run("/usr/bin/ditto", [source, destination.path])
// Force a new instance, otherwise Launch Services can select a running Debug copy.
try run("/usr/bin/open", ["-n", destination.path])
