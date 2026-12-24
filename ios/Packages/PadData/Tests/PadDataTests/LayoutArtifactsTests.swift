import Foundation
import Testing
import PadModel
@testable import PadData

/// The device side of canonical artifacts (plan 4.3): fetched once and kept, offered write-once,
/// and another producer's taken when it came first. The fake below answers as the Worker does
/// (worker/src/api/artifacts.ts; tests/worker-api-artifacts.test.ts holds the Worker to it).
/// One at a time: they share LayoutArtifacts' process-wide cache, which one test counts.
@Suite(.serialized)
struct LayoutArtifactsTests {
    final class FakeWorker: SyncTransport, @unchecked Sendable {
        var artifacts: [String: (geometry: Data, pdf: Data)] = [:]
        var requests: [String] = []
        /// Claimed by a device still sending its own.
        var claimed: Set<String> = []
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            requests.append("\(method) \(path)")
            let parts = path.split(separator: "/").map(String.init)
            if method == "PUT", parts.count == 3, let body, let json = try? JSONValue.parse(body) {
                if claimed.contains(parts[2]) { return (Data(#"{"status":"busy","producer":"webkit-ios:2"}"#.utf8), 409) }
                if let existing = artifacts[parts[2]], let g = try? JSONValue.parse(existing.geometry) {
                    return (JSONValue.object(["producer": g["producer"]!]).serialized(), 409)
                }
                artifacts[parts[2]] = (json["geometry"]!.serialized(), Data(base64Encoded: json["pdf"]!.string!)!)
                return (Data("{}".utf8), 201)
            }
            if method == "POST", path == "/api/artifacts/have", let body, let revs = try? JSONValue.parse(body)["revs"]?.array {
                var have: [String: JSONValue] = [:]
                for r in revs.compactMap(\.string) { if let a = artifacts[r] { have[r] = (try JSONValue.parse(a.geometry))["producer"] } }
                return (JSONValue.object(["have": .object(have)]).serialized(), 200)
            }
            if method == "GET", parts.count >= 3, let a = artifacts[parts[2]] { return (parts.count == 4 ? a.pdf : a.geometry, 200) }
            return (Data(#"{"error":"none"}"#.utf8), 404)
        }
    }

    private func rev() -> String { (UUID().uuidString + UUID().uuidString).lowercased().filter(\.isHexDigit).prefix(32).description }
    private let pdf = Data("%PDF-1.7\n%%EOF".utf8)
    private func geometry(_ producer: String) -> ArtifactGeometry {
        ArtifactGeometry(producer: producer, width: 1376, contentHeight: 420.5, snapshotHeight: 460,
                         blocks: [.init(i: 0, y: 32, h: 120)],
                         actions: [.init(kind: "reveal", x: 56, y: 200, w: 300, h: 40, data: .object(["block": .int(1)]))],
                         text: [.init(x: 56, y: 40, w: 500, h: 24, t: "∫ x eˣ dx")])
    }

    @Test func theFirstProducerWinsAndTheOtherDrawsIts() async throws {
        let worker = FakeWorker(), r = rev()
        #expect(await LayoutArtifacts.load(r, transport: worker) == nil)
        #expect(LayoutArtifacts.recentlyMissing(r))
        #expect(await LayoutArtifacts.upload(r, pdf: pdf, geometry: geometry("webkit-mac:1"), transport: worker) == .stored)
        #expect(!LayoutArtifacts.recentlyMissing(r))
        #expect(LayoutArtifacts.cached(r)?.geometry == geometry("webkit-mac:1"))
        #expect(await LayoutArtifacts.upload(r, pdf: pdf, geometry: geometry("native-ios:1"), transport: worker) == .existing(producer: "webkit-mac:1"))
        #expect(await LayoutArtifacts.have([r, rev()], transport: worker) == [r: "webkit-mac:1"])
    }

    @Test func parsedArtifactsStayBoundedAndAPurgeKeepsTheFiles() throws {
        let r = rev()
        try LayoutArtifacts.store(r, pdf: pdf, geometry: geometry("webkit-mac:1"))
        #expect(LayoutArtifacts.parsedCount <= LayoutArtifacts.parsedLimit)
        LayoutArtifacts.purgeParsed()
        #expect(LayoutArtifacts.parsedCount == 0)
        // Read again from its file, unchanged.
        #expect(LayoutArtifacts.cached(r)?.geometry == geometry("webkit-mac:1"))
        #expect(LayoutArtifacts.parsedCount == 1)
    }

    @Test func aFetchedArtifactIsKeptAndNotAskedForAgain() async throws {
        let worker = FakeWorker(), r = rev()
        worker.artifacts[r] = (geometry("webkit-mac:1").json.serialized(), pdf)
        let got = try #require(await LayoutArtifacts.load(r, transport: worker))
        #expect(got.geometry.actions.first?.data["block"]?.int == 1)
        #expect(try Data(contentsOf: got.pdf) == pdf)
        worker.requests.removeAll()
        #expect(await LayoutArtifacts.load(r, transport: worker)?.geometry.contentHeight == 420.5)
        #expect(worker.requests.isEmpty)
    }

    @Test func somethingThatIsntAPDFIsNotKept() async throws {
        let worker = FakeWorker(), r = rev()
        worker.artifacts[r] = (geometry("x").json.serialized(), Data("<html>".utf8))
        #expect(await LayoutArtifacts.load(r, transport: worker) == nil)
        #expect(LayoutArtifacts.cached(r) == nil)
    }
}

extension LayoutArtifactsTests {
    @Test func madeOfflineItIsSentLaterOrGivesWayToTheOneThatCameFirst() async throws {
        let worker = FakeWorker(), mine = rev(), theirs = rev()
        try LayoutArtifacts.storePending(mine, pdf: pdf, geometry: geometry("webkit-ios:1"))
        try LayoutArtifacts.storePending(theirs, pdf: pdf, geometry: geometry("webkit-ios:1"))
        worker.artifacts[theirs] = (geometry("webkit-mac:9").json.serialized(), pdf)
        #expect(Set(LayoutArtifacts.pendingRevisions()).isSuperset(of: [mine, theirs]))
        let replaced = await LayoutArtifacts.sendPending(transport: worker)
        #expect(replaced.contains(theirs) && !replaced.contains(mine))
        #expect(!LayoutArtifacts.isPending(mine) && !LayoutArtifacts.isPending(theirs))
        #expect(LayoutArtifacts.cached(theirs)?.geometry.producer == "webkit-mac:9")
        #expect(worker.artifacts[mine] != nil)
    }

    /// Another device is sending its own and may not finish: ours is kept, and offered again.
    @Test func oneBeingSentByAnotherDeviceIsOfferedAgain() async throws {
        let worker = FakeWorker(), r = rev()
        try LayoutArtifacts.storePending(r, pdf: pdf, geometry: geometry("webkit-ios:1"))
        worker.claimed = [r]
        #expect(await !LayoutArtifacts.sendPending(transport: worker).contains(r))
        #expect(LayoutArtifacts.isPending(r))
        #expect(LayoutArtifacts.cached(r)?.geometry.producer == "webkit-ios:1")
        worker.claimed = []
        _ = await LayoutArtifacts.sendPending(transport: worker)
        #expect(!LayoutArtifacts.isPending(r) && worker.artifacts[r] != nil)
    }
}
