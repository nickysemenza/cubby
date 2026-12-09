import CubbyKit
import Testing

struct SourceMoneyFormatTests {
    @Test func formatsEuroAndZeroDecimalYen() {
        #expect(SourceMoneyFormat.formatMinor(56_350, currency: "EUR") == "€563.50")
        #expect(SourceMoneyFormat.formatMinor(420_000, currency: "EUR") == "€4,200.00")
        #expect(SourceMoneyFormat.formatMinor(1_000, currency: "JPY") == "¥1,000")
        #expect(SourceMoneyFormat.formatMinor(37_280, currency: "JPY") == "¥37,280")
        #expect(SourceMoneyFormat.formatMinor(-23_130, currency: "EUR") == "-€231.30")
    }

    @Test func formatsThreeDecimalAndCodeFallback() {
        #expect(SourceMoneyFormat.formatMinor(12_345, currency: "KWD") == "12.345 KWD")
        #expect(SourceMoneyFormat.formatMinor(10_000, currency: "CHF") == "CHF 100.00")
        #expect(SourceMoneyFormat.formatMinor(150_000, currency: "SEK") == "1,500.00 SEK")
    }

    @Test func formatsNormalAndInvertedExchangeRates() {
        #expect(SourceMoneyFormat.formatRate(1.1627, sourceCurrency: "EUR") == "1 EUR = 1.1627 USD")
        #expect(SourceMoneyFormat.formatRate(1.0 / 148.5, sourceCurrency: "JPY") == "1 USD = 148.5 JPY")
    }
}
