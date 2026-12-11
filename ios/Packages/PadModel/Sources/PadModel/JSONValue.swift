import Foundation

/// An entity's `data`, kept as JSON so fields the native app doesn't know about survive a
/// native edit (section data has many). Parsed with JSONSerialization, which is much faster
/// than Codable on stroke point arrays.
public enum JSONValue: Sendable, Hashable {
    case null
    case bool(Bool)
    case int(Int64)
    case double(Double)
    case string(String)
    case array([JSONValue])
    case object([String: JSONValue])

    public static func parse(_ data: Data) throws -> JSONValue {
        try data.withUnsafeBytes { raw in
            var parser = FastJSONParser(buf: raw.bindMemory(to: UInt8.self))
            let val = try parser.parseValue()
            parser.skipWhitespace()
            if parser.i < parser.buf.count {
                throw NSError(domain: NSCocoaErrorDomain, code: 3840, userInfo: [NSLocalizedDescriptionKey: "Trailing characters in JSON"])
            }
            return val
        }
    }

    public init(any: Any) {
        switch any {
        case let n as NSNumber:
            if CFGetTypeID(n) == CFBooleanGetTypeID() { self = .bool(n.boolValue) }
            else if CFNumberIsFloatType(n) { self = .double(n.doubleValue) }
            else { self = .int(n.int64Value) }
        case let s as String: self = .string(s)
        case let a as [Any]: self = .array(a.map(JSONValue.init(any:)))
        case let o as [String: Any]: self = .object(o.mapValues(JSONValue.init(any:)))
        default: self = .null
        }
    }

    public var any: Any {
        switch self {
        case .null: NSNull()
        case .bool(let b): b
        case .int(let i): i
        case .double(let d): d
        case .string(let s): s
        case .array(let a): a.map(\.any)
        case .object(let o): o.mapValues(\.any)
        }
    }

    public func serialized() -> Data {
        var out: [UInt8] = []
        out.reserveCapacity(256)
        appendSerialized(to: &out)
        return Data(out)
    }

    @inline(__always)
    private static func appendInt64(_ value: Int64, to out: inout [UInt8]) {
        if value == 0 { out.append(0x30); return }
        var mag: UInt64
        if value < 0 {
            out.append(0x2d) // -
            mag = value == Int64.min ? UInt64(Int64.max) + 1 : UInt64(-value)
        } else {
            mag = UInt64(value)
        }
        var digits: (UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8,
                     UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8, UInt8) =
            (0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0)
        withUnsafeMutableBytes(of: &digits) { raw in
            var idx = 20
            while mag > 0 {
                idx -= 1
                raw[idx] = UInt8(0x30 + (mag % 10))
                mag /= 10
            }
            out.append(contentsOf: raw[idx..<20])
        }
    }

    private func appendSerialized(to out: inout [UInt8]) {
        switch self {
        case .null:
            out.append(0x6e); out.append(0x75); out.append(0x6c); out.append(0x6c)
        case .bool(let b):
            if b { out.append(0x74); out.append(0x72); out.append(0x75); out.append(0x65) }
            else { out.append(0x66); out.append(0x61); out.append(0x6c); out.append(0x73); out.append(0x65) }
        case .int(let i):
            Self.appendInt64(i, to: &out)
        case .double(let d):
            if d.isFinite {
                // Fast path for exact integer-valued doubles (e.g. stroke coordinates 40.0, 120.0)
                if d.rounded(.towardZero) == d && d >= -9_007_199_254_740_992.0 && d <= 9_007_199_254_740_992.0 {
                    Self.appendInt64(Int64(d), to: &out)
                } else {
                    out.append(contentsOf: String(d).utf8)
                }
            } else {
                out.append(0x6e); out.append(0x75); out.append(0x6c); out.append(0x6c)
            }
        case .string(let s):
            Self.appendEscapedString(s, to: &out)
        case .array(let a):
            out.append(0x5b) // [
            for idx in 0..<a.count {
                if idx > 0 { out.append(0x2c) }
                a[idx].appendSerialized(to: &out)
            }
            out.append(0x5d) // ]
        case .object(let o):
            out.append(0x7b) // {
            var first = true
            for (k, v) in o {
                if !first { out.append(0x2c) }
                first = false
                Self.appendEscapedString(k, to: &out)
                out.append(0x3a) // :
                v.appendSerialized(to: &out)
            }
            out.append(0x7d) // }
        }
    }

    private static func appendEscapedString(_ s: String, to out: inout [UInt8]) {
        out.append(0x22) // "
        let utf8 = s.utf8
        var start = utf8.startIndex
        var cur = start
        while cur < utf8.endIndex {
            let b = utf8[cur]
            if b == 0x22 || b == 0x5c || b < 0x20 {
                if cur > start { out.append(contentsOf: utf8[start..<cur]) }
                switch b {
                case 0x22: out.append(0x5c); out.append(0x22)
                case 0x5c: out.append(0x5c); out.append(0x5c)
                case 0x08: out.append(0x5c); out.append(0x62)
                case 0x0c: out.append(0x5c); out.append(0x66)
                case 0x0a: out.append(0x5c); out.append(0x6e)
                case 0x0d: out.append(0x5c); out.append(0x72)
                case 0x09: out.append(0x5c); out.append(0x74)
                default:
                    let hex: [UInt8] = [0x30,0x31,0x32,0x33,0x34,0x35,0x36,0x37,0x38,0x39,0x61,0x62,0x63,0x64,0x65,0x66]
                    out.append(0x5c); out.append(0x75); out.append(0x30); out.append(0x30)
                    out.append(hex[Int(b >> 4)]); out.append(hex[Int(b & 0xf)])
                }
                cur = utf8.index(after: cur)
                start = cur
            } else {
                cur = utf8.index(after: cur)
            }
        }
        if start < utf8.endIndex { out.append(contentsOf: utf8[start..<utf8.endIndex]) }
        out.append(0x22) // "
    }

    /// Decodes into a typed struct.
    public func decode<T: Decodable>(_ type: T.Type) throws -> T {
        try JSONDecoder().decode(type, from: serialized())
    }

    public init<T: Encodable>(encoding value: T) throws {
        self = try .parse(JSONEncoder().encode(value))
    }

    public subscript(key: String) -> JSONValue? {
        get { if case .object(let o) = self { o[key] } else { nil } }
        set {
            guard case .object(var o) = self else { return }
            o[key] = newValue
            self = .object(o)
        }
    }

    public var string: String? { if case .string(let s) = self { s } else { nil } }
    public var double: Double? {
        switch self {
        case .double(let d): d
        case .int(let i): Double(i)
        default: nil
        }
    }
    public var int: Int64? {
        switch self {
        case .int(let i): i
        case .double(let d) where d.rounded() == d: Int64(d)
        default: nil
        }
    }
    public var bool: Bool? { if case .bool(let b) = self { b } else { nil } }
    public var array: [JSONValue]? { if case .array(let a) = self { a } else { nil } }
}

extension JSONValue {
    public var object: [String: JSONValue]? { if case .object(let o) = self { o } else { nil } }
}

/// Zero-bridging pure-Swift UTF-8 JSON parser producing `JSONValue` directly (avoids NSNumber/NSArray/NSDictionary boxing).
private struct FastJSONParser {
    let buf: UnsafeBufferPointer<UInt8>
    var i: Int = 0

    @inline(__always)
    mutating func skipWhitespace() {
        while i < buf.count {
            let b = buf[i]
            if b == 0x20 || b == 0x0a || b == 0x0d || b == 0x09 { i += 1 } else { break }
        }
    }

    private func err(_ msg: String) -> NSError {
        NSError(domain: NSCocoaErrorDomain, code: 3840, userInfo: [NSLocalizedDescriptionKey: msg])
    }

    mutating func parseValue() throws -> JSONValue {
        skipWhitespace()
        guard i < buf.count else { throw err("Unexpected end of JSON") }
        switch buf[i] {
        case 0x7b: return try parseObject() // {
        case 0x5b: return try parseArray()  // [
        case 0x22: return .string(try parseString()) // "
        case 0x74: // true
            guard i + 4 <= buf.count, buf[i+1] == 0x72, buf[i+2] == 0x75, buf[i+3] == 0x65 else { throw err("Invalid token") }
            i += 4; return .bool(true)
        case 0x66: // false
            guard i + 5 <= buf.count, buf[i+1] == 0x61, buf[i+2] == 0x6c, buf[i+3] == 0x73, buf[i+4] == 0x65 else { throw err("Invalid token") }
            i += 5; return .bool(false)
        case 0x6e: // null
            guard i + 4 <= buf.count, buf[i+1] == 0x75, buf[i+2] == 0x6c, buf[i+3] == 0x6c else { throw err("Invalid token") }
            i += 4; return .null
        case 0x2d, 0x30...0x39:
            return try parseNumber()
        default:
            throw err("Unexpected character in JSON")
        }
    }

    mutating func parseArray() throws -> JSONValue {
        i += 1 // [
        skipWhitespace()
        if i < buf.count && buf[i] == 0x5d { i += 1; return .array([]) }
        var out: [JSONValue] = []
        while true {
            out.append(try parseValue())
            skipWhitespace()
            guard i < buf.count else { throw err("Unterminated array") }
            let b = buf[i]
            if b == 0x2c { i += 1; continue } // ,
            if b == 0x5d { i += 1; return .array(out) } // ]
            throw err("Expected ',' or ']' in array")
        }
    }

    mutating func parseObject() throws -> JSONValue {
        i += 1 // {
        skipWhitespace()
        if i < buf.count && buf[i] == 0x7d { i += 1; return .object([:]) }
        var out: [String: JSONValue] = [:]
        while true {
            skipWhitespace()
            guard i < buf.count && buf[i] == 0x22 else { throw err("Expected string key") }
            let key = try parseString()
            skipWhitespace()
            guard i < buf.count && buf[i] == 0x3a else { throw err("Expected ':'") }
            i += 1
            out[key] = try parseValue()
            skipWhitespace()
            guard i < buf.count else { throw err("Unterminated object") }
            let b = buf[i]
            if b == 0x2c { i += 1; continue }
            if b == 0x7d { i += 1; return .object(out) }
            throw err("Expected ',' or '}' in object")
        }
    }

    mutating func parseString() throws -> String {
        i += 1 // opening "
        let start = i
        var hasEscape = false
        while i < buf.count {
            let b = buf[i]
            if b == 0x22 { // "
                let end = i
                i += 1
                if !hasEscape {
                    return String(decoding: UnsafeBufferPointer(rebasing: buf[start..<end]), as: UTF8.self)
                }
                return try decodeEscaped(start: start, end: end)
            }
            if b == 0x5c {
                hasEscape = true
                i += 2
                continue
            }
            if b < 0x20 { throw err("Unescaped control character in string") }
            i += 1
        }
        throw err("Unterminated string")
    }

    private func decodeEscaped(start: Int, end: Int) throws -> String {
        var bytes: [UInt8] = []
        bytes.reserveCapacity(end - start)
        var j = start
        while j < end {
            let b = buf[j]
            if b != 0x5c {
                bytes.append(b); j += 1; continue
            }
            j += 1
            guard j < end else { throw err("Invalid escape") }
            switch buf[j] {
            case 0x22: bytes.append(0x22); j += 1
            case 0x5c: bytes.append(0x5c); j += 1
            case 0x2f: bytes.append(0x2f); j += 1
            case 0x62: bytes.append(0x08); j += 1
            case 0x66: bytes.append(0x0c); j += 1
            case 0x6e: bytes.append(0x0a); j += 1
            case 0x72: bytes.append(0x0d); j += 1
            case 0x74: bytes.append(0x09); j += 1
            case 0x75:
                j += 1
                let u1 = try parseHex4(at: j, end: end)
                j += 4
                let scalar: Unicode.Scalar
                if (0xD800...0xDBFF).contains(u1) {
                    guard j + 6 <= end, buf[j] == 0x5c, buf[j+1] == 0x75 else { throw err("Invalid surrogate pair") }
                    let u2 = try parseHex4(at: j + 2, end: end)
                    guard (0xDC00...0xDFFF).contains(u2) else { throw err("Invalid low surrogate") }
                    j += 6
                    let cp = 0x10000 + ((UInt32(u1) - 0xD800) << 10) + (UInt32(u2) - 0xDC00)
                    guard let s = Unicode.Scalar(cp) else { throw err("Invalid scalar") }
                    scalar = s
                } else {
                    guard let s = Unicode.Scalar(u1) else { throw err("Invalid scalar") }
                    scalar = s
                }
                UTF8.encode(scalar) { bytes.append($0) }
            default:
                throw err("Invalid escape sequence")
            }
        }
        return String(decoding: bytes, as: UTF8.self)
    }

    private func parseHex4(at pos: Int, end: Int) throws -> UInt16 {
        guard pos + 4 <= end else { throw err("Short unicode escape") }
        var v: UInt16 = 0
        for k in 0..<4 {
            let b = buf[pos + k]
            let d: UInt16
            if b >= 0x30 && b <= 0x39 { d = UInt16(b - 0x30) }
            else if b >= 0x61 && b <= 0x66 { d = UInt16(b - 0x61 + 10) }
            else if b >= 0x41 && b <= 0x46 { d = UInt16(b - 0x41 + 10) }
            else { throw err("Invalid hex digit") }
            v = (v << 4) | d
        }
        return v
    }

    private static let pow10: [Double] = [
        1e0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10,
        1e11, 1e12, 1e13, 1e14, 1e15, 1e16, 1e17, 1e18, 1e19, 1e20, 1e21, 1e22
    ]

    mutating func parseNumber() throws -> JSONValue {
        let start = i
        var isFloat = false
        var hasExp = false
        var neg = false
        if buf[i] == 0x2d { neg = true; i += 1 }
        let intStart = i
        var mantissa: UInt64 = 0
        var overflow = false
        while i < buf.count {
            let b = buf[i]
            if b >= 0x30 && b <= 0x39 {
                let digit = UInt64(b - 0x30)
                if !overflow {
                    let (m, ov1) = mantissa.multipliedReportingOverflow(by: 10)
                    let (a, ov2) = m.addingReportingOverflow(digit)
                    if ov1 || ov2 { overflow = true } else { mantissa = a }
                }
                i += 1
            } else { break }
        }
        guard i > intStart else { throw err("Invalid number") }
        var fracDigits = 0
        if i < buf.count && buf[i] == 0x2e { // .
            isFloat = true
            i += 1
            let fracStart = i
            while i < buf.count && buf[i] >= 0x30 && buf[i] <= 0x39 {
                let digit = UInt64(buf[i] - 0x30)
                if !overflow {
                    let (m, ov1) = mantissa.multipliedReportingOverflow(by: 10)
                    let (a, ov2) = m.addingReportingOverflow(digit)
                    if ov1 || ov2 { overflow = true } else { mantissa = a }
                }
                fracDigits += 1
                i += 1
            }
            guard i > fracStart else { throw err("Invalid fraction") }
        }
        if i < buf.count && (buf[i] == 0x65 || buf[i] == 0x45) { // e/E
            isFloat = true
            hasExp = true
            i += 1
            if i < buf.count && (buf[i] == 0x2b || buf[i] == 0x2d) { i += 1 }
            let expStart = i
            while i < buf.count && buf[i] >= 0x30 && buf[i] <= 0x39 { i += 1 }
            guard i > expStart else { throw err("Invalid exponent") }
        }
        if !isFloat && !overflow {
            if neg {
                if mantissa <= UInt64(Int64.max) { return .int(-Int64(mantissa)) }
                if mantissa == UInt64(Int64.max) + 1 { return .int(Int64.min) }
            } else if mantissa <= UInt64(Int64.max) {
                return .int(Int64(mantissa))
            }
        }
        // Clinger fast path: exact IEEE-754 float when mantissa < 2^53 and 10^fracDigits is exact (<= 10^22).
        if isFloat && !hasExp && !overflow && mantissa <= 9_007_199_254_740_991 && fracDigits <= 22 {
            let val = Double(mantissa) / Self.pow10[fracDigits]
            return .double(neg ? -val : val)
        }
        let str = String(decoding: UnsafeBufferPointer(rebasing: buf[start..<i]), as: UTF8.self)
        guard let d = Double(str) else { throw err("Invalid float") }
        return .double(d)
    }
}
