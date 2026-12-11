import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

struct CubbyBaseURLTests {
    @Test(
        arguments: [
            ("https://example.test", "example.test"),
            ("https://example.test:443", "example.test"),
            ("HTTPS://example.test:443", "example.test"),
            ("http://example.test:80", "example.test"),
            ("https://example.test:80", "example.test:80"),
            ("http://example.test:443", "example.test:443"),
            ("http://localhost:3000", "localhost:3000"),
        ])
    func hostTokenOmitsOnlyTheSchemeDefaultPort(url: String, token: String) throws {
        #expect(CubbyBaseURL.host(of: try #require(URL(string: url))) == token)
    }
}
