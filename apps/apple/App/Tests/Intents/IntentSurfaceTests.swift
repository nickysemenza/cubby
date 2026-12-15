import CubbyKit
import Foundation
import Testing

@testable import Cubby
@testable import CubbyAppCore

@MainActor
@Suite("Audit intent surface", .serialized)
struct AuditIntentSurfaceTests {
    @Test func captureControlOpensCaptureAndPreservesTheOtherTabsHistory() async throws {
        let previous = AppModel.active
        defer { AppModel.active = previous }
        let model = AppModel.preview(signedIn: false, baseURL: URL(string: "https://cubby.example.com")!)
        AppModel.active = model
        model.navigator.section = .search
        model.navigator.paths[.search] = [.entityDetail(.product, id: "PRD-ABCD")]
        model.navigator.paths[.capture] = [.locationPhotoPass(scope: nil)]

        _ = try await OpenCaptureControlIntent().perform()

        #expect(model.navigator.section == .capture)
        #expect(model.navigator.paths[.capture] == [])
        #expect(model.navigator.paths[.search] == [.entityDetail(.product, id: "PRD-ABCD")])
    }

    @Test func captureControlPhotosDestinationSelectsThePhotosTab() async throws {
        let previous = AppModel.active
        defer { AppModel.active = previous }
        let model = AppModel.preview(signedIn: false, baseURL: URL(string: "https://cubby.example.com")!)
        AppModel.active = model
        model.navigator.section = .search
        model.navigator.paths[.search] = [.entityDetail(.product, id: "PRD-ABCD")]
        model.navigator.paths[.photos] = [.entityDetail(.image, id: "IMG-ABCD")]

        _ = try await OpenCaptureControlIntent(target: .photos).perform()

        #expect(model.navigator.section == .photos)
        #expect(model.navigator.paths[.photos] == [])
        #expect(model.navigator.pendingCamera == nil)
        #expect(model.navigator.paths[.search] == [.entityDetail(.product, id: "PRD-ABCD")])
        #expect(CaptureControlDestination.allCases == [.capture, .photos])
    }

    @Test func cookIntentRejectsANonRecipe() async throws {
        let intent = CookRecipeIntent()
        intent.recipe = CubbyEntity(
            row: EntityRow(id: "PRD-2345", title: "Synthetic Jar", subtitle: nil, imageURL: nil, raw: .null),
            kind: .product)

        await #expect(throws: (any Error).self) {
            try await intent.perform()
        }
    }

    private func entity(_ id: String, _ kind: EntityKey, raw: JSONValue = .null) -> CubbyEntity {
        CubbyEntity(
            row: EntityRow(id: id, title: "Synthetic", subtitle: nil, imageURL: nil, raw: raw), kind: kind)
    }

    @Test func countRejectsANonLocationAndOpensTheGuardedRecountForALocation() async throws {
        let wrongKind = CountIntent()
        wrongKind.location = entity("PRD-2345", .product)
        await #expect(throws: (any Error).self) { try await wrongKind.perform() }

        let intent = CountIntent()
        intent.location = entity("LOC-2345", .location)
        #expect(intent.link == .camera(mode: .count, locationId: LocationCode("LOC-2345")))
    }

    @Test func writeIntentsRefuseTheWrongKindBeforeAnyWrite() async throws {
        let meal = LogMealIntent()
        meal.recipe = nil
        meal.name = "  "
        await #expect(throws: (any Error).self) { try await meal.perform() }

        let harvest = LogHarvestIntent()
        harvest.planting = entity("LOC-2345", .location)
        harvest.amount = "2 lb"
        await #expect(throws: (any Error).self) { try await harvest.perform() }
    }

    @Test func harvestWritesAtThePlantingsLocationAndNeedsOne() {
        let placed = EntityRow(
            id: "PLT-2345", title: "Synthetic beans", subtitle: nil, imageURL: nil,
            raw: ["locationId": "LOC-2345"])
        #expect(
            LogHarvestIntent.body(planting: placed, amount: "2 lb", day: "2026-07-01") == [
                "kind": "harvest", "locationId": "LOC-2345", "plantingIds": ["PLT-2345"],
                "observedOn": "2026-07-01", "harvestAmount": "2 lb",
            ])
        let unplaced = EntityRow(
            id: "PLT-2346", title: "Synthetic peas", subtitle: nil, imageURL: nil, raw: ["locationId": .null])
        #expect(LogHarvestIntent.body(planting: unplaced, amount: "1 cup", day: "2026-07-01") == nil)
    }

    @Test func productLocationDistinguishesUnavailableFromEmptyAndRetainsCachedPlacement() {
        func row(result: JSONValue) -> EntityRow {
            EntityRow(
                id: "PRD-2345", title: "Synthetic jar", subtitle: nil, imageURL: nil,
                raw: [
                    "primaryPlacement": ["path": "Stale top-level location"],
                    "fields": [
                        "primaryPlacement": [
                            "current": [
                                "assignment": .null, "controls": ["kind": "readonly", "reason": "computed"],
                            ],
                            "result": result,
                        ]
                    ],
                ])
        }
        let empty = row(result: [
            "kind": "live",
            "decision": ["outcome": ["kind": "empty", "reason": "unset"], "provenance": .null],
        ])
        let missing = row(result: ["kind": "missing"])
        let unsupported = row(result: ["kind": "future-result"])
        let cached = row(
            result: [
                "kind": "cached", "computedAt": "2026-10-25T12:00:00Z", "freshness": "stale",
                "decision": [
                    "outcome": ["kind": "value", "value": ["path": "Home › Pantry"]],
                    "provenance": ["kind": "computed"],
                ],
            ])
        #expect(
            WhereIsProductIntent.placementDescription(for: empty) == "Synthetic jar isn't stocked anywhere.")
        #expect(
            WhereIsProductIntent.placementDescription(for: missing)
                == "Location for Synthetic jar is unavailable.")
        #expect(
            WhereIsProductIntent.placementDescription(for: unsupported)
                == "Location for Synthetic jar is unavailable.")
        #expect(
            WhereIsProductIntent.placementDescription(for: cached) == "Synthetic jar is in Home › Pantry.")
    }

}
