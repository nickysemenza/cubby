import Foundation
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

/// Shared with `apps/web/src/lib/display-format.unit.test.ts`: both clients render a field's
/// display format identically (`packages/schemas/golden-vectors/display-format.json`).
/// The Rust tests own the rules; these check the UniFFI bindings against the same vectors.
@Suite("ValueFormat")
struct ValueFormatTests {
    private protocol Vector: Decodable {
        var out: String { get }
    }
    private struct MoneyVector: Vector {
        let value: Double
        let out: String
    }
    private struct DateVector: Vector {
        let `in`: String
        let out: String
    }
    private struct TextVector: Vector {
        let value: String?
        let emptyLabel: String?
        let detail: Bool
        let out: String
    }
    private struct CountVector: Vector {
        let value: Double
        let decimals: UInt32
        let out: String
    }
    private struct EstimateVector: Vector {
        let unit: String
        let estimate: MeasureEstimate
        let out: String
    }
    private struct LabelVector: Vector {
        let measure: String
        let unit: String?
        let estimate: MeasureEstimate
        let out: String
    }
    private struct AmountVector: Vector {
        let unit: String
        let value: Double
        let upper: Double?
        let out: String
    }
    private struct QuantityVector: Vector {
        let unit: String
        let value: Double
        let out: String
    }
    private struct CurrencyRangeVector: Vector {
        let lower: Double
        let upper: Double?
        let out: String
    }
    private struct SourceMoneyVector: Vector {
        let minor: Int64
        let currency: String
        let minorDigits: Int
        let out: String
    }
    private struct FxRateVector: Vector {
        let rate: Double
        let source: String
        let quote: String
        let out: String
    }
    private struct MachineryCostVector: Vector {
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

    private func check<V: Vector>(_ vectors: KeyPath<File, [V]>, _ format: (V) throws -> String) throws {
        for vector in try self.vectors()[keyPath: vectors] {
            #expect(try format(vector) == vector.out, "\(vector)")
        }
    }

    @Test func currencyMatchesTheSharedVectors() throws {
        try check(\.currency) { ValueFormat.columnCurrency($0.value) }
    }

    @Test func aChangeSaysWhichWayMoneyMoved() {
        #expect(Decimal(12).usdChange == "+$12.00")
        #expect(Decimal(-3.5).usdChange == "−$3.50")
        #expect(Decimal(0).usdChange == "$0.00")
    }

    @Test func signedCurrencyMatchesTheSharedVectors() throws {
        try check(\.signedCurrency) { ValueFormat.currency($0.value, minFractionDigits: 2) }
    }

    @Test func moneyMatchesTheSharedVectors() throws {
        try check(\.money) { ValueFormat.currency($0.value) }
    }

    @Test func currencyRangeMatchesTheSharedVectors() throws {
        try check(\.currencyRange) { ValueFormat.currencyRange(lower: $0.lower, upper: $0.upper) }
    }

    @Test func kcalMatchesTheSharedVectors() throws {
        try check(\.kcal) { ValueFormat.kcal($0.value) }
    }

    @Test func plainDateMatchesTheSharedVectors() throws {
        try check(\.plainDate) { ValueFormat.plainDate($0.in) }
    }

    @Test func numberMatchesTheSharedVectors() throws {
        try check(\.number) { ValueFormat.number($0.value) }
    }

    @Test func textMatchesTheSharedVectors() throws {
        try check(\.text) { ValueFormat.text($0.value, emptyLabel: $0.emptyLabel, detail: $0.detail) }
    }

    @Test func countMatchesTheSharedVectors() throws {
        try check(\.count) { ValueFormat.count($0.value, maxFractionDigits: $0.decimals) }
    }

    @Test func compactEstimateMatchesTheSharedVectors() throws {
        try check(\.compactEstimate) {
            ValueFormat.compactEstimate($0.estimate, unit: $0.unit == "kcal" ? .kcal : .macro)
        }
    }

    @Test func estimateMatchesTheSharedVectors() throws {
        let measures: [String: ValueFormat.EstimateMeasure] = [
            "cost": .cost, "kcal": .kcal, "macro": .macro, "share": .share,
        ]
        try check(\.estimate) {
            ValueFormat.estimate($0.estimate, measure: try #require(measures[$0.measure]), unit: $0.unit)
        }
    }

    @Test func amountMatchesTheSharedVectors() throws {
        try check(\.amount) { ValueFormat.amount(unit: $0.unit, value: $0.value, upperValue: $0.upper) }
    }

    @Test func aMissingUnitIsABareCount() {
        #expect(ValueFormat.amount(unit: nil, value: 1.5) == "1.5")
    }

    @Test func quantityMatchesTheSharedVectors() throws {
        try check(\.quantity) { ValueFormat.displayQuantity(value: $0.value, unit: $0.unit) }
    }

    @Test func sourceMoneyMatchesTheSharedVectors() throws {
        try check(\.sourceMoney) { ValueFormat.sourceMoney(minor: $0.minor, currency: $0.currency) }
        for vector in try vectors().sourceMoney {
            #expect(
                ValueFormat.currencyMinorDigits(vector.currency) == vector.minorDigits,
                "minorDigits \(vector.currency)")
        }
    }

    @Test func fxRateMatchesTheSharedVectors() throws {
        try check(\.fxRate) {
            ValueFormat.fxRate($0.rate, sourceCurrency: $0.source, quoteCurrency: $0.quote)
        }
        #expect(ValueFormat.fxRate(0, sourceCurrency: "EUR", quoteCurrency: "USD") == "")
        #expect(
            ValueFormat.fxRate(
                Double.leastNonzeroMagnitude, sourceCurrency: "EUR", quoteCurrency: "USD") == "")
    }

    @Test func machineryCostMatchesTheSharedVectors() throws {
        try check(\.machineryCost) { ValueFormat.machineryCost(micros: $0.micros) }
    }

    @Test func swiftDriftFixesMatchWebContract() throws {
        // C.8 FieldEnvelopePresentation: pinned timeZone
        let sample = try #require(DatePresentation.parse("2026-07-22T07:00:00Z"))
        let midnightUTC = try #require(DatePresentation.parse("2026-07-22T00:00:00Z"))
        let utcZone = try #require(TimeZone(identifier: "UTC"))
        let laZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let utc = FieldEnvelopePresentation.instant(sample, timeZone: utcZone)
        let la = FieldEnvelopePresentation.instant(sample, timeZone: laZone)
        #expect(utc == DatePresentation.format(sample, as: .monthDayTime, timeZone: utcZone))
        #expect(la == DatePresentation.format(sample, as: .monthDayTime, timeZone: laZone))
        // July in America/Los_Angeles is UTC-7 (PDT), so 07:00Z displays the same clock as 00:00Z in UTC.
        #expect(la == FieldEnvelopePresentation.instant(midnightUTC, timeZone: utcZone))
        #expect(utc != la)

        // C.8 DisplayMediaRepresentation: purpose "label" and source "screenshot" prefer contain fit
        #expect(DisplayMediaRepresentation.prefersContainFit(entityKind: .recipe) == false)
        #expect(
            DisplayMediaRepresentation.prefersContainFit(entityKind: .recipe, purpose: "label")
                == true)
        #expect(
            DisplayMediaRepresentation.prefersContainFit(entityKind: .recipe, source: "screenshot")
                == true)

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
