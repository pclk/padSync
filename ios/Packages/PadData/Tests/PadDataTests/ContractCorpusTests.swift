import Foundation
import Testing
import PadModel
@testable import PadData

/// The iOS store against the contract corpus (docs/native-app-plan.md 0.6): the same stamps,
/// last-writer-wins and row budget as the web (which writes the file) and the Worker.
struct ContractCorpusTests {
    static func corpus() throws -> [JSONValue] {
        // Packages/PadData/Tests/PadDataTests/ → the corpus beside PadModel's goldens.
        let packages = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let url = packages.appendingPathComponent("PadModel/Tests/PadModelTests/Golden/contract.json")
        return try #require(try JSONValue.parse(Data(contentsOf: url))["cases"]?.array)
    }

    @Test func theStoreAgreesWithTheCorpus() throws {
        let cases = try Self.corpus()
        #expect(cases.count > 20)
        for c in cases {
            let input = c["input"]!, output = c["output"]!, name = c["name"]?.string ?? "?"
            switch input["op"]?.string {
            case "hlc":
                let s = input["hlc"]!.string!
                #expect(HLC.isValid(s) == output["valid"]?.bool, "\(name) valid")
                // A wall is read only from a well-formed stamp natively; the web reads any 13-digit prefix.
                if HLC.isValid(s) { #expect(HLC.wall(s).map { JSONValue.int($0) } == output["wall"], "\(name) wall") }
            case "supersedes":
                #expect(HLC.supersedes(input["incoming"]!.string!, input["stored"]!.string!) == output.bool, "\(name)")
            case "const":
                #expect(Int64(AppDatabase.maxRowBytes) == output.int, "\(name)")
            case "bytes":
                // The native count may only be larger (JSONSerialization escapes "/"): a row is never
                // sent that the room would refuse for size.
                let native = input["data"]!.serialized().count
                #expect(Int64(native) >= output.int!, "\(name): \(native) < \(output.int!)")
                #expect(Int64(native) <= output.int! + 16, "\(name): \(native) far above \(output.int!)")
            default:
                Issue.record("unknown op \(name)")
            }
        }
    }
}
