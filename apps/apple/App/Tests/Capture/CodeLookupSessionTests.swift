import CubbyKit
import Testing

@testable import Cubby

@MainActor
@Suite("Code lookup session", .timeLimit(.minutes(1)))
struct CodeLookupSessionTests {
    @Test func busyReadCanBeRetriedAndFailureClearsThePreviousResult() async throws {
        let first = Gate()
        defer { first.open() }
        let service = LookupStub(gate: first)
        let lookup = CodeLookupSession(context: "test.codeLookup")

        let request = try #require(lookup.read("012345678905", service: service) { _ in false })
        await first.arrivals()
        let ignored = lookup.read("second", service: service) { _ in false }
        #expect(ignored == nil)
        first.open()
        await request.value

        let retry = try #require(lookup.read("second", service: service) { _ in false })
        await retry.value
        #expect(lookup.outcome == .text("second"))

        let failed = try #require(lookup.read("9780140328721", service: service) { _ in false })
        #expect(lookup.outcome == nil)
        await failed.value
        #expect(lookup.outcome == nil)
        #expect(lookup.error != nil)
    }

    @Test func cancellingReadPreventsLateNavigationEvenWhenTheServiceFinishes() async throws {
        let gate = Gate()
        defer { gate.open() }
        let service = LookupStub(gate: gate)
        let lookup = CodeLookupSession(context: "test.codeLookup")
        var navigated = false

        let request = try #require(
            lookup.read("012345678905", service: service) { _ in
                navigated = true
                return true
            })
        await gate.arrivals()
        lookup.cancelLookup()
        let next = try #require(lookup.read("new search", service: service) { _ in false })
        await next.value
        gate.open()
        await request.value

        #expect(!navigated)
        #expect(!lookup.resolving)
        #expect(lookup.outcome == .text("new search"))
        #expect(lookup.error == nil)
    }

    private nonisolated struct LookupStub: LookupService {
        let gate: Gate

        func products(matchingBarcode gtin: String) async throws -> [EntityRow] {
            if gtin.hasSuffix("9780140328721") { throw Failure.unavailable }
            await gate.hold()
            return []
        }

        func lookupUPC(_ upc: String) async throws -> UpcLookupOutputValue? { nil }

        enum Failure: Error {
            case unavailable
        }
    }
}
