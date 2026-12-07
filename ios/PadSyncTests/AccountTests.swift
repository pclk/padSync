import CryptoKit
import Foundation
import Testing
@testable import padSync

@MainActor
struct AccountTests {
    @Test func startsWithPKCE() throws {
        let attempt = Account.shared.begin()
        let q = try #require(URLComponents(url: attempt.url, resolvingAgainstBaseURL: false)?.queryItems)
        let value = { (n: String) in q.first { $0.name == n }?.value }
        #expect(attempt.url.path == "/api/auth/native/start")
        #expect(value("code_challenge_method") == "S256")
        #expect(value("redirect_uri") == "padsync://auth")
        #expect(value("state") == attempt.state)
        // The challenge is the verifier's SHA-256, base64url: what the Worker recomputes at exchange.
        #expect(value("code_challenge") == Data(SHA256.hash(data: Data(attempt.verifier.utf8))).base64URL)
        #expect((43...128).contains(attempt.verifier.count))
        #expect(attempt.state.count >= 22)
        // Fresh each time.
        #expect(Account.shared.begin().verifier != attempt.verifier)
    }

    @Test func refusesACallbackForAnotherSignIn() async {
        let attempt = Account.shared.begin()
        await #expect(throws: Account.SignInError.self) {
            try await Account.shared.complete(attempt, callback: URL(string: "padsync://auth?code=abc&state=someone-else")!)
        }
        await #expect(throws: Account.SignInError.self) {
            try await Account.shared.complete(attempt, callback: URL(string: "evil://auth?code=abc&state=\(attempt.state)")!)
        }
    }

    @Test func reportsWhyGitHubRefused() async {
        let attempt = Account.shared.begin()
        do {
            try await Account.shared.complete(attempt, callback: URL(string: "padsync://auth?error=%40someone%20is%20not%20allowed&state=\(attempt.state)")!)
            Issue.record("expected an error")
        } catch {
            #expect(error.localizedDescription == "@someone is not allowed")
        }
    }

    @Test func base64URLHasNoPadding() {
        #expect(Data([0xfb, 0xff]).base64URL == "-_8")
    }
}
