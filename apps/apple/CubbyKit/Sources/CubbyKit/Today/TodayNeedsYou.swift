import Foundation

extension CubbyClient {
    /// One representative open question per Needs you cluster, oldest first, with exact counts.
    public func todayNeedsYou() async throws -> NeedsYouListResponse {
        try await native_machinery_needsYou(body: .init(summary: .trueValue))
    }
}

/// Uniform reads over the strict three-kind `NeedsYouQuestion` wire (ADR 0036).
extension NeedsYouQuestionWire {
    public var prompt: String? {
        switch self {
        case .unmappedAccount(let question): question.prompt
        case .duplicateOrConflict(let question): question.prompt
        case .ambiguousPurchaser(let question): question.prompt
        case .unrecognized: nil
        }
    }

    public var primaryRef: NeedsYouEntityRef? {
        switch self {
        case .unmappedAccount(let question): question.primaryRef
        case .duplicateOrConflict(let question): question.primaryRef
        case .ambiguousPurchaser(let question): question.primaryRef
        case .unrecognized: nil
        }
    }

    /// The second compared record; only a duplicate or conflict carries one.
    public var secondaryRef: NeedsYouEntityRef? {
        if case .duplicateOrConflict(let question) = self { return question.secondaryRef }
        return nil
    }
}
