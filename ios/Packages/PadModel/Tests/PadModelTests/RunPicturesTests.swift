import Foundation
import Testing
@testable import PadModel

/// tests/run-pictures.test.ts has the web's.
@Suite struct RunPicturesTests {
    let a = String(repeating: "a", count: 32), b = String(repeating: "b", count: 32)

    @Test func putsPicturesInAndLeavesRoomForTheRest() throws {
        let page = "<p>é</p><img src=\"#picture-\(a)\" alt=\"1\"><img src=\"#picture-\(b)\"><img src=\"#picture-\(a)\"><img src=\"data:image/gif;base64,AA\">"
        #expect(RunPictures.names(in: page) == [a, b])
        let answer = try JSONDecoder().decode(RunPictures.Answer.self, from: Data(#"{"pictures":{"\#(a)":{"mime":"image/webp","data":"QUJD"}}}"#.utf8))
        let html = RunPictures.page(page, with: answer.pictures.mapValues(\.url))
        #expect(html.hasPrefix("<p>é</p><img src=\"data:image/webp;base64,QUJD\" alt=\"1\"><img src=\"data:image/gif;base64,R0lG"))
        #expect(html.components(separatedBy: "QUJD").count == 3)
        #expect(!html.contains("#picture-"))
        #expect(RunPictures.page("<p>None</p>", with: [:]) == "<p>None</p>")
    }
}
