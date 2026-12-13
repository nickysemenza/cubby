import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// Shared with `apps/web/src/lib/display-format.unit.test.ts`: both clients render a field's
/// display format identically (`packages/shared/golden-vectors/display-format.json`).
/// The Rust tests own the rules; these check the UniFFI bindings against the same vectors.
@Suite("ValueFormat")
struct ValueFormatTests {
    private struct MoneyVector: Decodable {
        let value: Double
        let out: String
    }
    private struct DateVector: Decodable {
        let `in`: String
        let out: String
    }
    private struct TextVector: Decodable {
        let value: String?
        let emptyLabel: String?
        let detail: Bool
        let out: String
    }
    private struct CountVector: Decodable {
        let value: Double
        let decimals: UInt32
        let out: String
    }
    private struct EstimateVector: Decodable {
        let unit: String
        let estimate: MeasureEstimate
        let out: String
    }
    private struct LabelVector: Decodable {
        let measure: String
        let unit: String?
        let estimate: MeasureEstimate
        let out: String
    }
    private struct AmountVector: Decodable {
        let unit: String
        let value: Double
        let upper: Double?
        let out: String
    }
    private struct QuantityVector: Decodable {
        let unit: String
        let value: Double
        let out: String
    }
    private struct CurrencyRangeVector: Decodable {
        let lower: Double
        let upper: Double?
        let out: String
    }
    private struct SourceMoneyVector: Decodable {
        let minor: Int64
        let currency: String
        let minorDigits: Int
        let out: String
    }
    private struct FxRateVector: Decodable {
        let rate: Double
        let source: String
        let quote: String
        let out: String
    }
    private struct MachineryCostVector: Decodable {
        let micros: Int64
        let out: String
    }
    private struct File: Decodable {
        let amount: [AmountVector]
        let quantity: [QuantityVector]
        let currency: [MoneyVector]
        let signedCurrency: [MoneyVector]
        let money: [MoneyVector]
        let currencyRange: [CurrencyRangeVector]
        let kcal: [MoneyVector]
        let plainDate: [DateVector]
        let text: [TextVector]
        let count: [CountVector]
        let number: [MoneyVector]
        let compactEstimate: [EstimateVector]
        let estimate: [LabelVector]
        let sourceMoney: [SourceMoneyVector]
        let fxRate: [FxRateVector]
        let machineryCost: [MachineryCostVector]
    }

    private func vectors() throws -> File {
        try GoldenVectors.decode(File.self, named: "display-format")
    }

    @Test func currencyMatchesTheSharedVectors() throws {
        for vector in try vectors().currency {
            #expect(
                ValueFormat.columnCurrency(vector.value) == vector.out,
                "value \(vector.value)")
        }
    }

    @Test func signedCurrencyMatchesTheSharedVectors() throws {
        for vector in try vectors().signedCurrency {
            #expect(
                ValueFormat.currency(vector.value, minFractionDigits: 2) == vector.out,
                "value \(vector.value)")
        }
    }

    @Test func moneyMatchesTheSharedVectors() throws {
        for vector in try vectors().money {
            #expect(ValueFormat.currency(vector.value) == vector.out, "value \(vector.value)")
        }
    }

    @Test func currencyRangeMatchesTheSharedVectors() throws {
        for vector in try vectors().currencyRange {
            #expect(
                ValueFormat.currencyRange(lower: vector.lower, upper: vector.upper) == vector.out,
                "range starting at \(vector.lower)")
        }
    }

    @Test func kcalMatchesTheSharedVectors() throws {
        for vector in try vectors().kcal {
            #expect(ValueFormat.kcal(vector.value) == vector.out, "value \(vector.value)")
        }
    }

    @Test func plainDateMatchesTheSharedVectors() throws {
        for vector in try vectors().plainDate {
            #expect(ValueFormat.plainDate(vector.in) == vector.out, "input \(vector.in)")
        }
    }

    @Test func numberMatchesTheSharedVectors() throws {
        for vector in try vectors().number {
            #expect(ValueFormat.number(vector.value) == vector.out, "value \(vector.value)")
        }
    }

    @Test func textMatchesTheSharedVectors() throws {
        for vector in try vectors().text {
            #expect(
                ValueFormat.text(vector.value, emptyLabel: vector.emptyLabel, detail: vector.detail)
                    == vector.out)
        }
    }

    @Test func countMatchesTheSharedVectors() throws {
        for vector in try vectors().count {
            #expect(ValueFormat.count(vector.value, maxFractionDigits: vector.decimals) == vector.out)
        }
    }

    @Test func compactEstimateMatchesTheSharedVectors() throws {
        for vector in try vectors().compactEstimate {
            let unit: ValueFormat.CompactUnit = vector.unit == "kcal" ? .kcal : .macro
            #expect(
                ValueFormat.compactEstimate(vector.estimate, unit: unit) == vector.out,
                "\(vector.unit) \(vector.out)")
        }
    }

    @Test func estimateMatchesTheSharedVectors() throws {
        let measures: [String: ValueFormat.EstimateMeasure] = [
            "cost": .cost, "kcal": .kcal, "macro": .macro, "share": .share,
        ]
        for vector in try vectors().estimate {
            let measure = try #require(measures[vector.measure])
            #expect(
                ValueFormat.estimate(vector.estimate, measure: measure, unit: vector.unit) == vector.out,
                "\(vector.measure) \(vector.out)")
        }
    }

    @Test func amountMatchesTheSharedVectors() throws {
        for vector in try vectors().amount {
            #expect(
                ValueFormat.amount(unit: vector.unit, value: vector.value, upperValue: vector.upper)
                    == vector.out,
                "\(vector.unit) \(vector.value)")
        }
    }

    @Test func aMissingUnitIsABareCount() {
        #expect(ValueFormat.amount(unit: nil, value: 1.5) == "1.5")
    }

    @Test func quantityMatchesTheSharedVectors() throws {
        for vector in try vectors().quantity {
            #expect(
                ValueFormat.displayQuantity(value: vector.value, unit: vector.unit) == vector.out,
                "\(vector.unit) \(vector.value)")
        }
    }

    @Test func sourceMoneyMatchesTheSharedVectors() throws {
        for vector in try vectors().sourceMoney {
            #expect(
                ValueFormat.currencyMinorDigits(vector.currency) == vector.minorDigits,
                "minorDigits \(vector.currency)")
            #expect(
                ValueFormat.sourceMoney(minor: vector.minor, currency: vector.currency) == vector.out,
                "sourceMoney \(vector.minor) \(vector.currency)")
        }
    }

    @Test func fxRateMatchesTheSharedVectors() throws {
        for vector in try vectors().fxRate {
            #expect(
                ValueFormat.fxRate(
                    vector.rate, sourceCurrency: vector.source, quoteCurrency: vector.quote)
                    == vector.out,
                "fxRate \(vector.rate) \(vector.source)/\(vector.quote)")
        }
        #expect(ValueFormat.fxRate(0, sourceCurrency: "EUR", quoteCurrency: "USD") == "")
        #expect(
            ValueFormat.fxRate(
                Double.leastNonzeroMagnitude, sourceCurrency: "EUR", quoteCurrency: "USD") == "")
    }

    @Test func machineryCostMatchesTheSharedVectors() throws {
        for vector in try vectors().machineryCost {
            #expect(
                ValueFormat.machineryCost(micros: vector.micros) == vector.out,
                "machineryCost \(vector.micros)")
        }
    }

    @Test func swiftDriftFixesMatchWebContract() throws {
        // C.8 FieldEnvelopePresentation: columnLabel("cost"), unknownCallNote, pinned timeZone
        #expect(FieldEnvelopePresentation.columnLabel("cost") == "Work cost")
        #expect(FieldEnvelopePresentation.unknownCallNote.contains("Work Overview"))
        let sample = try #require(DatePresentation.parse("2026-07-22T07:00:00Z"))
        let utc = FieldEnvelopePresentation.instant(sample, timeZone: TimeZone(identifier: "UTC")!)
        let la = FieldEnvelopePresentation.instant(
            sample, timeZone: TimeZone(identifier: "America/Los_Angeles")!)
        #expect(utc != la)

        // C.8 DisplayMediaRepresentation: purpose "label" and source "screenshot" prefer contain fit
        #expect(DisplayMediaRepresentation.prefersContainFit(entityKind: .recipe) == false)
        #expect(
            DisplayMediaRepresentation.prefersContainFit(entityKind: .recipe, purpose: "label")
                == true)
        #expect(
            DisplayMediaRepresentation.prefersContainFit(entityKind: .recipe, source: "screenshot")
                == true)

        // C.5 DiagnosticScrubber: non-JSON Foundation leaves must never bypass sibling secret redaction
        let mixed: [String: Any] = [
            "when": Date(timeIntervalSince1970: 0),
            "password": "synthetic-password",
            "nested": ["url": URL(string: "https://example.invalid/x?authToken=synthetic-tok")!],
        ]
        let scrubbed = DiagnosticScrubber.scrubDiagnosticValue(mixed) as? [String: Any]
        #expect(scrubbed?["password"] as? String == "[REDACTED]")
        let nested = scrubbed?["nested"] as? [String: Any]
        let scrubbedURL = nested?["url"] as? String
        #expect(scrubbedURL != nil && !(scrubbedURL?.contains("synthetic-tok") ?? true))

        // C.7 RecipeScaling estimate wrappers
        let est = MeasureEstimate.complete(
            .init(
                lower: 100,
                upper: 150,
                coverage: .init(covered: 2, total: 2, inferredZero: nil)))
        let scaled = RecipeScaling.scaleEstimate(est, by: 2)
        if case .complete(let known) = scaled {
            #expect(known.lower == 200)
            #expect(known.upper == 300)
        } else {
            Issue.record("Expected complete scaled estimate")
        }
    }
}
