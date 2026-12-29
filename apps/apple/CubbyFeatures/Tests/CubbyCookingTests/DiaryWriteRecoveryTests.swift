import CubbyAppCore
import CubbyKit
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyCooking

@Suite(.serialized)
@MainActor
struct DiaryWriteRecoveryTests {
    @Test func coachingDecisionSendsThePreviewFingerprintWithTheEditedValues() throws {
        let fingerprint = String(repeating: "b", count: 64)
        let input = DecideCoachingCheckInInput(
            memberId: "person-a",
            checkInDate: PlainDate(rawValue: "2027-01-04"),
            expectedPreviewFingerprint: fingerprint, decision: .edit, editedTargetKcal: 2300,
            editedProteinG: 160, reason: .value("Example edit"))
        let payload = try JSONValue(encoding: input)
        #expect(payload["expectedPreviewFingerprint"] == .string(fingerprint))
        #expect(payload["editedTargetKcal"] == .number(2300))
        #expect(payload["editedProteinG"] == .number(160))
        #expect(payload["reason"] == .string("Example edit"))
    }

    @Test(arguments: [false, true])
    func preparationWritesSendTheReviewedRevision(hasTargetMeal: Bool) async throws {
        let operation = hasTargetMeal ? "meal.savePreparation" : "diary.savePreparation"
        let requests = Mutex<[JSONValue]>([])
        let model = try makeModel { request in
            guard request.url?.lastPathComponent == operation,
                let body = StubNetworking.operationInput(of: request)
            else { throw URLError(.unsupportedURL) }
            requests.withLock { $0.append(body) }
            return .operation(
                request, (409, Data(#"{"code":"CONFLICT","message":"Preparation changed."}"#.utf8)))
        }
        let revision = String(repeating: "a", count: 64)
        await #expect(throws: CubbyAPIError.self) {
            try await model.savePreparationPortions(
                mealRecipeID: "example-preparation", expectedRevision: revision, targetSlot: .lunch,
                targetMealID: hasTargetMeal ? "MEL-0001" : nil,
                portions: [("person-a", (80, "g"), nil)])
        }
        let inputs = requests.withLock { $0 }
        try #require(inputs.count == 1)
        #expect(inputs[0]["expectedRevision"] == .string(revision))
        let portions = inputs[0][hasTargetMeal ? "changes" : "portions"]?.arrayValue
        #expect(portions?.first?["mealId"] == (hasTargetMeal ? .string("MEL-0001") : nil))
    }

    @Test func excludingOneDinerKeepsTheOtherDinersOriginalOwnership() throws {
        let first = try #require(
            DiaryLogDraft(food: Self.selection(id: "entry-a").food, personID: "person-a"))
        let second = try #require(
            DiaryLogDraft(food: Self.selection(id: "entry-b").food, personID: "person-b"))
        let people = ["person-a", "person-b"]

        #expect(
            DiaryMoveCopySheet.draftsForBoth([first], originals: [first, second], people: people) == [first])
        let shared = DiaryMoveCopySheet.draftsForBoth([first], originals: [first], people: people)
        #expect(shared.map(\.personID) == people)
        #expect(Set(shared.map(\.id)).count == 2)
    }

    @Test func anExplicitRejectionLeavesOnlyUnmovedEntriesForTheSameDestination() async throws {
        let requests = Mutex<[JSONValue]>([])
        let model = try makeModel { request in
            guard request.url?.lastPathComponent == "diary.move",
                let body = StubNetworking.operationInput(of: request)
            else { throw URLError(.resourceUnavailable) }
            let attempt = requests.withLock {
                $0.append(body)
                return $0.count
            }
            if attempt == 2 {
                return .operation(
                    request, (409, Data(#"{"code":"CONFLICT","message":"Try this entry again."}"#.utf8)))
            }
            let entryID = body["entry"]?["id"]?.stringValue ?? ""
            let createdMeal = attempt == 1 ? "true" : "false"
            return .operation(
                request,
                (
                    200,
                    Data(
                        """
                        {"entryKind":"food","id":"\(entryID)","mealRecipeId":null,"ledgerPartyId":"person-a",
                         "fromMealId":"MEL-0001","toMealId":"MEL-0002","date":"2027-01-04","mealType":"lunch",
                         "createdMeal":\(createdMeal),"intakeIntent":"logged","intakeState":"logged",
                         "intakeSource":"explicit","nextTransitionAt":null}
                        """.utf8)
                ))
        }
        let entries = try ["entry-a", "entry-b", "entry-c"].map(Self.selection)
        do {
            try await model.moveEntries(entries, to: "2027-01-04", slot: .lunch, targetMealID: nil)
            Issue.record("Expected the second move to be rejected.")
        } catch let interruption as NutritionDiaryModel.InterruptedMove {
            #expect(interruption.movedCount == 1)
            #expect(interruption.destinationID == "MEL-0002")
            #expect(!interruption.outcomeNeedsVerification)
            #expect(!model.isMutating)
            try await model.moveEntries(
                Array(entries.dropFirst(interruption.movedCount)), to: "2027-01-04", slot: .lunch,
                targetMealID: interruption.destinationID)
        }
        let inputs = requests.withLock { $0 }
        let entryIDs = inputs.map { $0["entry"]?["id"]?.stringValue }
        let destinationIDs = inputs.map { $0["targetMealId"]?.stringValue }
        #expect(entryIDs == ["entry-a", "entry-b", "entry-b", "entry-c"])
        #expect(destinationIDs == [nil, "MEL-0002", "MEL-0002", "MEL-0002"])
    }

    @Test func mealPreviewReadsTheNextPageEvenWhenTheFirstPageIsShort() async throws {
        let pages = Mutex<[JSONValue?]>([])
        let model = try makeModel { request in
            guard request.url?.lastPathComponent == "entity.list" else { throw URLError(.unsupportedURL) }
            let page = StubNetworking.operationInput(of: request)?["pagination"]?["pageIndex"]
            pages.withLock { $0.append(page) }
            switch page {
            case .number(0):
                return .operation(
                    request,
                    (
                        200,
                        Data(
                            #"""
                            {"items":[{"id":"MEL-0001"}],"meta":{"pageIndex":0,"pageSize":20,"hasNextPage":true}}
                            """#.utf8)
                    ))
            case .number(1):
                return .operation(
                    request,
                    (
                        200,
                        Data(
                            #"""
                            {"items":[{"id":"MEL-0002"}],"meta":{"pageIndex":1,"pageSize":20,"hasNextPage":false}}
                            """#.utf8)
                    ))
            default:
                throw URLError(.badServerResponse)
            }
        }
        let meals = try await model.previewMeals(on: "2027-01-04")
        #expect(meals.map(\.id) == ["MEL-0001", "MEL-0002"])
        #expect(pages.withLock { $0 } == [.number(0), .number(1)])
    }

    @Test func aFailedDateChangeDropsThePreviousDiaryButASameDayFailureRetainsIt() async throws {
        let model = try makeModel { _ in throw URLError(.resourceUnavailable) }
        let summary = try JSONDecoder.cubby().decode(
            MealNutritionOut.self,
            from: Data(
                #"""
                {"asOf":"2027-01-03T12:00:00Z","nextTransitionAt":null,"meals":[],"people":[]}
                """#.utf8))
        model.summaryLoad.apply(.success(summary))

        await model.load(day: "2027-01-03")
        #expect(model.summary == summary)
        #expect(model.summaryLoad.failure != nil)

        await model.load(day: "2027-01-04")
        #expect(model.day == "2027-01-04")
        #expect(model.summary == nil)
        #expect(model.summaryLoad.failure != nil)
    }

    @Test(arguments: [("de_DE", "154,3"), ("en_US", "154.3"), ("ar_EG", "١٥٤٫٣")])
    func coachingDecimalAcceptsTheLocaleSeparatorAndConsumesTheWholeInput(localeID: String, text: String) {
        let locale = Locale(identifier: localeID)
        #expect(CoachingFormat.parseDecimal(text, locale: locale) == 154.3)
        #expect(CoachingFormat.parseDecimal(text + "x", locale: locale) == nil)
        #expect(CoachingFormat.parseDecimal("NaN", locale: locale) == nil)
        #expect(CoachingFormat.parseDecimal("∞", locale: locale) == nil)
    }

    private func makeModel(_ answer: @escaping StubNetworking.Answer) throws -> NutritionDiaryModel {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("synthetic"), for: "example.invalid")
        return NutritionDiaryModel(
            day: "2027-01-03",
            client: CubbyClient(
                baseURL: URL(string: "https://example.invalid")!,
                credentials: CredentialProvider(host: "example.invalid", store: store),
                session: StubURLProtocol<Self>.session(answer)),
            onMealMutation: {})
    }

    private static func selection(id: String) throws -> DiaryEntrySelection {
        let unavailable = #"{"status":"unavailable","reason":"no_data"}"#
        let food = try JSONDecoder.cubby().decode(
            MealNutritionFood.self,
            from: Data(
                """
                {"sourceKind":"manual","id":"\(id)","name":"Example food","isEstimate":false,
                 "meal":{"id":"MEL-0001","displayName":"Lunch","name":"Lunch","date":"2027-01-03",
                   "fields":{"mealType":"lunch"}},
                 "grams":null,"weight":\(unavailable),"batchShare":\(unavailable),
                 "totals":{"cost":\(unavailable),"nutrition":{},"macros":{
                   "calories":\(unavailable),"protein":\(unavailable),"carbs":\(unavailable),
                   "fat":\(unavailable),"partial":true}},
                 "intakeState":"logged","intakeIntent":null,"intakeSource":"explicit","nextTransitionAt":null,
                 "amount":null,"nutrients":{"kcal":80}}
                """.utf8))
        return DiaryEntrySelection(food: food, personID: "person-a")
    }
}
