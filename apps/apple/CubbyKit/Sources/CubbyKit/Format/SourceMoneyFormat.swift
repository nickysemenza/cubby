import Foundation

/// Source-currency formatting for non-USD receipt amounts and exchange rates.
/// Delegates to `ValueFormat` (Rust `crates/recipebridge/src/display_format.rs`) so web and
/// Apple stay byte-identical without duplicating currency tables or Foundation locale rules.
public enum SourceMoneyFormat {
    public static func minorDigits(for currency: String) -> Int {
        ValueFormat.currencyMinorDigits(currency)
    }

    public static func formatMinor(_ minor: Int64, currency: String) -> String {
        ValueFormat.sourceMoney(minor: minor, currency: currency)
    }

    /// Formats a `USD per 1 sourceCurrency` rate; rates below `0.1` (e.g. JPY, KRW)
    /// render inverted (`1 USD = 148.5 JPY`) for readability.
    public static func formatRate(_ rate: Double, sourceCurrency: String, quoteCurrency: String = "USD")
        -> String
    {
        ValueFormat.fxRate(rate, sourceCurrency: sourceCurrency, quoteCurrency: quoteCurrency)
    }
}
