import Foundation
import FoundationModels
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore
@testable import CubbyKitPhoto

private final class ModelCalls: Sendable {
    let calls = Mutex<[(evidence: [PhotoRoutingEvidence], candidates: [PhotoRoutingCandidate])]>([])
}

private struct StubPhotoSemanticModel: PhotoSemanticModel {
    let status: PhotoSemanticModelAvailability
    let result: Result<[PhotoRoutingDecision], any Error>
    var seen: ModelCalls? = nil

    func availability(for locale: Locale) -> PhotoSemanticModelAvailability { status }

    func rank(evidence: [PhotoRoutingEvidence], candidates: [PhotoRoutingCandidate]) async throws
        -> [PhotoRoutingDecision]
    {
        seen?.calls.withLock { $0.append((evidence, candidates)) }
        return try result.get()
    }
}

@Suite("Photo semantic reranking")
struct PhotoSemanticRerankerTests {
    @Test("OS 27 model errors retain reranking failure categories across error types")
    func modelErrorCategories() {
        let cases: [(any Error, PhotoSemanticModelFailure)] = [
            (
                SystemLanguageModel.Error.assetsUnavailable(.init(debugDescription: "synthetic")),
                .assetsUnavailable
            ),
            (LanguageModelSession.Error.concurrentRequests, .concurrentRequest),
            (GeneratedContent.ParsingError(rawContent: "invalid", debugDescription: "synthetic"), .decoding),
            (
                LanguageModelError.unsupportedGenerationGuide(
                    .init(schemaName: nil, debugDescription: "synthetic")), .decoding
            ),
            (
                LanguageModelError.contextSizeExceeded(
                    .init(contextSize: 10, tokenCount: 20, debugDescription: "synthetic")), .contextLimit
            ),
            (LanguageModelError.guardrailViolation(.init(debugDescription: "synthetic")), .guardrail),
            (
                LanguageModelError.rateLimited(.init(resetDate: nil, debugDescription: "synthetic")),
                .rateLimited
            ),
            (
                LanguageModelError.refusal(.init(explanation: "synthetic", debugDescription: "synthetic")),
                .refusal
            ),
            (
                LanguageModelError.unsupportedLanguageOrLocale(
                    .init(languageCode: .init("en"), debugDescription: "synthetic")), .unsupportedLocale
            ),
            (LanguageModelError.timeout(.init(debugDescription: "synthetic")), .transient),
        ]
        for (error, expected) in cases {
            #expect(FoundationModelsPhotoSemanticModel.failure(for: error) == expected)
        }
        #expect(FoundationModelsPhotoSemanticModel.failure(for: CancellationError()) == nil)
    }

    private let candidates = [
        PhotoRoutingCandidate(id: "MEA-ABCD", routeID: "meal-self", description: "Dinner"),
        PhotoRoutingCandidate(id: "MEA-EFGH", routeID: "meal-self", description: "Lunch"),
        PhotoRoutingCandidate(id: "PRJ-ABCD", routeID: "project-self", description: "Patio"),
    ]
    /// Two close meals and no deterministic winner: exactly the case the model exists for.
    private let ambiguous = [
        PhotoRoutingEvidence(
            photoID: "photo-1", summary: "Recognized dinner text", deterministicCandidateID: nil,
            allowedCandidateIDs: ["MEA-ABCD", "MEA-EFGH"])
    ]
    private let decided = [
        PhotoRoutingEvidence(
            photoID: "photo-1", summary: "Barcode match", deterministicCandidateID: "MEA-ABCD",
            allowedCandidateIDs: ["MEA-ABCD", "MEA-EFGH"])
    ]

    @Test(arguments: [
        PhotoSemanticModelAvailability.appleIntelligenceNotEnabled,
        .deviceNotEligible,
        .modelNotReady,
        .unsupportedLocale,
    ])
    func unavailableModelsKeepTheDeterministicDecision(status: PhotoSemanticModelAvailability) async throws {
        let reranker = PhotoSemanticReranker(
            model: StubPhotoSemanticModel(
                status: status, result: .failure(PhotoSemanticModelFailure.transient)))

        let result = try await reranker.rerank(evidence: ambiguous, candidates: candidates)

        // Ambiguous evidence has no deterministic pick: the photo waits for the member.
        #expect(result.decisions.map(\.candidateID) == [nil])
        #expect(result.modelStatus == .unavailable(status))
    }

    @Test func aDeterministicWinnerIsNeverSentToTheModel() async throws {
        let seen = ModelCalls()
        let reranker = PhotoSemanticReranker(
            model: StubPhotoSemanticModel(status: .available, result: .success([]), seen: seen))

        let result = try await reranker.rerank(evidence: decided, candidates: candidates)

        #expect(result.decisions.map(\.candidateID) == ["MEA-ABCD"])
        #expect(result.modelStatus == .notNeeded)
        #expect(seen.calls.withLock { $0.isEmpty })
    }

    /// The model resolves an ambiguous top-5: it sees only the ambiguous photo and its allowed
    /// candidates, and may pick one that is not first in the allowlist.
    @Test func resolvesAnAmbiguousTopFiveAllowlist() async throws {
        let seen = ModelCalls()
        let pick = PhotoRoutingDecision(
            photoID: "photo-1", routeID: "meal-self", candidateID: "MEA-EFGH", explanation: "Lunch plate")
        let reranker = PhotoSemanticReranker(
            model: StubPhotoSemanticModel(status: .available, result: .success([pick]), seen: seen))
        let both =
            ambiguous + [
                PhotoRoutingEvidence(
                    photoID: "photo-2", summary: "Patio", deterministicCandidateID: "PRJ-ABCD",
                    allowedCandidateIDs: ["PRJ-ABCD"])
            ]

        let result = try await reranker.rerank(evidence: both, candidates: candidates)

        #expect(result.modelStatus == .used)
        #expect(result.decisions.map(\.candidateID) == ["MEA-EFGH", "PRJ-ABCD"])
        let call = try #require(seen.calls.withLock { $0.first })
        #expect(call.evidence.map(\.photoID) == ["photo-1"])
        #expect(Set(call.candidates.map(\.id)) == ["MEA-ABCD", "MEA-EFGH"])
    }

    @Test func allowlistKeepsAtMostFiveCandidatesWithTheWinnerFirst() {
        let evidence = PhotoRoutingEvidence(
            photoID: "p", summary: "", deterministicCandidateID: "W",
            allowedCandidateIDs: ["A", "B", "W", "C", "D", "E", "F"])
        #expect(evidence.allowedCandidateIDs == ["W", "A", "B", "C", "D"])
        #expect(!evidence.isAmbiguous)
    }

    @Test func rejectsAValidLookingRecordOutsideTheAllowlist() async throws {
        let invented = PhotoRoutingDecision(
            photoID: "photo-1", routeID: "project-self", candidateID: "PRJ-ABCD",
            explanation: "Choose a project")
        let reranker = PhotoSemanticReranker(
            model: StubPhotoSemanticModel(status: .available, result: .success([invented])))

        let result = try await reranker.rerank(evidence: ambiguous, candidates: candidates)

        #expect(result.decisions.map(\.candidateID) == [nil])
        #expect(result.modelStatus == .used)
    }

    @Test func modelFailuresFallBackWithoutCloudOrImportFailure() async throws {
        let reranker = PhotoSemanticReranker(
            model: StubPhotoSemanticModel(
                status: .available,
                result: .failure(PhotoSemanticModelFailure.guardrail)))

        let result = try await reranker.rerank(evidence: ambiguous, candidates: candidates)

        #expect(result.decisions.map(\.candidateID) == [nil])
        #expect(result.modelStatus == .failed(.guardrail))
    }

    @Test func cancellationRemainsCancellation() async {
        let reranker = PhotoSemanticReranker(
            model: StubPhotoSemanticModel(
                status: .available, result: .failure(CancellationError())))

        await #expect(throws: CancellationError.self) {
            try await reranker.rerank(evidence: ambiguous, candidates: candidates)
        }
    }
}
