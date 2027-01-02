import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Body weight is stored in kilograms and always displayed in pounds (household preference).
/// Cooking and ingredient masses stay metric.
package enum BodyWeight {
    package static let label = "lb"
    private static let poundsPerKilogram = 2.20462262185

    package static func pounds(fromKg kg: Double) -> Double { kg * poundsPerKilogram }
    package static func kilograms(fromPounds pounds: Double) -> Double { pounds / poundsPerKilogram }
}

/// Time window options for trend and expenditure charts.
package enum CoachingRange: Int, CaseIterable, Hashable, Sendable {
    case days14 = 14
    case days30 = 30
    case days90 = 90
    case days180 = 180

    package var label: String {
        "\(rawValue)d"
    }
}

/// Primitive number/date formatters and live-editor helpers for coaching forms and chart scrubbers.
/// Server-composed copy (captions, update explanations, hold/safety/recommendation labels and tones)
/// comes from `CoachingOverviewPresentation` and `CoachingCheckInPresentation`.
enum CoachingFormat {
    static func pillTone(_ rawValue: String) -> StatusPill.Tone {
        switch rawValue {
        case "positive": .positive
        case "warning": .warning
        default: .neutral
        }
    }
    static let minCalorieFloorKcal = SharedConstants.coachingMinCalorieFloorKcal
    static let maxCalorieCeilingKcal = SharedConstants.coachingMaxCalorieCeilingKcal
    static let maxLossRatePct = SharedConstants.coachingMaxLossRatePct
    static let maxGainRatePct = SharedConstants.coachingMaxGainRatePct
    static let defaultWeekendDays: [DayCalorieDistributionWeekendDaysItem] = [.sat, .sun]

    static func weight(_ kg: Double?) -> String {
        guard let kg else { return "—" }
        return "\(decimal(BodyWeight.pounds(fromKg: kg), fractionDigits: 1)) \(BodyWeight.label)"
    }

    static func signedWeightDelta(_ kg: Double?, suffix: String = "") -> String {
        guard let kg else { return "—" }
        let rounded = (BodyWeight.pounds(fromKg: kg) * 100).rounded() / 100
        return "\(rounded > 0 ? "+" : "")\(decimal(rounded, fractionDigits: 2)) \(BodyWeight.label)\(suffix)"
    }

    static func velocity(_ kgPerWeek: Double?) -> String {
        signedWeightDelta(kgPerWeek, suffix: "/wk")
    }

    static func kcal(_ value: Double?) -> String {
        value.map { ValueFormat.kcal($0.rounded()) } ?? "—"
    }

    static func kcal(_ value: Int?) -> String {
        value.map { ValueFormat.kcal(Double($0)) } ?? "—"
    }

    static func kcalNumber(_ value: Int) -> String {
        ValueFormat.count(Double(value), maxFractionDigits: 0)
    }

    static func signedKcal(_ value: Int?) -> String {
        guard let value else { return "—" }
        if value == 0 { return "0 kcal" }
        return "\(value > 0 ? "+" : "\u{2212}")\(ValueFormat.kcal(Double(abs(value))))"
    }

    static func signedKcal(_ value: Double?) -> String {
        value.map { signedKcal(Int($0.rounded())) } ?? "—"
    }

    static func grams(_ value: Int) -> String {
        "\(ValueFormat.count(Double(value), maxFractionDigits: 0)) g"
    }

    static func grams(_ value: Double?) -> String {
        value.map { "\(ValueFormat.count($0.rounded(), maxFractionDigits: 0)) g" } ?? "—"
    }

    static func percent(_ value: Double, fractionDigits: Int = 1) -> String {
        "\(decimal(value, fractionDigits: fractionDigits))%"
    }

    static func decimal(_ value: Double, fractionDigits: Int) -> String {
        value.formatted(.number.precision(.fractionLength(fractionDigits)).grouping(.never))
    }

    static func parseDecimal(_ text: String, locale: Locale = .current) -> Double? {
        let separator = locale.decimalSeparator ?? "."
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        // A literal dot groups digits in some locales, where it must not become a decimal.
        guard separator == "." || !trimmed.contains(".") else { return nil }
        let parts = trimmed.components(separatedBy: separator)
        guard parts.count <= 2 else { return nil }
        var normalized = ""
        for character in parts.joined(separator: ".") {
            if character == "." || character == "+" || character == "-" {
                normalized.append(character)
            } else if character.unicodeScalars.allSatisfy(CharacterSet.decimalDigits.contains),
                let digit = character.wholeNumberValue
            {
                normalized += String(digit)
            } else {
                return nil
            }
        }
        guard let value = Double(normalized), value.isFinite else { return nil }
        return value
    }

    static func shortDay(_ plainDate: PlainDate) -> String {
        DatePresentation.format(day: plainDate.rawValue, as: .monthDay) ?? plainDate.rawValue
    }

    static func weekdayDay(_ plainDate: PlainDate) -> String {
        DatePresentation.format(day: plainDate.rawValue, as: .weekdayMonthDay) ?? plainDate.rawValue
    }

    static func fullDate(_ plainDate: PlainDate) -> String {
        DatePresentation.format(day: plainDate.rawValue, as: .dateShort) ?? plainDate.rawValue
    }

    static func dateRange(from: PlainDate, to: PlainDate) -> String {
        "\(shortDay(from)) – \(shortDay(to))"
    }

    static func lastUpdated(_ date: PlainDate?) -> String? {
        date.map { "Last updated \(fullDate($0))" }
    }

    static func modelMargin(_ kcalPerDay: Double) -> String { "model margin ±\(kcal(kcalPerDay))" }

    static func weekdayName(_ index: Int) -> String {
        let names = SharedConstants.coachingWeekdayNames
        return names.indices.contains(index) ? names[index] : "Day \(index)"
    }

    static func shortWeekday(_ day: DayCalorieDistributionWeekendDaysItem) -> String {
        SharedConstants.coachingWeekdayShortLabels[day.rawValue] ?? day.rawValue.capitalized
    }

    static func goalLabel(_ goal: CoachingGoalKind) -> String {
        SharedConstants.coachingGoalLabels[goal.rawValue] ?? goal.rawValue.capitalized
    }

    static func coachingModeLabel(_ mode: CoachingMode) -> String {
        SharedConstants.coachingModeLabels[mode.rawValue] ?? mode.rawValue.capitalized
    }

    static func proteinTargetSummary(mode: ProteinTargetMode, value: Double) -> String {
        switch mode {
        case .gPerKg: "\(decimal(value, fractionDigits: 2)) g/kg"
        case .fixedGrams: "\(ValueFormat.count(value.rounded(), maxFractionDigits: 0)) g fixed"
        case .unrecognized: "\(decimal(value, fractionDigits: 1))"
        }
    }

    static func distributionSummary(_ distribution: DayCalorieDistribution) -> String {
        switch distribution.mode {
        case .even: "Even every day"
        case .weekdayWeekend:
            "\((distribution.weekendShiftPct ?? 0) > 0 ? "+" : "")\(ValueFormat.count((distribution.weekendShiftPct ?? 0).rounded(), maxFractionDigits: 0))% on \((distribution.weekendDays ?? defaultWeekendDays).map(shortWeekday).joined(separator: ", "))"
        case .custom: "Custom daily split"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func confidenceLabel(_ confidence: CoachingConfidence) -> String {
        SharedConstants.coachingConfidenceLabels[confidence.rawValue] ?? confidence.rawValue.capitalized
    }

    static func completenessLabel(_ kind: DayCompletenessKind) -> String {
        SharedConstants.coachingCompletenessLabels[kind.rawValue] ?? kind.rawValue.capitalized
    }

    static func completenessTone(_ kind: DayCompletenessKind) -> StatusPill.Tone {
        switch kind {
        case .complete: .positive
        case .partial, .uncertain: .warning
        case .fasting, .untracked, .unrecognized: .neutral
        }
    }

    static func reviewOptionLabel(_ review: DayCompletenessReview) -> String {
        SharedConstants.coachingReviewLabels[review.rawValue] ?? review.rawValue.capitalized
    }

    static func reviewOptionDetail(_ review: DayCompletenessReview) -> String {
        SharedConstants.coachingReviewHints[review.rawValue] ?? ""
    }

    static func completenessSourceLabel(_ source: CompletenessSource) -> String {
        switch source {
        case .inferred: "Inferred"
        case .memberReview: "Reviewed"
        case .historicalImport: "Imported"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func dayReviewReasonLabel(_ reason: DayReviewReason) -> String {
        SharedConstants.coachingDayReviewReasonLabels[reason.rawValue]
            ?? reason.rawValue.replacingOccurrences(of: "_", with: " ").capitalized
    }

    static func weightSourceLabel(_ source: WeightEvidenceSource?) -> String {
        guard let source else { return "None" }
        return SharedConstants.coachingWeightSourceLabels[source.rawValue] ?? source.rawValue.capitalized
    }

    static func orderedDayTargets(_ weekly: WeeklyMacroTargets) -> [(
        day: DayCalorieDistributionWeekendDaysItem, target: DailyMacroTarget
    )] {
        [
            (.sun, weekly.byDay.sun), (.mon, weekly.byDay.mon), (.tue, weekly.byDay.tue),
            (.wed, weekly.byDay.wed), (.thu, weekly.byDay.thu), (.fri, weekly.byDay.fri),
            (.sat, weekly.byDay.sat),
        ]
    }

    static func weekdayItem(for plainDate: PlainDate) -> DayCalorieDistributionWeekendDaysItem? {
        guard let date = HouseholdDay.date(from: plainDate.rawValue) else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        switch calendar.component(.weekday, from: date) {
        case 1: return .sun
        case 2: return .mon
        case 3: return .tue
        case 4: return .wed
        case 5: return .thu
        case 6: return .fri
        case 7: return .sat
        default: return nil
        }
    }
}
