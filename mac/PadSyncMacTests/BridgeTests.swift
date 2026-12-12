import XCTest
@testable import padSync

final class BridgeTests: XCTestCase {
    func testReadsTheInstalledAgent() throws {
        let plist: [String: Any] = ["Label": "sg.padsync.bridge", "ProgramArguments": ["/opt/homebrew/bin/node", "/Users/me/Repo/padSync/bridge/padsync-bridge.ts", "run"]]
        let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
        let found = try XCTUnwrap(Bridge.Location.fromPlist(data))
        XCTAssertEqual(found.node, "/opt/homebrew/bin/node")
        XCTAssertEqual(found.repository, "/Users/me/Repo/padSync")
        let other = try PropertyListSerialization.data(fromPropertyList: ["ProgramArguments": ["/bin/sh", "x.sh"]], format: .xml, options: 0)
        XCTAssertNil(Bridge.Location.fromPlist(other))
    }

    func testFindsTheBridgeInAChosenFolder() {
        XCTAssertEqual(Bridge.Location.inRepository("/r", exists: { $0 == "/r/bridge/padsync-bridge.ts" })?.script, "/r/bridge/padsync-bridge.ts")
        XCTAssertNil(Bridge.Location.inRepository("/r", exists: { _ in false }))
    }

    func testStatus() throws {
        let json = #"(node:1) ExperimentalWarning: type stripping"# + "\n" + #"{"setUp":true,"server":"https://p.siew.dev","config":"/c","installed":true,"running":true,"pid":42,"logFile":"/l","auth":{"ok":true,"device":"MacBook bridge"},"agents":{"claude":"2.1 (Claude Code)","codex":null},"accounts":[{"id":"claude","label":"Claude · Personal","models":1}],"sources":"/s"}"#
        let status = try XCTUnwrap(Bridge.Status.parse(json))
        XCTAssertEqual(status.health, .working)
        XCTAssertEqual(status.summary, ["AI is ready on this Mac (pid 42)", "Device: MacBook bridge", "Server: https://p.siew.dev", "Agents: claude", "Not found: codex", "Claude · Personal: 1 model"])
    }

    func testHealthInOrderOfWhatToFixFirst() throws {
        func status(_ json: String) throws -> Bridge.Status { try XCTUnwrap(Bridge.Status.parse(json)) }
        XCTAssertEqual(try status(#"{"setUp":false,"installed":false,"running":false}"#).health, .notSetUp)
        XCTAssertEqual(try status(#"{"setUp":true,"installed":true,"running":true,"auth":{"ok":false,"error":"401"}}"#).health, .tokenRejected)
        XCTAssertEqual(try status(#"{"setUp":true,"installed":false,"running":false,"auth":{"ok":true}}"#).health, .notInstalled)
        XCTAssertEqual(try status(#"{"setUp":true,"installed":true,"running":false,"auth":{"ok":true}}"#).health, .stopped)
        XCTAssertNil(Bridge.Status.parse("error: something"))
    }
}
