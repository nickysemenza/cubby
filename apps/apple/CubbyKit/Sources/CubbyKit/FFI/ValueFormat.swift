import CubbyFFI

/// The value formats web and native print identically, from the Rust the web calls as WASM
/// (`crates/recipebridge/src/display_format.rs`; pinned by `golden-vectors/display-format.json`). Swift
/// never formats a currency, bare number, amount, or nutrition estimate itself.
public enum ValueFormat {
    public enum CompactUnit: Sendable {
        case kcal
        case macro

        fileprivate var ffi: CubbyFFI.CompactUnit {
            switch self {
            case .kcal: .kcal
            case .macro: .macro
            }
        }
    }

    /// USD, en-US, half away from zero; whole dollars drop `.00` (`$2,270`, `-$5`) and other
    /// amounts keep their cents (`$2,270.50`).
    public static func currency(_ value: Double) -> String {
        CubbyFFI.formatMoney(value: value)
    }

    /// USD for a digit-aligned column (a list rail, a stacked trailing amount): always two
    /// decimals (`$2,270.00`), as web `fixedCents` table cells.
    public static func columnCurrency(_ value: Double) -> String {
        currency(value, minFractionDigits: 2)
    }

    /// USD with explicit precision (`-$5.00`), for sub-cent costs and other fixed precisions.
    public static func currency(_ value: Double, minFractionDigits: UInt32, maxFractionDigits: UInt32 = 2)
        -> String
    {
        CubbyFFI.formatCurrency(
            value: value, minFractionDigits: minFractionDigits, maxFractionDigits: maxFractionDigits)
    }

    /// Two USD values joined by an en dash (`$2–$3.50`), collapsing identical cents.
    public static func currencyRange(lower: Double, upper: Double? = nil) -> String {
        CubbyFFI.formatCurrencyRange(lower: lower, upper: upper)
    }

    /// A bare calorie figure: whole, grouped, `kcal` (`1,234 kcal`).
    public static func kcal(_ value: Double) -> String {
        CubbyFFI.formatKcal(value: value)
    }

    /// ISO-4217 minor-unit digits (`0`, `2`, or `3`) for a currency code.
    public static func currencyMinorDigits(_ currency: String) -> Int {
        Int(CubbyFFI.currencyMinorDigits(code: currency))
    }

    /// Non-USD receipt amount in minor units (`€563.50`, `¥1,000`, `12.345 KWD`).
    public static func sourceMoney(minor: Int64, currency: String) -> String {
        CubbyFFI.formatSourceMoney(minor: minor, currency: currency)
    }

    /// FX rate label (`1 EUR = 1.1627 USD`, inverted below 0.1 as `1 USD = 148.5 JPY`).
    public static func fxRate(
        _ rate: Double, sourceCurrency: String, quoteCurrency: String = "USD"
    ) -> String {
        CubbyFFI.formatFxRate(
            rate: rate, sourceCurrency: sourceCurrency, quoteCurrency: quoteCurrency)
    }

    /// Micro-dollar machinery cost label (`$0`, `$0.004`, `$1.20`).
    public static func machineryCost(micros: Int64) -> String {
        CubbyFFI.formatMachineryCost(micros: micros)
    }

    /// The shortest round-trip decimal, no grouping.
    public static func number(_ value: Double) -> String {
        CubbyFFI.formatNumber(value: value)
    }

    public static func count(_ value: Double, maxFractionDigits: UInt32 = 0) -> String {
        CubbyFFI.formatCount(value: value, maxFractionDigits: maxFractionDigits)
    }

    public static func plainDate(_ value: String) -> String {
        CubbyFFI.formatPlainDate(value: value)
    }

    public static func text(_ value: String?, emptyLabel: String? = nil, detail: Bool = false) -> String {
        CubbyFFI.formatText(value: value, emptyLabel: emptyLabel, detail: detail)
    }

    /// `2 cups`, `3 each`, `2 - 3 tsp`; a missing unit renders a bare count (`1.5`).
    public static func amount(unit: String?, value: Double, upperValue: Double? = nil) -> String {
        CubbyFFI.formatAmount(unit: unit ?? "", value: value, upperValue: upperValue)
    }

    /// Shopper-friendly amount rendering (`format_amount_shopper`).
    public static func amountShopper(unit: String?, value: Double, upperValue: Double? = nil) -> String {
        CubbyFFI.formatAmountShopper(unit: unit ?? "", value: value, upperValue: upperValue)
    }

    /// Table/shopping quantity display (`format_display_quantity`), matching web's multi-unit readouts.
    public static func displayQuantity(value: Double, unit: String) -> String {
        CubbyFFI.formatDisplayQuantity(value: value, unit: unit)
    }

    /// Dual metric + US weight label (`200 g · 7.05 oz`, `1.45 kg · 3.2 lb`) powered by Rust's
    /// `format_display_quantity` so native and web never drift.
    public static func dualWeight(grams: Double) -> String {
        guard grams.isFinite else { return "—" }
        let absGrams = abs(grams)
        let metric =
            absGrams >= 1000
            ? displayQuantity(value: grams / 1000, unit: "kg")
            : displayQuantity(value: grams, unit: "g")
        let oz = grams / 28.349523125
        let us =
            abs(oz) >= 16
            ? displayQuantity(value: grams / 453.59237, unit: "lb")
            : displayQuantity(value: oz, unit: "oz")
        return "\(metric) · \(us)"
    }

    /// Which number rule a long-form estimate label uses.
    public enum EstimateMeasure: Sendable {
        /// USD with cents.
        case cost
        /// Whole and grouped.
        case kcal
        /// One decimal, grouped, a trailing `.0` dropped.
        case macro
        /// A fraction printed as a one-decimal percent.
        case share

        fileprivate var ffi: CubbyFFI.EstimateMeasure {
            switch self {
            case .cost: .cost
            case .kcal: .kcal
            case .macro: .macro
            case .share: .share
            }
        }
    }

    /// A nutrition/cost estimate as the formatters read it: a known figure (complete or partial,
    /// with how many contributors were inferred zero), unavailable, or pending.
    public enum Estimate: Sendable {
        case complete(lower: Double, upper: Double?, inferredZero: Int)
        case partial(lower: Double, upper: Double?, inferredZero: Int)
        case unavailable(notApplicable: Bool)
        case pending

        fileprivate var ffi: EstimateFigure {
            switch self {
            case .complete(let lower, let upper, let inferredZero):
                .complete(lower: lower, upper: upper, inferredZero: UInt32(clamping: inferredZero))
            case .partial(let lower, let upper, let inferredZero):
                .partial(lower: lower, upper: upper, inferredZero: UInt32(clamping: inferredZero))
            case .unavailable(let notApplicable): .unavailable(notApplicable: notApplicable)
            case .pending: .pending
            }
        }
    }

    /// The one-line cell: a partial figure ends in `+`; unavailable or pending is `—`.
    public static func compactEstimate(_ estimate: Estimate, unit: CompactUnit) -> String {
        CubbyFFI.formatCompactEstimate(figure: estimate.ffi, unit: unit.ffi)
    }

    /// The long form for detail text and accessibility (`1,500–2,250 kcal known · partial`,
    /// `Pending`, `N/A`): `unit` prints once after the figure or range.
    public static func estimate(_ estimate: Estimate, measure: EstimateMeasure, unit: String? = nil)
        -> String
    {
        CubbyFFI.formatEstimate(figure: estimate.ffi, measure: measure.ffi, unit: unit)
    }

    /// `count` for an integer count of records or items.
    public static func count(_ value: Int) -> String { count(Double(value)) }

    private static func evidenceSuffix(_ estimate: MeasureEstimate) -> String {
        let counts: (Int?, Int?)
        switch estimate {
        case .complete(let value):
            counts = (value.coverage.alternativesCovered, value.coverage.alternativesTotal)
        case .partial(let value):
            counts = (value.coverage.alternativesCovered, value.coverage.alternativesTotal)
        default: return ""
        }
        guard let known = counts.0, let total = counts.1, known < total else { return "" }
        let label = known == 1 ? "proxy" : "coverage"
        return " · \(label) \(known)/\(total)"
    }

    /// The one-line cell for a server estimate; an unrecognized variant is unsupported.
    public static func compactEstimate(_ estimate: MeasureEstimate, unit: CompactUnit) -> String {
        guard let figure = Estimate(estimate) else { return "Unsupported estimate" }
        return compactEstimate(figure, unit: unit) + evidenceSuffix(estimate)
    }

    /// The long form for a server estimate (`420 kcal known · partial`, `Pending`, `N/A`).
    public static func estimate(_ estimate: MeasureEstimate, measure: EstimateMeasure, unit: String? = nil)
        -> String
    {
        guard let figure = Estimate(estimate) else { return "Unsupported estimate" }
        return self.estimate(figure, measure: measure, unit: unit) + evidenceSuffix(estimate)
    }
}

extension ValueFormat.Estimate {
    fileprivate init?(_ estimate: MeasureEstimate) {
        switch estimate {
        case .complete(let known):
            self = .complete(
                lower: known.lower, upper: known.upper, inferredZero: known.coverage.inferredZero ?? 0)
        case .partial(let known):
            self = .partial(
                lower: known.lower, upper: known.upper, inferredZero: known.coverage.inferredZero ?? 0)
        case .unavailable: self = .unavailable(notApplicable: estimate.isNotApplicable)
        case .pending: self = .pending
        case .unrecognized: return nil
        }
    }
}
