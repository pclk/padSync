import Foundation
import Testing
@testable import padSync

/// PS-056: a PDF imported in the web view reaches the native reader in chunks; a Local only PDF
/// from another device is reported, not downloaded.
struct NativePdfTests {
    private func send(_ body: [String: Any]) throws { _ = try StoreBridge.pdf(body) }

    @Test func chunksAreWrittenCheckedAndMovedIntoPlace() throws {
        let id = "local-\(UUID().uuidString.prefix(8))"
        let bytes = Data("%PDF-1.7\n".utf8) + Data(repeating: 7, count: 9_000)
        defer { if let url = PDFFiles.fileURL(for: id) { try? FileManager.default.removeItem(at: url) } }
        for (i, start) in stride(from: 0, to: bytes.count, by: 4_000).enumerated() {
            let chunk = bytes.subdata(in: start..<min(start + 4_000, bytes.count))
            try send(["op": "savePdfChunk", "id": id, "offset": start, "base64": chunk.base64EncodedString(), "reset": i == 0])
        }
        try send(["op": "commitPdf", "id": id, "size": bytes.count])
        let file = try #require(PDFFiles.fileURL(for: id))
        #expect(try Data(contentsOf: file) == bytes)
    }

    @Test func refusesWhatIsntAPdfOrIsntWhole() throws {
        let id = "local-\(UUID().uuidString.prefix(8))"
        try send(["op": "savePdfChunk", "id": id, "offset": 0, "base64": Data("hello".utf8).base64EncodedString(), "reset": true])
        #expect(throws: (any Error).self) { try send(["op": "commitPdf", "id": id, "size": 5]) }
        #expect(!FileManager.default.fileExists(atPath: PDFFiles.fileURL(for: id)!.path))

        try send(["op": "savePdfChunk", "id": id, "offset": 0, "base64": Data("%PDF-x".utf8).base64EncodedString(), "reset": true])
        #expect(throws: (any Error).self) { try send(["op": "commitPdf", "id": id, "size": 100]) }
        // Out of order, and a bad id.
        #expect(throws: (any Error).self) { try send(["op": "savePdfChunk", "id": id, "offset": 50, "base64": "AA==", "reset": false]) }
        for bad in ["../x", "a/b", ".hidden", ""] {
            #expect(throws: (any Error).self) { try send(["op": "savePdfChunk", "id": bad, "offset": 0, "base64": "AA==", "reset": true]) }
        }
        try send(["op": "discardPdf", "id": id])
    }

    @Test func aLocalOnlyPdfFromAnotherDeviceIsReportedWithoutDownloading() async {
        do {
            _ = try await PDFStore.shared.image(documentId: "local-elsewhere", page: 1, size: CGSize(width: 10, height: 10), scale: 1)
            Issue.record("expected unavailable")
        } catch {
            #expect(error.localizedDescription.contains("another device"))
        }
    }
}
