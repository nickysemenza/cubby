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
    ) async throws -> Matcher.Suggestion {
        try await Matcher(search: Maps(venues: venues)).suggest(
            day: day ?? self.day, slot: "dinner", points: points ?? [photo],
            context: context, forNewMeal: forNewMeal)
    }

    @Test func agreementNamesAndLinksTheNewMeal() async throws {
        let suggestion = try await match(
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
        #expect(try await match(venues: [venue(lat: 10.002)], context: context).venues.isEmpty)
        #expect(try await match(venues: [venue("Example Diner")], context: context).venues.isEmpty)
        #expect(
            try await match(
                venues: [venue()], context: context,
                points: [photo, .init(latitude: 10.002, longitude: 20)]
            ).venues.isEmpty)
        #expect(
            try await match(
                venues: [venue()], context: context,
                points: [
                    .init(
                        latitude: 10, longitude: 20,
                        horizontalAccuracy: SharedConstants.mealRestaurantMaxGpsAccuracyMeters + 1)
                ]
            ).venues.isEmpty)
    }

    @Test func twoChargesTwoVenuesAndAmbiguousGroupsRequireChoice() async throws {
        let twoCharges = try await match(
            venues: [venue()], context: try context([charge(), charge("STR-other")]))
        let twoVenues = try await match(
            venues: [venue(), venue(lat: 10.0003)], context: try context([charge()]))
        let ambiguous = try await match(venues: [venue()], context: try context([charge(ambiguous: true)]))
        #expect(twoCharges.charges.count == 2)
        #expect(twoVenues.venues.count == 2)
        #expect(ambiguous.charges.count == 1)
        for suggestion in [twoCharges, twoVenues, ambiguous] {
            #expect(suggestion.requiresChoice)
            #expect(suggestion.automaticVenue == nil)
            #expect(suggestion.automaticCharge == nil)
        }
    }

    @Test func pickingOneOfThePairNeverDropsTheOther() async throws {
        let suggestion = try await match(
            venues: [venue()], context: try context([charge(), charge("STR-other")]))
        var recorded = PhotoMealCard(
            destination: .recorded(mealID: "MEA-fixture", title: "Dinner"), day: day, slot: "dinner",
            photos: []
        ).suggesting(suggestion)
        let onlyVenue = try #require(suggestion.venues.first)
        recorded.toggle(suggestion.charges[1])
        #expect(recorded.venue == onlyVenue)
        #expect(recorded.linkInput(mealID: "MEA-fixture")?.sourceTransactionRecordId == "STR-other")
        recorded.toggle(suggestion.charges[1])
        #expect(recorded.venue == nil && recorded.charge == nil && !recorded.needsOtherPick)
        recorded.toggle(onlyVenue)
        #expect(recorded.charge == nil && recorded.needsOtherPick)

        var new = PhotoMealCard(destination: .new, day: day, slot: "dinner", photos: [])
            .suggesting(suggestion)
        new.toggle(suggestion.charges[0])
        new.toggle(suggestion.charges[0])
        #expect(new.venue == onlyVenue && new.charge == nil)
    }

    @Test func theMealsNameThenARestaurantOverAMarketSettlesTwoMatches() async throws {
        var grocery = venue("Fern Hollow Market", lat: 10.0003)
        grocery.isMarket = true
        var groceryCharge = charge("STR-grocery")
        groceryCharge["displayMerchant"] = "FERN HOLLOW"
        groceryCharge["searchTerms"] = ["FERN HOLLOW"]
        let both = try context([charge(), groceryCharge])
        let restaurant = venue()

        let suggestion = try await match(venues: [grocery, restaurant], context: both)
        #expect(suggestion.automaticVenue == restaurant)
        #expect(suggestion.automaticCharge?.sourceTransactionRecordId == "STR-fixture")
        #expect(!suggestion.requiresChoice)
        #expect(suggestion.venues.count == 2 && suggestion.charges.count == 2)

        let onlyGrocery = try await match(venues: [grocery], context: both)
        #expect(onlyGrocery.automaticVenue == grocery)

        var twoRestaurants = try await match(
            venues: [venue("Fern Hollow", lat: 10.0003), restaurant], context: both)
        #expect(twoRestaurants.requiresChoice)
        twoRestaurants.mealName = "Birthday dinner"
        #expect(twoRestaurants.requiresChoice)
        twoRestaurants.mealName = "Dinner at Fern Hollow"
        #expect(twoRestaurants.automaticCharge?.sourceTransactionRecordId == "STR-grocery")
    }

    @Test func aMealIsNamedAfterAPlaceOnlyWhenTheFirstWordAgrees() {
        #expect(Matcher.isNamed("Juniper", after: "The Juniper – Midtown"))
        #expect(Matcher.isNamed("Lunch at the Juniper", after: "Juniper"))
        #expect(!Matcher.isNamed("Pizza night", after: "Night Market"))
        #expect(!Matcher.isNamed("Dinner", after: "Dinner Bell"))
    }

    @Test func aSuggestionStaysUntilANewAnswerReplacesIt() async throws {
        let suggestion = try await match(venues: [venue()], context: try context([charge()]))
        let photo = PhotoGridAssetItem(id: "photo-fixture", modificationStamp: 0, creationDate: nil)
        let base = PhotoMealCard(destination: .new, day: day, slot: "dinner", photos: [photo])
        let named = base.suggesting(suggestion)
        let input = PhotoMealRestaurantResults.Input(card: base, points: [self.photo])
        let month = Date(timeIntervalSince1970: 0)
        var results = PhotoMealRestaurantResults()
        results.record(named, for: input, in: month)
        #expect(results.isCurrent(input, in: month))

        results.markStale()
        #expect(!results.isCurrent(input, in: month))
        #expect(results.cards(in: month) == [named])
        results.searchFailed(for: input, in: month, availableCharges: ["STR-fixture"])
        #expect(results.cards(in: month) == [named])

        var replaced = results
        replaced.record(base, for: input, in: month)
        #expect(replaced.cards(in: month) == [base])
        var used = results
        used.searchFailed(for: input, in: month, availableCharges: [])
        #expect(used.cards(in: month).isEmpty)
        var moved = results
        moved.searchFailed(
            for: .init(card: base, points: [.init(latitude: 11, longitude: 20)]), in: month,
            availableCharges: ["STR-fixture"])
        #expect(moved.cards(in: month).isEmpty)
        results.keep([], in: month)
        #expect(results.cards(in: month).isEmpty)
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
        let suggestion = try await match(venues: [venue()], context: candidates, day: localDay)
        #expect(suggestion.automaticCharge?.sourceTransactionRecordId == "STR-next")
    }

    @Test func noGPSLeavesTheShelfAloneAndHomeRecipeChangesOnlyTheName() async throws {
        let recipes: [[String: Any]] = (1...6).map {
            ["recipeId": "RCP-\($0)", "name": "Recipe \($0)", "date": "2026-10-0\($0)", "mealType": "dinner"]
        }
        let home = try context([], home: true, recipes: recipes)
        #expect(try await match(venues: [], context: home, points: []).isHome == false)
        let suggestion = try await match(venues: [], context: home)
        var card = PhotoMealCard(destination: .new, day: day, slot: "dinner", photos: []).suggesting(
            suggestion)
        #expect(card.title == "Dinner at home")
        #expect(suggestion.recipes == ["Recipe 6", "Recipe 5", "Recipe 4", "Recipe 3"])
        card.recipeName = suggestion.recipes.first
        #expect(card.createFields() == ["name": .string("Recipe 6")])
    }

    @Test func photographedMealsNameOnlyWhenBlankAndReuseTheLinkKey() async throws {
        let suggestion = try await match(
            venues: [venue()], context: try context([charge()]), forNewMeal: false)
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
        #expect(unnamed.title == "Sample Café – Midtown")
        #expect(unnamed.linkActionTitle == "Name this meal")
        #expect(named.title == "My dinner")
        #expect(named.linkActionTitle == "Link charge")
        let recorded = PhotoMealCard(
            destination: .recorded(mealID: "MEA-fixture", title: "Birthday dinner"),
            day: day, slot: "dinner", photos: []
        ).suggesting(suggestion)
        #expect(recorded.title == "Birthday dinner · Sample Café – Midtown")
        let actionID = UUID()
        let first = try #require(unnamed.linkInput(mealID: unnamed.id, actionID: actionID))
        let retry = try #require(unnamed.linkInput(mealID: unnamed.id, actionID: actionID))
        let later = try #require(unnamed.linkInput(mealID: unnamed.id))
        #expect(later.idempotencyKey != first.idempotencyKey)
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

    @Test func shortenedNamesAgreeWithoutTreatingDifferentNamesAsAliases() {
        #expect(Matcher.agrees("Hazel Juniper", "HAZEL JUNI"))
        #expect(Matcher.agrees("Juniper Hearth", "JUNIPER"))
        #expect(Matcher.agrees("Hazel Juniper Northside", "Hazel Juniper"))
        #expect(!Matcher.agrees("Hazel Juniper", "Hazel Jasmine"))
        #expect(!Matcher.agrees("The Cafe", "Coffee House"))
        #expect(Matcher.agrees("The Café", "THE CAFE"))
    }

    private actor Lookup {
        private(set) var count = 0
        var failFirst: Bool = false
        init(failFirst: Bool = false) { self.failFirst = failFirst }

        func run() throws -> [Matcher.Venue] {
            count += 1
            if failFirst && count == 1 { throw URLError(.timedOut) }
            return []
        }
    }

    @Test func atHomeSkipsMapsForNewAndPhotographedMealsAndUsesNearbyKnownPlaces() async throws {
        let lookup = Lookup()
        let matcher = Matcher(search: PhotoMealMapsSearch { _, _ in try await lookup.run() })
        let atHome = try context([charge()], home: true)
        for forNewMeal in [true, false] {
            let result = try await matcher.suggest(
                day: day, slot: "dinner", points: [photo], context: atHome, forNewMeal: forNewMeal)
            #expect(result.isHome == forNewMeal)
            #expect(result.venues.isEmpty)
        }
        var known = charge()
        known["matchedPlace"] = [
            "placeId": "PLC-example", "name": "Sample Café", "latitude": 10, "longitude": 20,
        ]
        for home in [true, false] {
            let result = try await matcher.suggest(
                day: day, slot: "dinner", points: [photo],
                context: try context([known], home: home), forNewMeal: false)
            let venue = try #require(result.automaticVenue)
            #expect(result.placeID(for: venue, charge: result.automaticCharge) == "PLC-example")
        }
        #expect(await lookup.count == 0)
    }

    @Test func aFailedMapsSearchIsRetriedOnTheNextPassAndAnEmptyResultIsCached() async throws {
        let lookup = Lookup(failFirst: true)
        let matcher = Matcher(search: PhotoMealMapsSearch { _, _ in try await lookup.run() })
        let context = try context([charge()])
        await #expect(throws: URLError.self) {
            try await matcher.suggest(
                day: day, slot: "dinner", points: [photo], context: context, forNewMeal: true)
        }
        for _ in 0..<2 {
            let result = try await matcher.suggest(
                day: day, slot: "dinner", points: [photo], context: context, forNewMeal: true)
            #expect(result.venues.isEmpty)
        }
        #expect(await lookup.count == 2)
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
