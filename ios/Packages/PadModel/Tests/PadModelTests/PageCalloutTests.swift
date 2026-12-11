import Foundation
import Testing
@testable import PadModel

@Suite struct PageCalloutTests {
    @Test func keepsOnlyCheckedFields() throws {
        let ok = try JSONValue.parse(Data(#"{"t":"page_callout","id":"c1","notebookId":"nb","sectionId":"s1","conceptId":"C5.1","anchor":"C5.1","badgeText":"Look\nhere <b>","figure":{"jobId":"j1","path":"visual/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png"},"extra":1}"#.utf8))
        let c = try #require(PageCallout.parse(ok))
        #expect(c.badgeText == "Look here <b>")
        #expect(c.figure?.jobId == "j1")
        #expect(c.notebookId == "nb")
        let bad = try JSONValue.parse(Data(#"{"t":"page_callout","id":"c1","sectionId":"s1","conceptId":"C5.1","anchor":"\"]x","badgeText":"x"}"#.utf8))
        #expect(PageCallout.parse(bad) == nil)
        let traversal = try JSONValue.parse(Data(#"{"t":"page_callout","id":"c1","sectionId":"s1","conceptId":"C","anchor":"C","badgeText":"x","figure":{"jobId":"j","path":"../x.png"}}"#.utf8))
        #expect(PageCallout.parse(traversal)?.figure == nil)
        #expect(PageCallout.parse(.object(["t": "ink"])) == nil)
        let long = try JSONValue.parse(Data(#"{"t":"page_callout","id":"c","sectionId":"s","conceptId":"C","anchor":"C","badgeText":"\#(String(repeating: "x", count: 300))"}"#.utf8))
        #expect(PageCallout.parse(long)?.badgeText.count == 140)
    }
}
