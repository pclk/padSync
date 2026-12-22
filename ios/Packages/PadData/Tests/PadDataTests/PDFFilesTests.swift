import CryptoKit
import Foundation
import Testing
import PadModel
@testable import PadData

/// PDF files on disk (plan 1.1f): the download is checked before it's kept.
struct PDFFilesTests {
    /// /api/pdfs answering with a description of the file.
    struct Described: SyncTransport {
        var info: JSONValue
        var status = 200
        func send(_ method: String, _ path: String, body: Data?) async throws -> (Data, Int) {
            #expect(path.hasPrefix("/api/pdfs?id="))
            return (info.serialized(), status)
        }
    }

    static let pdf = Data("%PDF-1.7\n% test\n".utf8)
    static var sha: String { SHA256.hash(data: pdf).map { String(format: "%02x", $0) }.joined() }

    @Test func keepsACheckedDownload() async throws {
        let id = "pdf-test-\(UUID().uuidString)"
        defer { try? FileManager.default.removeItem(at: PDFFiles.localURL(id)) }
        let transport = Described(info: .object(["url": .string("https://files.test/x.pdf"), "size": .int(Int64(Self.pdf.count)), "sha256": .string(Self.sha)]))
        let file = try await PDFFiles.download(id, transport: transport, fetch: { _ in (Self.pdf, 200) })
        #expect(try Data(contentsOf: file) == Self.pdf)
        #expect(PDFFiles.hasLocalFile(id))
        // Already here: not asked for again.
        let again = try await PDFFiles.download(id, transport: Described(info: .object([:]), status: 500), fetch: { _ in (Data(), 500) })
        #expect(again == file)
    }

    @Test func refusesBytesThatDontMatch() async throws {
        let id = "pdf-test-\(UUID().uuidString)"
        defer { try? FileManager.default.removeItem(at: PDFFiles.localURL(id)) }
        let transport = Described(info: .object(["url": .string("https://files.test/x.pdf"), "size": .int(Int64(Self.pdf.count)), "sha256": .string(String(repeating: "0", count: 64))]))
        await #expect(throws: PDFFiles.Failure.self) { try await PDFFiles.download(id, transport: transport, fetch: { _ in (Self.pdf, 200) }) }
        #expect(!PDFFiles.hasLocalFile(id))
    }

    /// A PDF imported on the Mac before uploads were the default: missing until the Mac sends it
    /// under the same id, then downloaded like any other.
    @Test func getsAKeptPdfOnceItsDeviceSendsIt() async throws {
        let id = "local-\(UUID().uuidString)"
        defer { try? FileManager.default.removeItem(at: PDFFiles.localURL(id)) }
        do {
            _ = try await PDFFiles.download(id, transport: Described(info: .object(["error": .string("PDF not found")]), status: 404))
            Issue.record("a PDF the server doesn't have was returned")
        } catch { #expect(error.localizedDescription == "This PDF is only on the device that imported it") }
        let sent = Described(info: .object(["url": .string("https://files.test/x.pdf"), "size": .int(Int64(Self.pdf.count)), "sha256": .string(Self.sha)]))
        let file = try await PDFFiles.download(id, transport: sent, fetch: { _ in (Self.pdf, 200) })
        #expect(try Data(contentsOf: file) == Self.pdf)
    }

    @Test func signedOutSaysToSignIn() async throws {
        for id in ["local-\(UUID().uuidString)", UUID().uuidString] {
            do {
                _ = try await PDFFiles.download(id, transport: Described(info: .object(["error": .string("unauthorized")]), status: 401))
                Issue.record("downloaded while signed out")
            } catch { #expect(error.localizedDescription == "Sign in to download this PDF") }
        }
    }

    @Test func stagedChunksAreCheckedBeforeTheyLand() throws {
        let id = "stage-\(UUID().uuidString.prefix(8))"
        defer { if let url = PDFFiles.fileURL(for: id) { try? FileManager.default.removeItem(at: url) } }
        try PDFFiles.stagePdfChunk(id: id, offset: 0, data: Self.pdf.prefix(5), reset: true)
        #expect(throws: PDFFiles.Failure.self) { try PDFFiles.stagePdfChunk(id: id, offset: 2, data: Data("x".utf8), reset: false) }
        try PDFFiles.stagePdfChunk(id: id, offset: 5, data: Self.pdf.dropFirst(5), reset: false)
        try PDFFiles.commitPdf(id: id, size: Self.pdf.count)
        #expect(try Data(contentsOf: #require(PDFFiles.fileURL(for: id))) == Self.pdf)
        #expect(!PDFFiles.validId("../escape") && PDFFiles.validId("abc_DEF-123"))
    }
}
