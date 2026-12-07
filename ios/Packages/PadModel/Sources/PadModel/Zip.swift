import Compression
import Foundation

/// A small ZIP reader for EPUB import (port of src/lib/zip.ts): the central directory, stored and
/// deflated entries, nothing else (no ZIP64, no encryption).
public struct ZipReader: Sendable {
    public struct Entry: Sendable {
        public var name: String
        public var method: Int
        public var compressedSize: Int
        public var size: Int
        /// Offset of the entry's local header.
        public var offset: Int
    }

    public enum Failure: Error, LocalizedError, Equatable {
        case message(String)
        public var errorDescription: String? { if case .message(let m) = self { m } else { nil } }
    }

    public private(set) var entries: [String: Entry] = [:]
    private let bytes: [UInt8]

    static let eocd: UInt32 = 0x06054b50, central: UInt32 = 0x02014b50, local: UInt32 = 0x04034b50

    private func u16(_ i: Int) -> Int { Int(bytes[i]) | Int(bytes[i + 1]) << 8 }
    private func u32(_ i: Int) -> UInt32 { UInt32(bytes[i]) | UInt32(bytes[i + 1]) << 8 | UInt32(bytes[i + 2]) << 16 | UInt32(bytes[i + 3]) << 24 }

    public init(_ data: Data) throws {
        bytes = [UInt8](data)
        // The end-of-central-directory record is in the last 64 KiB + 22 bytes (after any comment).
        var eocd = -1
        if bytes.count >= 22 {
            var i = bytes.count - 22
            while i >= max(0, bytes.count - 65_557) {
                if u32(i) == Self.eocd { eocd = i; break }
                i -= 1
            }
        }
        guard eocd >= 0 else { throw Failure.message("Not a ZIP file") }
        let count = u16(eocd + 10)
        var at = Int(u32(eocd + 16))
        for _ in 0..<count {
            guard at + 46 <= bytes.count, u32(at) == Self.central else { throw Failure.message("Damaged ZIP directory") }
            let flags = u16(at + 8)
            let nameLen = u16(at + 28), extraLen = u16(at + 30), commentLen = u16(at + 32)
            guard at + 46 + nameLen <= bytes.count else { throw Failure.message("Damaged ZIP directory") }
            let name = String(decoding: bytes[(at + 46)..<(at + 46 + nameLen)], as: UTF8.self)
            if flags & 1 != 0 { throw Failure.message("This EPUB is encrypted") }
            entries[name] = Entry(name: name, method: u16(at + 10), compressedSize: Int(u32(at + 20)), size: Int(u32(at + 24)), offset: Int(u32(at + 42)))
            at += 46 + nameLen + extraLen + commentLen
        }
    }

    public func has(_ name: String) -> Bool { entries[name] != nil }

    public func bytes(of name: String) throws -> Data {
        guard let e = entries[name] else { throw Failure.message("Missing \(name)") }
        guard e.offset + 30 <= bytes.count, u32(e.offset) == Self.local else { throw Failure.message("Damaged entry \(name)") }
        let start = e.offset + 30 + u16(e.offset + 26) + u16(e.offset + 28)
        guard start + e.compressedSize <= bytes.count else { throw Failure.message("Damaged entry \(name)") }
        let raw = Array(bytes[start..<(start + e.compressedSize)])
        if e.method == 0 { return Data(raw) }
        guard e.method == 8 else { throw Failure.message("Unsupported compression in \(name)") }
        return try Self.inflate(raw, expected: e.size)
    }

    public func text(_ name: String) throws -> String {
        String(decoding: try bytes(of: name), as: UTF8.self)
    }

    /// Raw deflate (`COMPRESSION_ZLIB` is RFC 1951 without a header), streamed so any size works.
    static func inflate(_ raw: [UInt8], expected: Int) throws -> Data {
        var out = Data()
        out.reserveCapacity(max(expected, 1024))
        let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
        defer { stream.deallocate() }
        guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else { throw Failure.message("Couldn't inflate") }
        defer { compression_stream_destroy(stream) }
        let chunk = 64 * 1024
        let buffer = UnsafeMutablePointer<UInt8>.allocate(capacity: chunk)
        defer { buffer.deallocate() }
        return try raw.withUnsafeBufferPointer { src in
            stream.pointee.src_ptr = src.baseAddress ?? UnsafePointer(buffer)
            stream.pointee.src_size = src.count
            while true {
                stream.pointee.dst_ptr = buffer
                stream.pointee.dst_size = chunk
                let status = compression_stream_process(stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                out.append(buffer, count: chunk - stream.pointee.dst_size)
                switch status {
                case COMPRESSION_STATUS_END: return out
                case COMPRESSION_STATUS_OK: continue
                default: throw Failure.message("Damaged compressed data")
                }
            }
        }
    }
}
