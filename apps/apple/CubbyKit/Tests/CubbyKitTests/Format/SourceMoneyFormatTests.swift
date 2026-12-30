import CubbyKit
import Testing

struct SourceMoneyFormatTests {
    @Test func formatsEuroAndZeroDecimalYen() {
        #expect(ValueFormat.sourceMoney(minor: 56_350, currency: "EUR") == "€563.50")
        #expect(ValueFormat.sourceMoney(minor: 420_000, currency: "EUR") == "€4,200")
        #expect(ValueFormat.sourceMoney(minor: 1_000, currency: "JPY") == "¥1,000")
        #expect(ValueFormat.sourceMoney(minor: 37_280, currency: "JPY") == "¥37,280")
        #expect(ValueFormat.sourceMoney(minor: -23_130, currency: "EUR") == "−€231.30")
    }

    @Test func formatsThreeDecimalAndCodeFallback() {
        #expect(ValueFormat.sourceMoney(minor: 12_345, currency: "KWD") == "12.345 KWD")
        #expect(ValueFormat.sourceMoney(minor: 10_000, currency: "CHF") == "CHF 100")
        #expect(ValueFormat.sourceMoney(minor: 150_000, currency: "SEK") == "1,500 SEK")
    }

    @Test func formatsNormalAndInvertedExchangeRates() {
        #expect(ValueFormat.fxRate(1.1627, sourceCurrency: "EUR") == "1 EUR = 1.1627 USD")
        #expect(ValueFormat.fxRate(1.0 / 148.5, sourceCurrency: "JPY") == "1 USD = 148.5 JPY")
    }
}
