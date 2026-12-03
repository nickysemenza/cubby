import Foundation

extension CubbyClient {
    public func todayNeedsYou() async throws -> NeedsYouPage {
        try await native_machinery_needsYou(body: .init(summary: .trueValue))
    }
}
