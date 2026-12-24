import Foundation

/// A scanned original in a live course. Both native apps derive the PDF id from the
/// scan, so uploading it never races a later scan or changes the processing state.
public struct CourseSource: Identifiable, Hashable, Sendable {
    public let id: String
    public let courseId: String
    public let code: String
    public let path: String
    public let size: Int64
    public let fingerprint: String

    public init?(_ row: Entity, code: String) {
        guard row.kind == .source, !row.deleted, row.data["state"]?.string != "deleted",
              code.range(of: #"\A[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}\z"#, options: .regularExpression) != nil,
              let path = row.data["path"]?.string, !path.contains("\\"), !path.contains("\0"),
              path.components(separatedBy: "/").allSatisfy({ !$0.isEmpty && !$0.hasPrefix(".") }) else { return nil }
        self.id = row.id
        self.courseId = row.notebookId
        self.code = code
        self.path = path
        self.size = row.data["size"]?.int ?? 0
        self.fingerprint = row.data["fingerprint"]?.string ?? ""
    }

    public var name: String { (path as NSString).lastPathComponent }
    public var folder: String { (path as NSString).deletingLastPathComponent }
    public var isPDF: Bool { path.lowercased().hasSuffix(".pdf") }
    public static let limit: Int64 = 50_000_000

    private var scanned: Bool {
        fingerprint.utf8.count == 64 && fingerprint.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    public var documentId: String? {
        isPDF && (5..<Self.limit).contains(size) && scanned ? "source-" + fingerprint : nil
    }

    /// What a device keeps its copy under. Files the server has no copy of (larger PDFs, slides,
    /// recordings) come straight from the Mac. Either way a replaced original gets a new id.
    public var storedId: String? { documentId ?? (scanned ? "file-" + fingerprint : nil) }
}
