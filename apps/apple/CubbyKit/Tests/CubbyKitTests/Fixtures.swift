import Foundation

@testable import CubbyKit
@testable import CubbyKitCore

/// Loads a captured fixture from `Tests/CubbyKitTests/Fixtures/` by filename (including
/// extension), via `Bundle.module`. Fixtures never contain real household data — see AGENTS.md.
enum Fixtures {
    static func client(session: URLSession) throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let credentials = CredentialProvider(host: "localhost:3000", store: store)
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!, credentials: credentials, session: session)
    }

    static func data(named filename: String) throws -> Data {
        let name = (filename as NSString).deletingPathExtension
        let ext = (filename as NSString).pathExtension
        guard
            let url = Bundle.module.url(
                forResource: name,
                withExtension: ext,
                subdirectory: "Fixtures"
            )
        else {
            fatalError("Missing fixture: \(filename)")
        }
        return try Data(contentsOf: url)
    }

    /// Decodes dates exactly as the generated client does (`Configuration.cubby`), so a fixture
    /// that passes here also decodes in production. The product fixture deliberately mixes
    /// fractional and plain timestamps.
    static func decode<T: Decodable>(_ type: T.Type, from filename: String) throws -> T {
        try JSONDecoder.cubby().decode(T.self, from: data(named: filename))
    }
}
