import CryptoKit
import Foundation
import Testing
@testable import PadData

@MainActor
struct NearbyLinkTests {
    @Test func inactiveLinkUsesRoomAndRejectsSavedTraffic() {
        let pad = NearbyLink(.ipad)
        #expect(NearbyLink.interval == 1.0 / 120)
        #expect(pad.needsRelay)
        pad.receivePairing(["relay": false, "key": "invalid", "name": "invalid"])
        #expect(!pad.connected)
        #expect(!pad.send(["t": "view"]))
        #expect(!pad.send(["t": "sync"]))
    }

    @Test func wrongKeyCannotExchangePreviews() async throws {
        let mac = NearbyLink(.mac), pad = NearbyLink(.ipad)
        defer { mac.clear(); pad.clear() }
        let name = UUID().uuidString
        mac.receivePairing(["name": name, "key": Data(repeating: 1, count: 32).base64EncodedString()])
        pad.receivePairing(["name": name, "key": Data(repeating: 2, count: 32).base64EncodedString()])
        try await Task.sleep(for: .milliseconds(650))
        #expect(!pad.connected && !mac.connected)
        #expect(pad.needsRelay)
    }

    // Two real URLSession sockets and two Network.framework peers on the Mac.
    // The local Worker issues the TLS key. No test or production key in Bonjour.
    @Test(.enabled(if: ProcessInfo.processInfo.environment["PADSYNC_NEARBY_BASE"] != nil))
    func privateWorkerPairing() async throws {
        let env = ProcessInfo.processInfo.environment
        let base = try #require(env["PADSYNC_NEARBY_BASE"])
        let cookie = try #require(env["PADSYNC_NEARBY_SESSION"])
        func device(_ role: NearbyLink.Role?) -> SyncSocket {
            SyncSocket(nearbyRole: role) {
                var req = URLRequest(url: URL(string: base + "/api/sync/ticket")!)
                req.setValue("padsync_session=\(cookie)", forHTTPHeaderField: "Cookie")
                req.httpMethod = "POST"
                guard let (data, _) = try? await URLSession.shared.data(for: req),
                      let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let ticket = payload["ticket"] as? String else { return nil }
                var request = URLRequest(url: URL(string: base.replacingOccurrences(of: "http:", with: "ws:") + "/ws")!)
                request.setValue("padsync.v1, ticket.\(ticket)", forHTTPHeaderField: "Sec-WebSocket-Protocol")
                return request
            }
        }
        func until(_ ready: () -> Bool) async throws -> Bool {
            for _ in 0..<240 where !ready() { try await Task.sleep(for: .milliseconds(50)) }
            return ready()
        }
        let mac = device(.mac), pad = device(.ipad), browser = device(nil)
        defer { mac.active = false; pad.active = false; browser.active = false }
        let local = try #require(pad.nearby)
        var received: [Int] = []
        var relayed = 0
        mac.nearby?.onPreview = { frame in received.append(frame["sample"] as? Int ?? -1) }
        mac.onView = { _ in relayed += 1 }
        mac.active = true
        pad.active = true
        try #require(await until { mac.isLive && pad.isLive })
        try #require(await until { local.connected && !local.needsRelay })
        #expect(!local.send(["t": "sync"]))
        #expect(!local.send(["t": "view", "data": String(repeating: "x", count: 65536)]))
        let clock = ContinuousClock()
        let start = clock.now
        for i in 0..<240 {
            try await clock.sleep(until: start.advanced(by: .seconds(Double(i) * NearbyLink.interval)))
            try #require(local.send(["t": i.isMultiple(of: 2) ? "ink" : "view", "sample": i]))
        }
        try #require(await until { received.count == 240 })
        #expect(received == Array(0..<240))
        #expect(relayed == 0)
        // A shared PDF crosses several messages, with no origin download. A
        // missing or incorrect local copy falls back to the verified URL.
        let bytes = Data("%PDF-1.7\n".utf8) + Data(repeating: 42, count: 512 * 1024)
        let hash = SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
        let meta = PDFFilesTests.Described(info: .object(["url": .string("https://files.test/x.pdf"),
                                                         "size": .int(Int64(bytes.count)), "sha256": .string(hash)]))
        let id = UUID().uuidString, missing = UUID().uuidString
        defer {
            try? FileManager.default.removeItem(at: PDFFiles.localURL(id))
            try? FileManager.default.removeItem(at: PDFFiles.localURL(missing))
        }
        mac.nearby?.pdf.readFile = { request in request == id ? bytes : nil }
        let file = try await PDFFiles.download(id, transport: meta, nearby: local) { _ in (Data(), 500) }
        #expect(try Data(contentsOf: file) == bytes)
        let fallback = try await PDFFiles.download(missing, transport: meta, nearby: local) { _ in (bytes, 200) }
        #expect(try Data(contentsOf: fallback) == bytes)
        #expect(await local.sharedPDF(id: "local-" + id, size: bytes.count, hash: hash) == nil)
        #expect(await local.sharedPDF(id: id, size: bytes.count, hash: String(repeating: "0", count: 64)) == nil)
        browser.active = true
        try #require(await until { browser.isLive && local.needsRelay && local.connected })
        browser.active = false
        try #require(await until { !local.needsRelay })
        mac.nearby?.enabled = false
        try #require(await until { !local.connected && local.needsRelay })
        #expect(pad.sendFrame(["t": "view"]))
        try #require(await until { relayed == 1 })
        mac.nearby?.enabled = true
        try #require(await until { local.connected })
        pad.signOut()
        #expect(!local.connected)
        try #require(await until { mac.nearby?.connected == false })
    }
}
