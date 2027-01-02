import CoreGraphics
import CubbyKit
import CubbyKitPhoto
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyPhotoServices

/// The Assign sheet's plan, driven by what the meal lookup and the food check found. No client:
/// these are the rules that decide which record a photo is written to.
@MainActor
@Suite("Photo import plan", .serialized)
struct PhotoImportPlanTests {
    private func item(_ id: String, _ hour: Int?, _ minute: Int = 10) throws -> PhotoSelectionItem {
        let image = try #require(
            CGContext(
                data: nil, width: 2, height: 2, bitsPerComponent: 8, bytesPerRow: 8,
                space: CGColorSpaceCreateDeviceRGB(),
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)?.makeImage())
        let capturedAt = try hour.map { hour in
            let day = try #require(HouseholdDay.date(from: "2026-03-03"))
            return try #require(
                HouseholdDay.calendar.date(bySettingHour: hour, minute: minute, second: 0, of: day))
        }
        let file = try PhotoFile(
            url: URL(fileURLWithPath: "/unused-\(id)"), filename: "\(id).jpg", contentType: "image/jpeg",
            size: 1, width: 2, height: 2, capturedAt: capturedAt)
        return PhotoSelectionItem(file: file, preview: image, id: id)
    }

    private func meal(_ id: String, _ slot: String) -> EntityRow {
        EntityRow(
            id: id, title: "Synthetic \(slot)", subtitle: nil, imageURL: nil,
            raw: ["id": .string(id), "date": "2026-03-03", "mealType": .string(slot)])
    }

    private func manifest(
        _ items: [PhotoSelectionItem], meals: PhotoMealWindow, food: Set<String>? = nil
    ) throws -> PhotoImportManifest {
        let manifest = PhotoImportManifest(
            items: items, analysisStore: try PhotoAnalysisStore.make(inMemory: true))
        manifest.plansMeals = true
        manifest.mealWindow = meals
        for item in items where food?.contains(item.id) ?? true { manifest.foodConfidence[item.id] = 0.9 }
        manifest.placeMeals()
        return manifest
    }

    private func titles(_ manifest: PhotoImportManifest) -> [String: [String]] {
        Dictionary(uniqueKeysWithValues: manifest.planGroups.map { ($0.title, $0.photoIDs.sorted()) })
    }

    @Test func foodPhotosSplitAcrossTheirMealsAndOthersWait() throws {
        let manifest = try manifest(
            [item("lunch", 12), item("dinner", 19), item("dinner-2", 19), item("shelf", 19)],
            meals: .loaded([meal("MEL-A", "lunch"), meal("MEL-B", "dinner")]),
            food: ["lunch", "dinner", "dinner-2"])
        #expect(
            titles(manifest) == [
                "Synthetic lunch": ["lunch"], "Synthetic dinner": ["dinner", "dinner-2"],
            ])
        #expect(manifest.unplacedPhotoIDs == ["shelf"])
    }

    @Test func aFailedLookupProposesNothing() throws {
        let manifest = try manifest([item("dinner", 19)], meals: .failed)
        #expect(manifest.planGroups.isEmpty)
        #expect(manifest.unplacedPhotoIDs == ["dinner"])
    }

    @Test func oneSittingBecomesOneNewMealDatedByItsPhotos() throws {
        let manifest = try manifest([item("a", 19), item("b", 19)], meals: .loaded([]))
        let group = try #require(manifest.planGroups.first)
        #expect(manifest.planGroups.count == 1)
        #expect(group.isNew)
        #expect(group.target == .meal)
        #expect(group.newDay == "2026-03-03")
        #expect(group.photoIDs.count == 2)
    }

    @Test func aMembersPlacementSurvivesAnotherPlan() throws {
        let manifest = try manifest(
            [item("lunch", 12), item("dinner", 19)],
            meals: .loaded([meal("MEL-A", "lunch"), meal("MEL-B", "dinner")]))
        let dinner = try #require(manifest.planGroups.first { $0.title == "Synthetic dinner" })
        manifest.movePhotos(["lunch"], toGroup: dinner.id)
        manifest.placeMeals()
        #expect(titles(manifest) == ["Synthetic dinner": ["dinner", "lunch"]])

        manifest.removeFromPlan(["lunch"])
        manifest.placeMeals()
        #expect(manifest.unplacedPhotoIDs == ["lunch"])
    }

    @Test func aChosenTypeRulesOutEveryOther() throws {
        let manifest = try manifest([item("a", 19)], meals: .loaded([meal("MEL-B", "dinner")]))
        manifest.typeScopes["a"] = .type(.expense)
        #expect(manifest.allows(.expense, for: "a"))
        #expect(!manifest.allows(.meal, for: "a"))
        #expect(manifest.scopedSources == [.expense])
        manifest.placeMeals()
        #expect(manifest.planGroups.isEmpty)

        manifest.typeScopes["a"] = .any
        #expect(manifest.allows(.meal, for: "a"))
        #expect(manifest.scopedSources == nil)
    }

    @Test func saidToBeAMealWithoutLookingLikeFood() throws {
        let manifest = try manifest([item("menu", 19)], meals: .loaded([meal("MEL-B", "dinner")]), food: [])
        #expect(manifest.planGroups.isEmpty)
        manifest.typeScopes["menu"] = .type(.meal)
        manifest.placeMeals()
        #expect(titles(manifest) == ["Synthetic dinner": ["menu"]])
    }

    @Test func anUndatedPhotoNeedsADayBeforeItCanStartAMeal() throws {
        let manifest = try manifest([item("a", nil)], meals: .loaded([]))
        #expect(manifest.planGroups.isEmpty)
        #expect(!manifest.placeInNewMeal(["a"]))
        #expect(manifest.unplacedPhotoIDs == ["a"])
    }

    @Test func twoSittingsInOneSlotAreTwoNewMeals() throws {
        let manifest = try manifest([item("late", 23), item("early", 21)], meals: .loaded([]))
        #expect(manifest.planGroups.map(\.photoIDs) == [["early"], ["late"]])
    }

    @Test func aSittingThatSplitsStartsTwoMeals() throws {
        let manifest = try manifest(
            [item("z", 12, 0), item("b", 12, 50), item("a", 13, 40)], meals: .loaded([]))
        #expect(manifest.planGroups.count == 1)
        manifest.typeScopes["b"] = .type(.expense)
        manifest.placeMeals()
        #expect(manifest.planGroups.map(\.photoIDs) == [["z"], ["a"]])
    }

    @Test func aLaterSittingNeverJoinsAMealAlreadyAssigned() throws {
        let manifest = try manifest(
            [item("a", 11, 0), item("b", 11, 50), item("c", 12, 40)], meals: .loaded([]))
        #expect(manifest.planGroups.count == 1)
        let assigned = manifest.assignments["a"]?.createDraft?.id
        manifest.handedOffPhotoIDs = ["a"]
        manifest.typeScopes["b"] = .type(.expense)
        manifest.placeMeals()
        #expect(manifest.assignments["c"]?.createDraft != nil)
        #expect(manifest.assignments["c"]?.createDraft?.id != assigned)

        // Taken minutes after the assigned one, so it is still that meal.
        manifest.typeScopes["b"] = nil
        manifest.typeScopes["c"] = .type(.expense)
        manifest.placeMeals()
        #expect(manifest.assignments["b"]?.createDraft?.id == assigned)
    }

    @Test func aMealTheMemberJoinedKeepsItsSlotWhenAnEarlierPhotoArrives() throws {
        let manifest = try manifest(
            [item("early", 11, 0), item("noon", 11, 55), item("late", 12, 50), item("stray", 20)],
            meals: .loaded([]), food: ["late"])
        let first = try #require(manifest.planGroups.first)
        manifest.movePhotos(["stray"], toGroup: first.id)
        for id in ["early", "noon"] { manifest.foodConfidence[id] = 0.9 }
        manifest.placeMeals()
        #expect(manifest.planGroups.map(\.title) == [first.title])
        #expect(manifest.unplacedPhotoIDs.isEmpty)
    }

    @Test func returnedPhotosDoNotJoinAnOpenChooser() throws {
        let manifest = try manifest([item("a", 19), item("b", 12)], meals: .loaded([]), food: ["a"])
        manifest.handedOffPhotoIDs = ["a"]
        manifest.selectPhotos(["b"])
        manifest.restoreHandedOff(["a"])
        #expect(manifest.selectedIDs == ["b"])
        #expect(manifest.pendingPhotoIDs.contains("a"))
    }

    @Test func aPhotoMovedIntoANewMealStaysWithItWhenItsSittingGrows() throws {
        let manifest = try manifest(
            [item("first", 19), item("second", 19), item("stray", 12)], meals: .loaded([]),
            food: ["second"])
        let dinner = try #require(manifest.planGroups.first)
        manifest.movePhotos(["stray"], toGroup: dinner.id)
        // Recognised later, and sorts ahead of the photo that started the meal.
        manifest.foodConfidence["first"] = 0.9
        manifest.placeMeals()
        #expect(manifest.planGroups.map { Set($0.photoIDs) } == [["first", "second", "stray"]])
    }

    @Test func aLateIdentityMatchNeverReplacesAMembersPlacement() async throws {
        let manifest = try manifest(
            [item("a", 19), item("b", 12)],
            meals: .loaded([meal("MEL-A", "lunch"), meal("MEL-B", "dinner")]))
        let lunch = try #require(manifest.planGroups.first { $0.title == "Synthetic lunch" })
        let product = try #require(
            manifest.destinationOptions.first { $0.route.kind == .`self` && $0.route.source == .product })
        let candidate = candidate(product, "PRD-1")
        manifest.movePhotos(["a"], toGroup: lunch.id)
        manifest.publishedScores = ["a": ["PRD-1": Self.identity]]
        await manifest.applyRoutingDecisions(
            [Self.decision("a", product, "PRD-1")], candidates: ["PRD-1": candidate],
            client: try makeClient(#"{"ok":true,"data":{}}"#))
        #expect(titles(manifest) == ["Synthetic lunch": ["a", "b"]])
    }

    @Test func aRecordThatHoldsOnePhotoIsNeverGivenTwo() async throws {
        let manifest = try manifest([item("a", 19), item("b", 19)], meals: .idle, food: [])
        let single = try #require(
            manifest.sourceTypeOptions.lazy.compactMap {
                $0.primaryOption(for: self.record, fallbackToFirst: false)
            }
            .first { !$0.route.append && $0.route.enabled && $0.route.kind == .`self` })
        let candidate = candidate(single, record.id)
        await manifest.applyRoutingDecisions(
            ["a", "b"].map { Self.decision($0, single, record.id) }, candidates: [record.id: candidate],
            client: try makeClient(#"{"ok":true,"data":{}}"#))
        #expect(manifest.unplacedPhotoIDs == ["b"])
        #expect(manifest.photoLimit(for: single, row: record, photoIDs: ["b"]) != nil)
        #expect(manifest.photoLimit(for: single, row: record, photoIDs: ["a"]) == nil)
    }

    @Test func aMealLookupMissingRecordsFailsInsteadOfFindingNone() async throws {
        let day = try #require(HouseholdDay.date(from: "2026-03-03"))
        func load(_ data: String) async throws -> [EntityRow] {
            try await PhotoImportManifest.meals(
                from: day, through: day, EntityCatalog[.meal],
                client: makeClient(#"{"ok":true,"data":\#(data)}"#))
        }
        #expect(
            try await load(
                #"{"items":[],"meta":{"pageIndex":0,"pageSize":50,"totalCount":0,"hasNextPage":false}}"#
            ).isEmpty)
        await #expect(throws: PhotoImportManifest.IncompleteMeals.self) {
            try await load(
                #"{"items":[],"meta":{"pageIndex":0,"pageSize":50,"totalCount":1,"hasNextPage":false}}"#)
        }
        await #expect(throws: PhotoImportManifest.IncompleteMeals.self) {
            try await load(
                #"{"items":[],"meta":{"pageIndex":0,"pageSize":50,"totalCount":0,"hasNextPage":true}}"#)
        }
        // One readable identity without a day: it can't be ruled out as the photo's meal.
        await #expect(throws: PhotoImportManifest.IncompleteMeals.self) {
            try await load(
                #"{"items":[{"id":"MEL-1","name":"Synthetic"}],"meta":{"pageIndex":0,"pageSize":50,"totalCount":1,"hasNextPage":false}}"#
            )
        }
    }

    @Test func uploadsOutliveTheSheetOnlyWhileAHandOffUsesThem() throws {
        let manifest = try manifest([item("a", 19)], meals: .idle)
        let client = try makeClient(#"{"ok":true,"data":{}}"#)
        let first = UUID()
        let second = UUID()
        manifest.beginEagerStaging(client: client)
        manifest.beginUploadHandOff(first)
        manifest.beginUploadHandOff(second)
        manifest.endUploadHandOff(first)
        #expect(manifest.isEagerStaging)
        manifest.cancelEagerStaging()
        #expect(manifest.isEagerStaging)
        manifest.endUploadHandOff(second)
        #expect(!manifest.isEagerStaging)

        // With the sheet still open, a hand-off ending leaves the rest uploading.
        manifest.beginEagerStaging(client: client)
        manifest.beginUploadHandOff(first)
        manifest.endUploadHandOff(first)
        #expect(manifest.isEagerStaging)
        manifest.cancelEagerStaging()
        #expect(!manifest.isEagerStaging)
    }

    @Test(arguments: [true, false])
    func commitRecordsPartialCommitsOnStagedImagesExpiredAndGenericErrors(expired: Bool) async throws {
        let count = PhotoImportLimits.maximumItemsPerRequest + 1
        var items: [PhotoSelectionItem] = []
        var preparedByID: [String: (PhotoFile, PhotoLocalAnalysis)] = [:]
        for index in 0..<count {
            let id = "p\(index)"
            let selection = try item(id, 12)
            items.append(selection)
            let file = try PhotoFile(
                url: URL(fileURLWithPath: "/unused-\(id)"), filename: "\(id).jpg",
                contentType: "image/jpeg", size: 1, width: 2, height: 2, capturedAt: nil)
            let analysis = PhotoLocalAnalysis(
                id: id, analyzedAt: Date(timeIntervalSince1970: 0), sha256: "sha-\(id)",
                capturedAt: nil, contentType: "image/jpeg", width: 2, height: 2,
                classifications: [], recognizedText: [],
                featurePrint: PhotoFeaturePrint(revision: "1", data: Data()),
                provenance: PhotoAnalysisProvenance(source: .files, filename: "\(id).jpg"))
            preparedByID[id] = (file, analysis)
        }
        let manifest = PhotoImportManifest(
            items: items, analysisStore: try PhotoAnalysisStore.make(inMemory: true))
        manifest.prepared = preparedByID
        manifest.markSelectedUnattached()
        for index in 0..<count {
            manifest.chooseExisting(ImageCode("IMG-\(index)"), for: "p\(index)")
        }

        let firstChunkIDs = (0..<PhotoImportLimits.maximumItemsPerRequest).map { "\"IMG-\($0)\"" }
            .joined(separator: ", ")
        let commitSuccess =
            """
            {"committedPhotoIds": [\(firstChunkIDs)], "createdDestinations": [], \
            "committedAt": "2026-01-01T00:00:00.000Z"}
            """
        let scripted: [(status: Int, data: Data)]
        if expired {
            scripted = [
                (200, Data(commitSuccess.utf8)),
                (
                    412,
                    Data(
                        #"{"code": "PRECONDITION_FAILED", "reason": "IMAGE_PRECONDITION_FAILED", "message": "stale"}"#
                            .utf8)
                ),
                (200, Data(#"{"items": [], "missing": ["IMG-100"]}"#.utf8)),
            ]
        } else {
            scripted = [
                (200, Data(commitSuccess.utf8)),
                (409, Data(#"{"code": "CONFLICT", "message": "unrelated conflict"}"#.utf8)),
            ]
        }

        let client = try makeScriptedClient(scripted)
        let result = await manifest.commit(photoIDs: nil, client: client)

        #expect(result == nil)
        #expect(manifest.committedPhotoIDs.count == PhotoImportLimits.maximumItemsPerRequest)
        #expect(!manifest.committedPhotoIDs.contains("p100"))
        #expect(manifest.pendingPhotoIDs == ["p100"])
        #expect(manifest.selectedIDs == ["p100"])
        #expect(manifest.progress == (expired ? "Stage again" : "Try again"))
    }

    private let record = EntityRow(
        id: "REC-1", title: "Synthetic record", subtitle: nil, imageURL: nil, raw: ["id": "REC-1"])
    private static let identity = PhotoEvidenceScorer.Score(text: 0, classifier: 0, date: 0, identity: 1)

    private func candidate(_ option: PhotoDestinationOption, _ id: String) -> PhotoImportManifest.Candidate {
        PhotoImportManifest.Candidate(
            option: option,
            row: EntityRow(
                id: id, title: "Synthetic", subtitle: nil, imageURL: nil, raw: ["id": .string(id)]),
            routing: PhotoRoutingCandidate(id: id, routeID: option.id, description: "Synthetic"))
    }

    private static func decision(
        _ photo: String, _ option: PhotoDestinationOption, _ id: String
    ) -> PhotoRoutingDecision {
        PhotoRoutingDecision(photoID: photo, routeID: option.id, candidateID: id, explanation: "Synthetic")
    }

    private func makeClient(_ json: String) throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic-token"), for: "cubby.example")
        return CubbyClient(
            baseURL: try #require(URL(string: "https://cubby.example")),
            credentials: CredentialProvider(host: "cubby.example", store: store),
            session: StubURLProtocol<PhotoImportPlanTests>.session { _ in StubResponse(200, Data(json.utf8)) }
        )
    }

    private func makeScriptedClient(_ responses: [(status: Int, data: Data)]) throws -> CubbyClient {
        let pending = Mutex(responses)
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic-token"), for: "cubby.example")
        return CubbyClient(
            baseURL: try #require(URL(string: "https://cubby.example")),
            credentials: CredentialProvider(host: "cubby.example", store: store),
            session: StubURLProtocol<PhotoImportPlanTests>.session { request in
                let next = pending.withLock { queue -> (status: Int, data: Data)? in
                    queue.isEmpty ? nil : queue.removeFirst()
                }
                guard let next else {
                    Issue.record("Unexpected request: \(request.url?.path ?? "")")
                    return StubResponse(500, Data("{}".utf8))
                }
                return .operation(request, next)
            }
        )
    }
}
