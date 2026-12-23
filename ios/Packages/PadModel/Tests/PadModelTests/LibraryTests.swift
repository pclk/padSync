import Foundation
import Testing
@testable import PadModel

struct LibraryTests {
    private func folders(_ v: JSONValue?) -> [String: LibraryFolder] {
        Dictionary(uniqueKeysWithValues: (v?.array ?? []).map { f in
            (f["id"]!.string!, LibraryFolder(id: f["id"]!.string!, name: f["name"]!.string!, folderId: f["folderId"]?.string, archivedAt: f["archivedAt"]?.int))
        })
    }

    @Test func matchesTheTypeScript() throws {
        let golden = try GoldenFamily.load("library")
        for c in golden.cases {
            let input = c.input
            switch input["op"]?.string {
            case "select":
                let notebooks = (input["notebooks"]?.array ?? []).map { n in
                    LibraryNotebook(id: n["id"]!.string!, title: n["title"]!.string!, createdAt: n["createdAt"]!.int!, folderId: nil, reading: nil)
                }
                let edited = (input["edited"]?.object ?? [:]).compactMapValues(\.int)
                let also = Set((input["also"]?.array ?? []).compactMap(\.string))
                let got = Library.select(notebooks, query: input["query"]?.string ?? "", sort: LibrarySort(rawValue: input["sort"]!.string!)!,
                                         edited: edited, alsoMatching: also).map(\.id)
                #expect(got == (c.output.array ?? []).compactMap(\.string), "\(c.name)")
            case "sortFolders":
                let got = Library.sortFolders(Array(folders(input["folders"]).values)).map(\.id)
                #expect(got == (c.output.array ?? []).compactMap(\.string), "\(c.name)")
            case "folderPath":
                let got = Library.folderPath(input["id"]!.string!, folders: folders(input["folders"])).map(\.id)
                #expect(got == (c.output.array ?? []).compactMap(\.string), "\(c.name)")
            case "isWithin":
                #expect(Library.isWithin(input["id"]!.string!, input["ancestor"]!.string!, folders: folders(input["folders"])) == c.output.bool, "\(c.name)")
            case "archivedFolders":
                #expect(Library.archivedFolders(folders(input["folders"])).sorted() == (c.output.array ?? []).compactMap(\.string), "\(c.name)")
            case "isHidden":
                let all = folders(input["folders"])
                #expect(Library.isHidden(input["id"]!.string!, from: input["open"]!.string!, archived: Library.archivedFolders(all), folders: all) == c.output.bool, "\(c.name)")
            case "edited":
                let got = Library.edited(input["at"]!.int!, now: input["now"]!.int!)
                if case .date = got { #expect(c.output.string == "date", "\(c.name)") } else { #expect(got.text == c.output.string, "\(c.name)") }
            case "onShelf":
                let reading = input["reading"].flatMap { $0 == .null ? nil : $0 }
                #expect(LibraryNotebook(id: "x", title: "", createdAt: 0, folderId: nil, reading: reading).onShelf == c.output.bool, "\(c.name)")
            case "bookProgress":
                let p = Library.bookProgress(input["reading"]!, total: Int(input["total"]!.int!), opened: input["opened"]?.bool ?? false)
                #expect(abs(p.fraction - (c.output["fraction"]?.jsNumber ?? -1)) < 1e-12, "\(c.name)")
                #expect(p.state.rawValue == c.output["state"]?.string, "\(c.name)")
            default:
                Issue.record("unknown op in \(c.name)")
            }
        }
    }

    @Test func movesContentsUpToTheNearestSurvivingFolder() {
        let f: [String: LibraryFolder] = ["a": .init(id: "a", name: "A", folderId: nil), "b": .init(id: "b", name: "B", folderId: "a"),
                                          "c": .init(id: "c", name: "C", folderId: "b")]
        let moved = Library.moveOutOf(deleting: ["b", "c"], items: [("n1", "c"), ("n2", "b"), ("n3", "a"), ("c", "b")], folders: f)
        #expect(moved.map { "\($0.id):\($0.from)>\($0.to)" } == ["n1:c>a", "n2:b>a"])
    }
}
