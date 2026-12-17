import CubbyKit

/// How one measure prints and is spoken. Figures come from `ValueFormat`, so digits and grouping
/// match the web.
enum MeasureStyle: Hashable {
    case calories
    /// A mass in the unit the catalog states (`g`, `mg`, `µg`).
    case mass(String)
    case currency
    /// A bare whole number; the caller prints the sign.
    case percent
    /// A figure whose unit is already in its label.
    case number

    static let grams = MeasureStyle.mass("g")

    var unit: String? {
        switch self {
        case .calories: "kcal"
        case .mass(let unit): unit
        case .currency, .percent, .number: nil
        }
    }

    fileprivate var spokenUnit: String? {
        spokenUnit(singular: false)
    }

    fileprivate func spokenUnit(singular: Bool) -> String? {
        switch self {
        case .calories: singular ? "calorie" : "calories"
        case .mass("g"): singular ? "gram" : "grams"
        case .mass("mg"): singular ? "milligram" : "milligrams"
        case .mass("µg"): singular ? "microgram" : "micrograms"
        case .mass(let unit): unit
        case .currency, .percent, .number: nil
        }
    }

    /// Fewest decimals that keep small masses legible; both ends of a range share them.
    fileprivate func fractionDigits(for value: Double) -> UInt32 {
        switch self {
        case .mass, .number: abs(value) < 10 ? 1 : 0
        case .calories, .currency, .percent: 0
        }
    }

    fileprivate func figure(_ value: Double, digits: UInt32) -> String {
        if self == .currency {
            return digits > 2
                ? ValueFormat.currency(value, minFractionDigits: digits, maxFractionDigits: digits)
                : ValueFormat.currency(value)
        }
        let text = ValueFormat.count(value, maxFractionDigits: digits)
        // A small amount is not zero, so it never prints as one.
        guard value > 0, text == ValueFormat.count(0, maxFractionDigits: digits) else { return text }
        return "<\(ValueFormat.count(digits == 0 ? 1 : 0.1, maxFractionDigits: digits))"
    }
}

/// Text for a measured amount. `~` marks a rough source, `≈` two ends that print alike, `+` a known
/// subtotal with contributions missing, and `—` nothing known.
enum MeasuredText {
    enum Reading {
        case compact
        case spoken
    }

    static let unknown = "—"
    static let pending = "Pending"

    /// Both ends with no unit. Near a target, decimals are added until neither end prints as the
    /// target it misses.
    static func figure(
        _ bounds: MeasuredBounds, style: MeasureStyle, target: Double? = nil, reading: Reading = .compact
    ) -> String {
        var digits = style.fractionDigits(for: bounds.lower)
        guard !bounds.isPoint else { return spell(style.figure(bounds.lower, digits: digits), reading) }
        if let target, bounds.lower <= target, target <= bounds.upper {
            func hides(_ end: Double) -> Bool {
                end != target && style.figure(end, digits: digits) == style.figure(target, digits: digits)
            }
            while digits < 3, hides(bounds.lower) || hides(bounds.upper) { digits += 1 }
        }
        let lower = style.figure(bounds.lower, digits: digits)
        let upper = style.figure(bounds.upper, digits: digits)
        if lower == upper {
            if lower.hasPrefix("<") { return spell(lower, reading) }
            return reading == .spoken ? "about \(lower)" : "≈\(lower)"
        }
        return reading == .spoken
            ? "\(spell(lower, reading)) to \(spell(upper, reading))" : "\(lower)–\(upper)"
    }

    /// The figure with its markers and no unit, for layouts that set the unit apart.
    static func value(
        _ amount: MeasuredAmount, style: MeasureStyle, target: Double? = nil, estimated: Bool = false
    ) -> String {
        guard let total = amount.total else { return amount.hasPending ? pending : unknown }
        let text = figure(total, style: style, target: target)
        let prefix =
            (estimated || !total.supplementFdcIds.isEmpty) && !text.hasPrefix("≈") && !text.hasPrefix("<")
            ? "~" : ""
        let qualifier =
            amount.hasProxy
            ? "\(amount.covered == 1 ? "Proxy" : "Coverage") \(amount.covered)/\(amount.alternatives) · " : ""
        return "\(qualifier)\(prefix)\(text)\(amount.hasUnknownContribution ? "+" : "")"
    }

    /// `550–700 kcal`, `≈83 kcal`, `12+ g`, `—`.
    static func label(
        _ amount: MeasuredAmount, style: MeasureStyle, target: Double? = nil, estimated: Bool = false
    ) -> String {
        let text = value(amount, style: style, target: target, estimated: estimated)
        guard amount.total != nil, let unit = style.unit else { return text }
        return "\(text) \(unit)"
    }

    /// The same amount in words: units, both ends, and why it is uncertain.
    static func spoken(
        _ amount: MeasuredAmount, style: MeasureStyle, target: Double? = nil, estimated: Bool = false
    ) -> String {
        guard let total = amount.total else { return amount.hasPending ? "still calculating" : "not known" }
        let number = figure(total, style: style, target: target, reading: .spoken)
        var text = [
            estimated ? "roughly" : nil,
            number, style.spokenUnit(singular: number == "1"),
        ].compactMap { $0 }.joined(separator: " ")
        if amount.hasProxy {
            text += ", estimated from \(amount.covered) of \(amount.alternatives) alternatives"
        }
        if amount.hasUnknownContribution {
            text +=
                amount.hasPending ? " so far, some values still calculating" : " known, some values missing"
        }
        if !total.supplementFdcIds.isEmpty {
            text += ", includes a USDA estimate"
        }
        if total.inferredZeroCount > 0 {
            text += ", \(total.inferredZeroCount) inferred zero from labels"
        }
        return text
    }

    /// A food's weight: metric and US for one figure, grams for a range.
    static func weight(_ amount: MeasuredAmount) -> String {
        if let bounds = amount.bounds, bounds.isPoint, !amount.isPartial {
            return ValueFormat.dualWeight(grams: bounds.lower)
        }
        return label(amount, style: .grams)
    }

    private static func spell(_ figure: String, _ reading: Reading) -> String {
        reading == .spoken && figure.hasPrefix("<") ? "less than \(figure.dropFirst())" : figure
    }
}

extension GoalProgress {
    /// The large figure and the words beside it, so a hero can set them at different sizes.
    func parts(style: MeasureStyle, reading: MeasuredText.Reading = .compact)
        -> (figure: String, caption: String)
    {
        let unit = (reading == .spoken ? style.spokenUnit : style.unit) ?? ""
        func one(_ value: Double) -> String {
            MeasuredText.figure(MeasuredBounds(value), style: style, reading: reading)
        }
        func both(_ bounds: MeasuredBounds) -> String {
            MeasuredText.figure(bounds, style: style, reading: reading)
        }
        switch self {
        case .unknown: return (MeasuredText.unknown, "No value recorded")
        case .pending: return (MeasuredText.pending, "Still calculating")
        case .reached: return ("Goal reached", "")
        case .mayHaveReached: return ("May have reached goal", "")
        case .short(let bounds): return (both(bounds), "\(unit) to go")
        case .shortAtMost(let most): return (one(most), "\(unit) or less to go")
        case .left(let bounds): return (both(bounds), "\(unit) left")
        case .leftAtMost(let most): return (one(most), "\(unit) or less left")
        case .mayBeOver(let left, let over?):
            return ("\(one(left)) left to \(one(over))", "\(unit) over")
        case .mayBeOver(let left, nil): return (one(left), "\(unit) or less left, may be over")
        case .over(let bounds): return (both(bounds), "\(unit) over")
        case .overAtLeast(let least):
            return reading == .spoken
                ? ("at least \(one(least))", "\(unit) over") : ("\(one(least))+", "\(unit) over")
        }
    }

    func label(style: MeasureStyle) -> String {
        switch self {
        case .unknown: "No value recorded"
        case .pending: "Still calculating"
        default: joined(style: style, reading: .compact)
        }
    }

    func spoken(style: MeasureStyle) -> String {
        switch self {
        case .unknown: "no value recorded"
        case .pending: "still calculating"
        case .mayBeOver: "may be over budget, \(joined(style: style, reading: .spoken))"
        default: joined(style: style, reading: .spoken)
        }
    }

    private func joined(style: MeasureStyle, reading: MeasuredText.Reading) -> String {
        let parts = parts(style: style, reading: reading)
        return parts.caption.isEmpty ? parts.figure : "\(parts.figure) \(parts.caption)"
    }
}
