import Foundation

/// Source-currency formatting for non-USD receipt amounts and exchange rates.
/// Mirrors `@cubby/shared`'s `formatSourceMoney` and `formatFxRate` without using
/// Foundation's locale-dependent currency formatters.
public enum SourceMoneyFormat {
    private static let zeroDecimalCurrencies: Set<String> = [
        "BIF", "CLP", "DJF", "GNF", "HUF", "ISK", "JPY", "KMF",
        "KRW", "PYG", "RWF", "TWD", "UGX", "VND", "VUV", "XAF", "XOF", "XPF",
    ]

    private static let threeDecimalCurrencies: Set<String> = [
        "BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND",
    ]

    private static let prefixSymbols: [String: String] = [
        "EUR": "€",
        "GBP": "£",
        "JPY": "¥",
        "KRW": "₩",
        "CAD": "CA$",
        "AUD": "A$",
        "NZD": "NZ$",
        "HKD": "HK$",
        "SGD": "S$",
        "MXN": "MX$",
    ]

    public static func minorDigits(for currency: String) -> Int {
        let code = currency.trimmingCharacters(in: .whitespaces).uppercased()
        if zeroDecimalCurrencies.contains(code) { return 0 }
        if threeDecimalCurrencies.contains(code) { return 3 }
        return 2
    }

    public static func formatMinor(_ minor: Int64, currency: String) -> String {
        let code = currency.trimmingCharacters(in: .whitespaces).uppercased()
        let digits = minorDigits(for: code)
        let negative = minor < 0
        let absMinor = minor == Int64.min ? UInt64(Int64.max) + 1 : UInt64(abs(minor))

        let divisor: UInt64 =
            switch digits {
            case 0: 1
            case 3: 1_000
            default: 100
            }

        let whole = absMinor / divisor
        let fraction = absMinor % divisor
        let groupedWhole = groupThousands(whole)
        let numberText: String
        if digits == 0 {
            numberText = groupedWhole
        } else {
            let padded = String(fraction)
            let zeros = String(repeating: "0", count: max(0, digits - padded.count))
            numberText = "\(groupedWhole).\(zeros)\(padded)"
        }

        let sign = negative ? "-" : ""
        if let symbol = prefixSymbols[code] {
            return "\(sign)\(symbol)\(numberText)"
        }
        return "\(sign)\(numberText) \(code)"
    }

    /// Formats a `USD per 1 sourceCurrency` rate; rates below `0.1` (e.g. JPY, KRW)
    /// render inverted (`1 USD = 148.5 JPY`) for readability.
    public static func formatRate(_ rate: Double, sourceCurrency: String, quoteCurrency: String = "USD")
        -> String
    {
        let source = sourceCurrency.trimmingCharacters(in: .whitespaces).uppercased()
        let quote = quoteCurrency.trimmingCharacters(in: .whitespaces).uppercased()
        guard rate.isFinite, rate > 0 else { return "" }
        if rate < 0.1 {
            let inverted = 1.0 / rate
            let formatted =
                inverted >= 100
                ? String(format: "%.1f", inverted)
                : String(format: "%.2f", inverted)
            return "1 \(quote) = \(formatted) \(source)"
        }
        return "1 \(source) = \(String(format: "%.4f", rate)) \(quote)"
    }

    private static func groupThousands(_ value: UInt64) -> String {
        let raw = String(value)
        guard raw.count > 3 else { return raw }
        var result = ""
        let chars = Array(raw)
        for (index, ch) in chars.enumerated() {
            let remaining = chars.count - index
            if index > 0, remaining % 3 == 0 {
                result.append(",")
            }
            result.append(ch)
        }
        return result
    }
}
