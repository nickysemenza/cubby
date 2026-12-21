import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI
import Testing

@testable import CubbyRecordWorkflows

@MainActor
struct WhyThisValueOriginTests {
    private static func decodeOrigin(
        holder: String,
        apply: String,
        fillOnly: Bool = false,
        released: Bool = false,
        at: JSONValue = .null,
        confidence: JSONValue = .null,
        keptAt: JSONValue = .null,
        writer: JSONValue = .null,
        guess: JSONValue = .null
    ) throws -> FieldOrigin {
        try JSONValue.object([
            "holder": .string(holder),
            "at": at,
            "confidence": confidence,
            "keptAt": keptAt,
            "writer": writer,
            "released": .bool(released),
            "apply": .string(apply),
            "fillOnly": .bool(fillOnly),
            "guess": guess,
        ]).decoded(FieldOrigin.self)
    }

    private static func sampleGuess(
        value: JSONValue = .string("SPC-2"),
        confidence: Double = 0.92,
        extra: [String: JSONValue] = [:]
    ) -> JSONValue {
        var object: [String: JSONValue] = [
            "suggestionId": .string("11111111-1111-4111-8111-111111111111"),
            "fingerprint": .string("abcdef0123456789"),
            "value": value,
            "confidence": .number(confidence),
            "runnerUp": .null,
        ]
        for (key, item) in extra {
            object[key] = item
        }
        return .object(object)
    }

    private static func savedEnvelope(_ value: JSONValue = .string("SPC-1")) throws -> FieldEnvelope {
        try #require(
            FieldEnvelope(
                .object([
                    "current": .object([
                        "assignment": .object([
                            "kind": .string("value"),
                            "value": value,
                            "ownership": .object(["kind": .string("record")]),
                        ]),
                        "controls": .object([
                            "kind": .string("editable"),
                            "canSetNone": .bool(true),
                            "canConfirm": .bool(false),
                            "reset": .object(["kind": .string("unavailable")]),
                        ]),
                    ]),
                    "result": .object([
                        "kind": .string("live"),
                        "decision": .object([
                            "outcome": .object([
                                "kind": .string("value"),
                                "value": value,
                            ]),
                            "provenance": .object([
                                "kind": .string("own"),
                                "ownership": .object(["kind": .string("record")]),
                            ]),
                        ]),
                    ]),
                ])))
    }

    private static func emptyEnvelope() throws -> FieldEnvelope {
        try #require(
            FieldEnvelope(
                .object([
                    "current": .object([
                        "assignment": .null,
                        "controls": .object([
                            "kind": .string("editable"),
                            "canSetNone": .bool(false),
                            "canConfirm": .bool(false),
                            "reset": .object(["kind": .string("unavailable")]),
                        ]),
                    ]),
                    "result": .object([
                        "kind": .string("live"),
                        "decision": .object([
                            "outcome": .object([
                                "kind": .string("empty"),
                                "reason": .string("unset"),
                            ]),
                            "provenance": .null,
                        ]),
                    ]),
                ])))
    }

    @Test func originLineNeverClaimsAutoSaveForReviewOrOfferFields() throws {
        let guess = Self.sampleGuess()
        let review = try Self.decodeOrigin(holder: "open", apply: "review", guess: guess)
        let offer = try Self.decodeOrigin(holder: "open", apply: "offer", guess: guess)
        let unknown = try Self.decodeOrigin(holder: "open", apply: "future_policy", guess: guess)
        let auto = try Self.decodeOrigin(holder: "open", apply: "auto", guess: guess)

        let reviewLine = try #require(WhyThisValueView.originLine(review))
        #expect(reviewLine == "Not set. Predictions wait for review.")
        #expect(!reviewLine.contains("85%"))
        #expect(!reviewLine.contains("92%"))

        let offerLine = try #require(WhyThisValueView.originLine(offer))
        #expect(offerLine == "Not set. Predictions are offered in the picker.")
        #expect(!offerLine.contains("85%"))
        #expect(!offerLine.contains("92%"))

        let unknownLine = try #require(WhyThisValueView.originLine(unknown))
        #expect(unknownLine == "Not set.")
        #expect(!unknownLine.contains("85%"))

        let autoLine = try #require(WhyThisValueView.originLine(auto))
        #expect(autoLine == "Not set. Saves automatically at 85% confidence.")
        #expect(!autoLine.contains("92%"))
    }

    @Test func authorityChoicesBlockReviewOnlyUnknownProductAndUnsavedFields() throws {
        let saved = try Self.savedEnvelope()
        let empty = try Self.emptyEnvelope()

        let reviewCubby = try Self.decodeOrigin(holder: "cubby", apply: "review")
        let reviewPerson = try Self.decodeOrigin(holder: "person", apply: "review")
        let unknownCubby = try Self.decodeOrigin(holder: "cubby", apply: "future_policy")
        let productCubby = try Self.decodeOrigin(holder: "cubby", apply: "auto")
        let autoCubby = try Self.decodeOrigin(holder: "cubby", apply: "auto")
        let releasedCubby = try Self.decodeOrigin(holder: "cubby", apply: "auto", released: true)
        let autoPerson = try Self.decodeOrigin(holder: "person", apply: "auto")
        let fillOnlyPerson = try Self.decodeOrigin(holder: "person", apply: "auto", fillOnly: true)

        let choices = { WhyThisValueView.authorityChoices(for: $0, entity: $1, envelope: $2) }
        #expect(choices(reviewCubby, .expense, saved).isEmpty)
        #expect(choices(reviewPerson, .expense, saved).isEmpty)
        #expect(choices(unknownCubby, .expense, saved).isEmpty)
        #expect(choices(productCubby, .product, saved).isEmpty)
        #expect(choices(autoCubby, .expense, empty).isEmpty)
        #expect(choices(autoCubby, .expense, saved) == [.keep, .clear])
        #expect(choices(releasedCubby, .expense, saved) == [.keep])
        #expect(choices(autoPerson, .expense, saved) == [.release])
        #expect(choices(fillOnlyPerson, .expense, saved).isEmpty)
    }

    @Test func reviewPredictionAppearsForDirectSavedOverrideWithResolvedLinkAndMetadata() throws {
        let field = try #require(EntityCatalog[.expense].field("spendingCategoryId"))
        let guess = Self.sampleGuess(
            value: .string("SPC-2"),
            confidence: 0.92,
            extra: [
                "predictedAt": .string("2026-12-20T18:00:00Z"),
                "model": .string("gpt-5-mini"),
            ])
        let origin = try Self.decodeOrigin(holder: "person", apply: "review", guess: guess)

        let prediction = try #require(
            WhyThisValueView.reviewPrediction(
                origin,
                field: field,
                referenceName: { entity, id in
                    entity == .spendingCategory && id == "SPC-2" ? "Groceries" : nil
                }))

        #expect(prediction.heading == "Review prediction")
        #expect(
            prediction.displayValue
                == .reference(entity: .spendingCategory, id: "SPC-2", label: "Groceries"))
        #expect(prediction.metadata == ["Dec 20", "gpt-5-mini", "92% sure"])
        #expect(!prediction.metadata.contains("abcdef0123456789"))
        #expect(!prediction.metadata.contains("11111111-1111-4111-8111-111111111111"))
    }

    @Test func unscoredPredictionKeepsTheModelWithoutDisplayingZeroPercent() throws {
        let field = try #require(EntityCatalog[.expense].field("spendingCategoryId"))
        let guess = Self.sampleGuess(
            value: .string("SPC-2"), confidence: 0,
            extra: ["model": .string("Synthetic chat"), "unscored": .bool(true)])
        let origin = try Self.decodeOrigin(holder: "open", apply: "review", guess: guess)
        let prediction = try #require(WhyThisValueView.reviewPrediction(origin, field: field))
        #expect(prediction.metadata == ["Synthetic chat"])
    }

    @Test func reviewPredictionHidesRawIDsAndFormatsEnumLabels() throws {
        let refField = try #require(EntityCatalog[.expense].field("spendingCategoryId"))
        let uuidValue = "22222222-2222-4222-8222-222222222222"
        let unlinkedGuess = Self.sampleGuess(
            value: .string(uuidValue),
            confidence: 0.64,
            extra: ["label": .string(uuidValue)])
        let unlinkedOrigin = try Self.decodeOrigin(holder: "person", apply: "review", guess: unlinkedGuess)
        let unlinkedPrediction = try #require(
            WhyThisValueView.reviewPrediction(
                unlinkedOrigin,
                field: refField))
        #expect(unlinkedPrediction.displayValue == .text(EntityCatalog[.spendingCategory].linkedRecordLabel))
        #expect(unlinkedPrediction.metadata == ["64% sure"])

        let enumField = try #require(EntityCatalog[.vendor].field("itemizationExpectation"))
        let enumGuess = Self.sampleGuess(value: .string("required"), confidence: 0.99)
        let enumOrigin = try Self.decodeOrigin(holder: "open", apply: "review", guess: enumGuess)
        let enumPrediction = try #require(
            WhyThisValueView.reviewPrediction(enumOrigin, field: enumField))
        #expect(enumPrediction.displayValue == .text("Expected"))
        #expect(enumPrediction.metadata == ["99% sure"])
    }

    @Test func reviewPredictionCardRendersHeadlessly() throws {
        let card = ReviewPredictionCard(
            prediction: .init(
                heading: "Review prediction",
                displayValue: .text("Groceries"),
                metadata: ["Dec 20", "gpt-5-mini", "92% sure"],
                run: "RUN-4K7M")
        )
        .frame(width: 320)
        .environment(AppModel.preview(signedIn: true))
        let image = try #require(ImageRenderer(content: card).cgImage)
        #expect(image.width == 320)
        #expect(image.height > 0)
    }

    @Test func reviewPredictionIncludesValidatedRunLinkAndPolicyHeading() throws {
        let field = try #require(EntityCatalog[.expense].field("spendingCategoryId"))
        let validGuess = Self.sampleGuess(
            value: .string("SPC-2"),
            confidence: 0,
            extra: [
                "model": .string("Synthetic chat"),
                "unscored": .bool(true),
                "run": .string("RUN-4K7M"),
            ])
        let reviewOrigin = try Self.decodeOrigin(holder: "open", apply: "review", guess: validGuess)
        let review = try #require(WhyThisValueView.reviewPrediction(reviewOrigin, field: field))
        #expect(review.heading == "Review prediction")
        #expect(review.run == "RUN-4K7M")
        #expect(review.metadata == ["Synthetic chat"])

        let offerOrigin = try Self.decodeOrigin(holder: "open", apply: "offer", guess: validGuess)
        let offer = try #require(WhyThisValueView.reviewPrediction(offerOrigin, field: field))
        #expect(offer.heading == "Prediction")
        #expect(offer.run == "RUN-4K7M")

        let invalidRunGuess = Self.sampleGuess(
            value: .string("SPC-2"),
            confidence: 0.9,
            extra: ["run": .string("EXP-4K7M")])
        let invalidOrigin = try Self.decodeOrigin(holder: "open", apply: "review", guess: invalidRunGuess)
        let invalid = try #require(WhyThisValueView.reviewPrediction(invalidOrigin, field: field))
        #expect(invalid.run == nil)
    }

    @Test func originLineSuppressesNotSetWhenEnvelopeResolvedByInheritance() throws {
        let guess = Self.sampleGuess()
        let openOrigin = try Self.decodeOrigin(holder: "open", apply: "review", guess: guess)
        let inherited = try #require(
            FieldEnvelope(
                .object([
                    "current": .object([
                        "assignment": .object(["kind": .string("inherit")]),
                        "controls": .object([
                            "kind": .string("editable"),
                            "canSetNone": .bool(false),
                            "canConfirm": .bool(false),
                            "reset": .object(["kind": .string("unavailable")]),
                        ]),
                    ]),
                    "result": .object([
                        "kind": .string("live"),
                        "decision": .object([
                            "outcome": .object(["kind": .string("value"), "value": .string("SPC-1")]),
                            "provenance": .object([
                                "kind": .string("inherited"),
                                "source": .object([
                                    "entityKind": .string("purchase"),
                                    "entityId": .string("PUR-4K7M"),
                                    "name": .string("Synthetic order"),
                                ]),
                            ]),
                        ]),
                    ]),
                ])))
        #expect(WhyThisValueView.originLine(openOrigin, envelope: inherited) == nil)
        let empty = try Self.emptyEnvelope()
        #expect(
            WhyThisValueView.originLine(openOrigin, envelope: empty)
                == "Not set. Predictions wait for review.")
    }

    @Test func authorityChoicesSuppressDuplicateReleaseWhenResetIsAvailable() throws {
        let resettable = try #require(
            FieldEnvelope(
                .object([
                    "current": .object([
                        "assignment": .object([
                            "kind": .string("value"),
                            "value": .string("plumbing"),
                            "ownership": .object(["kind": .string("record")]),
                        ]),
                        "controls": .object([
                            "kind": .string("editable"),
                            "canSetNone": .bool(false),
                            "canConfirm": .bool(false),
                            "reset": .object([
                                "kind": .string("available"),
                                "preview": .object(["kind": .string("not_loaded")]),
                            ]),
                        ]),
                    ]),
                    "result": .object([
                        "kind": .string("live"),
                        "decision": .object([
                            "outcome": .object(["kind": .string("value"), "value": .string("plumbing")]),
                            "provenance": .object([
                                "kind": .string("own"),
                                "ownership": .object(["kind": .string("record")]),
                            ]),
                        ]),
                    ]),
                ])))
        let autoPerson = try Self.decodeOrigin(holder: "person", apply: "auto")
        #expect(
            WhyThisValueView.authorityChoices(for: autoPerson, entity: .expense, envelope: resettable).isEmpty
        )
    }
}
