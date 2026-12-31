import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

private typealias MemberPhotoStub = StubURLProtocol<MemberPhotoAndTimelineQueryTests>

/// Synthetic roster & timeline query tests (no household data).
@Suite("Member photos and timeline bounds", .serialized)
@MainActor
struct MemberPhotoAndTimelineQueryTests {
    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: MemberPhotoStub.session())
    }

    @Test("MemberPhotoStore loads once per session and resets on rebind")
    func memberPhotoStoreLoadsOnceAndResets() async throws {
        defer { MemberPhotoStub.handler.withLock { $0 = nil } }
        let hits = Mutex(0)
        MemberPhotoStub.handler.withLock {
            $0 = { _ in
                hits.withLock { $0 += 1 }
                let body = """
                    {
                      "users": [
                        {
                          "id": "usr_1",
                          "name": "Avery Lane",
                          "email": "avery@example.test",
                          "image": "https://cdn.example.test/avery.jpg",
                          "ledgerParty": { "shortcode": "LPY-4K7M", "name": "Avery Lane" }
                        },
                        {
                          "id": "usr_2",
                          "name": "Blake Moss",
                          "email": "blake@example.test",
                          "image": "/avatars/blake.png",
                          "ledgerParty": { "shortcode": "LPY-ABCD", "name": "Blake Moss" }
                        },
                        {
                          "id": "usr_3",
                          "name": "Casey",
                          "email": "casey@example.test",
                          "image": null,
                          "ledgerParty": { "shortcode": "LPY-9999", "name": "Casey" }
                        }
                      ],
                      "parties": []
                    }
                    """
                return (200, Data(body.utf8))
            }
        }

        let client = try makeClient()
        let store = MemberPhotoStore()
        await store.loadOnce(client: client)
        await store.loadOnce(client: client)

        #expect(hits.withLock { $0 } == 1)
        #expect(store.photoURL(for: "LPY-4K7M")?.absoluteString == "https://cdn.example.test/avery.jpg")
        #expect(store.photoURL(for: "LPY-ABCD")?.absoluteString == "http://localhost:3000/avatars/blake.png")
        #expect(store.photoURL(for: "LPY-9999") == nil)
        #expect(store.photoURL(for: nil) == nil)

        store.reset()
        #expect(store.photoURL(for: "LPY-4K7M") == nil)
        await store.loadOnce(client: client)
        #expect(hits.withLock { $0 } == 2)
    }

    @Test("EntityTimelineQuery uses HouseholdDay and clamps From/To bounds")
    func timelineQueryBoundsAndHouseholdDay() throws {
        // 2026-06-15T02:30:00Z is still 2026-06-14 in America/Los_Angeles (household timezone).
        let instant = try #require(ISO8601DateFormatter().date(from: "2026-06-15T02:30:00Z"))
        let expectedHouseholdDay = HouseholdDay.string(for: instant)
        #expect(expectedHouseholdDay == "2026-06-14")

        // Initial From clamps to To when To is earlier than household today.
        let pastTo = EntityTimelineQuery(to: "2026-01-10")
        #expect(pastTo.initialFromDate(now: instant) == "2026-01-10")

        // Initial To clamps to From when From is later than household today.
        let futureFrom = EntityTimelineQuery(from: "2026-09-01")
        #expect(futureFrom.initialToDate(now: instant) == "2026-09-01")

        // Setting From past To clamps To and resets pageIndex.
        let clampedTo = EntityTimelineQuery(from: "2026-02-01", to: "2026-02-10", pageIndex: 3)
            .settingFrom("2026-03-01")
        #expect(clampedTo.from == "2026-03-01")
        #expect(clampedTo.to == "2026-03-01")
        #expect(clampedTo.pageIndex == 0)

        // Setting To before From clamps From and resets pageIndex.
        let clampedFrom = EntityTimelineQuery(from: "2026-05-10", to: "2026-05-20", pageIndex: 2)
            .settingTo("2026-04-01")
        #expect(clampedFrom.from == "2026-04-01")
        #expect(clampedFrom.to == "2026-04-01")
        #expect(clampedFrom.pageIndex == 0)
    }
}
