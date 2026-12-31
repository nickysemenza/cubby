import CubbyKit
import Foundation
import Testing

@testable import CubbyAppCore
@testable import CubbyPhotoServices

@Suite("Restaurant suggestions for meal photos")
struct PhotoMealRestaurantMatcherTests {
    typealias Matcher = PhotoMealRestaurantMatcher
    typealias Point = LibraryAssetMetadata.Location

    private struct Maps: PhotoMealPlaceSearching {
        let venues: [Matcher.Venue]

        func search(_ term: String, near point: Point) async throws -> [Matcher.Venue] { venues }
    }

    private let photo = Point(latitude: 10, longitude: 20, horizontalAccuracy: 8)
    private let day = "2026-10-12"

    private func venue(_ name: String = "Sample Café – Midtown", lat: Double = 10) -> Matcher.Venue {
        .init(name: name, point: .init(latitude: lat, longitude: 20), city: "Midtown")
    }

    private func charge(_ id: String = "STR-fixture", date: String? = nil, ambiguous: Bool = false)
        -> [String: Any]
    {
        [
            "sourceTransactionRecordId": id, "statementDate": date ?? day, "amount": 24.5,
            "displayMerchant": "Sample Cafe #12", "searchTerms": ["Sample Cafe #12"],
            "accountLabel": NSNull(),
            "matchedPlace": NSNull(), "ambiguousGroupKey": ambiguous ? "fixture-group" as Any : NSNull(),
        ]
    }

    private func context(
        _ charges: [[String: Any]], home: Bool = false, recipes: [[String: Any]] = []
    ) throws -> Matcher.Context {
        let object: [String: Any] = [
            "charges": charges, "linkedMealsNeedingInfo": [],
            "home": home
                ? ["lat": 10, "lng": 20, "radiusMeters": SharedConstants.mealHomeFallbackRadiusMeters]
                : NSNull(),
            "recentRecipes": recipes,
        ]
        return try JSONDecoder().decode(
            Matcher.Context.self, from: JSONSerialization.data(withJSONObject: object))
    }

    private func match(
        venues: [Matcher.Venue], context: Matcher.Context, points: [Point]? = nil,
        day: String? = nil, forNewMeal: Bool = true
    ) async -> Matcher.Suggestion {
        await Matcher(search: Maps(venues: venues)).suggest(
            day: day ?? self.day, slot: "dinner", points: points ?? [photo],
            context: context, forNewMeal: forNewMeal)
    }

    @Test func agreementNamesAndLinksTheNewMeal() async throws {
        let suggestion = await match(
            venues: [venue()], context: try context([charge()]),
            points: [photo, .init(latitude: 10.0001, longitude: 20)])
        let card = PhotoMealCard(
            destination: .new, day: day, slot: "dinner",
            photos: [
                .init(id: "photo-fixture", modificationStamp: 0, creationDate: nil)
            ]
        ).suggesting(suggestion)
        #expect(card.title == "Sample Café – Midtown")
        let fields = card.createFields()
        #expect(fields["name"] == .string("Sample Café – Midtown"))
        #expect(fields["mealKind"] == .string("eating_out"))
        #expect(fields["sourceTransactionRecordId"] == .string("STR-fixture"))
        #expect(fields["restaurantPlace"]?["name"] == .string("Sample Café – Midtown"))
        #expect(card.draftKey == "shelf:2026-10-12:dinner:photo-fixture")

        var optedOut = card
        optedOut.venue = nil
        optedOut.charge = nil
        #expect(optedOut.createFields().isEmpty)
    }

    @Test func distanceNameAndSittingMustAgree() async throws {
        let context = try context([charge()])
        #expect(await match(venues: [venue(lat: 10.002)], context: context).venues.isEmpty)
        #expect(await match(venues: [venue("Sample Diner")], context: context).venues.isEmpty)
        #expect(
            await match(
                venues: [venue()], context: context,
                points: [photo, .init(latitude: 10.002, longitude: 20)]
            ).venues.isEmpty)
        #expect(
            await match(
                venues: [venue()], context: context,
                points: [
                    .init(
                        latitude: 10, longitude: 20,
                        horizontalAccuracy: SharedConstants.mealRestaurantMaxGpsAccuracyMeters + 1)
                ]
            ).venues.isEmpty)
    }

    @Test func twoChargesTwoVenuesAndAmbiguousGroupsRequireChoice() async throws {
        let twoCharges = await match(
            venues: [venue()], context: try context([charge(), charge("STR-other")]))
        let twoVenues = await match(venues: [venue(), venue(lat: 10.0003)], context: try context([charge()]))
        let ambiguous = await match(venues: [venue()], context: try context([charge(ambiguous: true)]))
        #expect(twoCharges.charges.count == 2)
        #expect(twoVenues.venues.count == 2)
        #expect(ambiguous.charges.count == 1)
        for suggestion in [twoCharges, twoVenues, ambiguous] {
            #expect(suggestion.requiresChoice)
            #expect(suggestion.automaticVenue == nil)
            #expect(suggestion.automaticCharge == nil)
        }
    }

    @Test func dayAfterMatchesAndTravelUsesTheSittingDay() async throws {
        let capture = try #require(ISO8601DateFormatter().date(from: "2026-10-12T02:00:00Z"))
        let zone = try #require(TimeZone(identifier: "Asia/Tokyo"))
        let localDay = PlainDate(capture, in: zone).rawValue
        #expect(localDay == "2026-10-12")
        #expect(PlainDate(capture, in: HouseholdDay.timeZone).rawValue == "2026-10-11")
        let candidates = try context([
            charge("STR-next", date: "2026-10-13"), charge("STR-prior", date: "2026-10-11"),
            charge("STR-later", date: "2026-10-14"),
        ])
        let suggestion = await match(venues: [venue()], context: candidates, day: localDay)
        #expect(suggestion.automaticCharge?.sourceTransactionRecordId == "STR-next")
    }

    @Test func noGPSLeavesTheShelfAloneAndHomeRecipeChangesOnlyTheName() async throws {
        let recipes: [[String: Any]] = (1...6).map {
            ["recipeId": "RCP-\($0)", "name": "Recipe \($0)", "date": "2026-10-0\($0)", "mealType": "dinner"]
        }
        let home = try context([], home: true, recipes: recipes)
        #expect(await match(venues: [], context: home, points: []).isHome == false)
        let suggestion = await match(venues: [], context: home)
        var card = PhotoMealCard(destination: .new, day: day, slot: "dinner", photos: []).suggesting(
            suggestion)
        #expect(card.title == "Dinner at home")
        #expect(suggestion.recipes == ["Recipe 6", "Recipe 5", "Recipe 4", "Recipe 3"])
        card.recipeName = suggestion.recipes.first
        #expect(card.createFields() == ["name": .string("Recipe 6")])
    }

    @Test func photographedMealsNameOnlyWhenBlankAndReuseTheLinkKey() async throws {
        let suggestion = await match(venues: [venue()], context: try context([charge()]), forNewMeal: false)
        let unnamed = PhotoMealCard(
            destination: .linked(
                mealID: "MEA-fixture", title: "Dinner", storedName: nil,
                placeID: nil, chargeID: nil),
            day: day, slot: "dinner", photos: []
        ).suggesting(suggestion)
        let named = PhotoMealCard(
            destination: .linked(
                mealID: "MEA-other", title: "Dinner", storedName: "My dinner",
                placeID: nil, chargeID: nil),
            day: day, slot: "dinner", photos: []
        ).suggesting(suggestion)
        #expect(unnamed.title == "Name this Sample Café – Midtown")
        #expect(named.title == "Link charge")
        let first = try #require(unnamed.linkInput(mealID: unnamed.id))
        let retry = try #require(unnamed.linkInput(mealID: unnamed.id))
        #expect(first.idempotencyKey == retry.idempotencyKey)
        #expect(first == retry)
        let encoder = JSONEncoder()
        let firstBody = try JSONDecoder().decode(JSONValue.self, from: encoder.encode(first))
        let namedInput = try #require(named.linkInput(mealID: named.id))
        let namedBody = try JSONDecoder().decode(JSONValue.self, from: encoder.encode(namedInput))
        #expect(firstBody["setName"] == .string("Sample Café – Midtown"))
        #expect(namedBody["setName"] == nil)
        #expect(first.idempotencyKey != namedInput.idempotencyKey)
    }

    @MainActor
    @Test func undoBeforeSendingEvenWhenTheDelayFinishes() async {
        var sends = 0
        let (permission, resume) = AsyncStream<Void>.makeStream()
        let pending = PhotoMealLinkDelay.schedule(
            wait: {
                for await _ in permission { break }
            }, send: { sends += 1 })
        pending.cancel()
        resume.yield(())
        resume.finish()
        await pending.value
        #expect(sends == 0)

        let accepted = PhotoMealLinkDelay.schedule(wait: {}, send: { sends += 1 })
        await accepted.value
        #expect(sends == 1)
    }
}
