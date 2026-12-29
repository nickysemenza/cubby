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

    package var accessibilityLabel: String {
        "\(rawValue) days"
    }
}

/// Pure formatting and label helpers for adaptive coaching surfaces.
enum CoachingFormat {
    static let minCalorieFloorKcal = SharedConstants.coachingMinCalorieFloorKcal
    static let maxCalorieCeilingKcal = SharedConstants.coachingMaxCalorieCeilingKcal
    static let maxLossRatePct = SharedConstants.coachingMaxLossRatePct
    static let maxGainRatePct = SharedConstants.coachingMaxGainRatePct
    static let defaultWeekendDays: [DayCalorieDistributionWeekendDaysItem] = [.sat, .sun]

    static func weight(_ kg: Double?) -> String {
        guard let kg else { return "—" }
        let value = BodyWeight.pounds(fromKg: kg)
        return "\(decimal(value, fractionDigits: 1)) \(BodyWeight.label)"
    }

    static func signedWeightDelta(_ kg: Double?, suffix: String = "") -> String {
        guard let kg else { return "—" }
        let value = BodyWeight.pounds(fromKg: kg)
        let rounded = (value * 100).rounded() / 100
        let sign = rounded > 0 ? "+" : ""
        return "\(sign)\(decimal(rounded, fractionDigits: 2)) \(BodyWeight.label)\(suffix)"
    }

    static func velocity(_ kgPerWeek: Double?) -> String {
        guard let kgPerWeek else { return "—" }
        let value = BodyWeight.pounds(fromKg: kgPerWeek)
        let rounded = (value * 100).rounded() / 100
        let sign = rounded > 0 ? "+" : ""
        return "\(sign)\(decimal(rounded, fractionDigits: 2)) \(BodyWeight.label)/wk"
    }

    static func kcal(_ value: Double?) -> String {
        guard let value else { return "—" }
        return ValueFormat.kcal(value.rounded())
    }

    static func kcal(_ value: Int?) -> String {
        guard let value else { return "—" }
        return ValueFormat.kcal(Double(value))
    }

    static func kcalNumber(_ value: Int) -> String {
        ValueFormat.count(Double(value), maxFractionDigits: 0)
    }

    static func signedKcal(_ value: Int?) -> String {
        guard let value else { return "—" }
        if value == 0 { return "0 kcal" }
        let sign = value > 0 ? "+" : "-"
        return "\(sign)\(ValueFormat.kcal(Double(abs(value))))"
    }

    static func signedKcal(_ value: Double?) -> String {
        guard let value else { return "—" }
        let rounded = Int(value.rounded())
        return signedKcal(rounded)
    }

    static func grams(_ value: Int) -> String {
        "\(ValueFormat.count(Double(value), maxFractionDigits: 0)) g"
    }

    static func grams(_ value: Double?) -> String {
        guard let value else { return "—" }
        return "\(ValueFormat.count(value.rounded(), maxFractionDigits: 0)) g"
    }

    static func percent(_ value: Double, fractionDigits: Int = 1) -> String {
        "\(decimal(value, fractionDigits: fractionDigits))%"
    }

    static func decimal(_ value: Double, fractionDigits: Int) -> String {
        value.formatted(
            .number
                .precision(.fractionLength(fractionDigits))
                .grouping(.never)
        )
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
        case .even:
            return "Even every day"
        case .weekdayWeekend:
            let shift = distribution.weekendShiftPct ?? 0
            let sign = shift > 0 ? "+" : ""
            let days = (distribution.weekendDays ?? defaultWeekendDays).map(shortWeekday).joined(
                separator: ", ")
            return "\(sign)\(ValueFormat.count(shift.rounded(), maxFractionDigits: 0))% on \(days)"
        case .custom:
            return "Custom daily split"
        case .unrecognized(let value):
            return value.capitalized
        }
    }

    static func hasImportedHistoryContext(for overview: CoachingOverviewOut) -> Bool {
        if overview.historySummary.hasHistoricalData { return true }
        if overview.program?.cutoverDate != nil { return true }
        return overview.series.contains { day in
            guard let b = day.benchmarks else { return false }
            return b.trendWeightKg != nil || b.expenditureKcal != nil || b.historicalTargetKcal != nil
        }
    }

    static func lastUpdated(_ date: PlainDate?) -> String? {
        date.map { "Last updated \(fullDate($0))" }
    }

    static func expenditureCaption(
        status: CoachingExpenditureStatus, updatedOn: PlainDate?, state: CoachingDailyStateOut?
    ) -> String {
        switch status {
        case .none, .initialBaseline:
            return SharedConstants.coachingExpenditureStatusLabels[status.rawValue] ?? "Expenditure estimate"
        case .held:
            return ["Paused", lastUpdated(updatedOn)].compactMap { $0 }.joined(separator: " · ")
        case .active:
            let updated = updatedOn.map { "Updated \(fullDate($0))" } ?? "Active"
            guard let state else { return updated }
            let margin = state.expenditureUncertaintyKcal.map(modelMargin)
            return [updated, confidenceLabel(state.confidence), margin].compactMap { $0 }
                .joined(separator: " · ")
        case .unrecognized:
            return "Expenditure estimate"
        }
    }

    /// The model's own rule-based margin. It is not a statistical interval, so it never reads as odds.
    static func modelMargin(_ kcalPerDay: Double) -> String { "model margin ±\(kcal(kcalPerDay))" }

    static let modelMarginNote =
        "The model margin follows fixed rules about recent days, weigh-ins and estimated foods. It is not a probability."

    static let pointIntakeNote =
        "The estimate reads one calorie figure per day and leaves out partial and untracked days."

    static func resumeCriterionCounts(_ criterion: CoachingResumeCriterion) -> String {
        switch criterion.code {
        case .partialDays, .intakeRecency, .weighInRecency:
            "\(criterion.current) / \(criterion.required) maximum"
        case .historyDays, .validIntakeDays, .weighInCount, .weighInDistribution, .manualMode:
            "\(criterion.current) / \(criterion.required) minimum"
        case .unrecognized:
            "\(criterion.current) current · \(criterion.required) required"
        }
    }

    static func updateExplanation(_ update: CoachingUpdateBreakdown) -> String {
        let change = signedWeightDelta(update.trendWeightDeltaKg)
        let dayCount = update.windowDays == 1 ? "1 day" : "\(update.windowDays) days"
        let storage = update.impliedDailyStorageKcal
        let storageDetail =
            if storage > 0 {
                "the body stored about \(kcal(storage))/day"
            } else if storage < 0 {
                "the body drew about \(kcal(-storage))/day from stored energy"
            } else {
                "there was no estimated change in stored energy"
            }
        return "Intake averaged \(kcal(update.meanValidIntakeKcal))/day on complete or fasting days. "
            + "Trend weight changed by \(change) over \(dayCount), suggesting \(storageDetail). "
            + "That put estimated energy use at \(kcal(update.observedTdeeKcal))/day. "
            + "After smoothing, the expenditure estimate changed by \(signedKcal(update.appliedDeltaKcal))/day."
    }

    static func confidenceLabel(_ confidence: CoachingConfidence) -> String {
        SharedConstants.coachingConfidenceLabels[confidence.rawValue] ?? confidence.rawValue.capitalized
    }

    static func confidenceDetail(_ confidence: CoachingConfidence) -> String {
        SharedConstants.coachingConfidenceDetails[confidence.rawValue] ?? ""
    }

    static func confidenceTone(_ confidence: CoachingConfidence) -> StatusPill.Tone {
        switch confidence {
        case .high: .positive
        case .medium: .neutral
        case .low, .none: .warning
        case .unrecognized: .neutral
        }
    }

    static func holdReasonLabel(_ reason: CoachingHoldReason?) -> String {
        guard let reason else { return "Keeping your current estimate steady." }
        switch reason {
        case .insufficientHistory:
            return
                "Keeping your current estimate steady until at least 7 days of intake and weigh-ins are logged."
        case .sparseIntake:
            return
                "Keeping your current estimate steady until at least 8 complete or fasting days are logged in the last 14 days."
        case .sparseWeight:
            return
                "Keeping your current estimate steady until at least 3 weigh-ins span the last 14 days."
        case .excessivePartialDays:
            return
                "Four or more recent days are marked partial or uncertain. Classify them to resume automatic updates."
        case .manualMode:
            return "Manual mode is on, so daily targets stay fixed until you edit them."
        case .unrecognized(let value):
            return value.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    static func holdBadgeLabel(_ reason: CoachingHoldReason?) -> String {
        let label = reason.flatMap { SharedConstants.coachingHoldReasonLabels[$0.rawValue] }
        return ["Paused", label].compactMap { $0 }.joined(separator: " · ")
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

    static func recommendationLabel(_ rec: CheckInProposalSnapshotRecommendation) -> String {
        SharedConstants.coachingRecommendationLabels[rec.rawValue] ?? rec.rawValue.capitalized
    }

    static func recommendationTone(_ rec: CheckInProposalSnapshotRecommendation) -> StatusPill.Tone {
        switch rec {
        case .adjust, .maintain: .positive
        case .hold: .warning
        case .manual, .unrecognized: .neutral
        }
    }

    static func checkInStatusLabel(_ status: CheckInDecisionStatus) -> String {
        SharedConstants.coachingCheckInStatusLabels[status.rawValue] ?? status.rawValue.capitalized
    }

    static func checkInStatusTone(_ status: CheckInDecisionStatus) -> StatusPill.Tone {
        switch status {
        case .accepted: .positive
        case .edited: .neutral
        case .proposed, .held: .warning
        case .skipped, .unrecognized: .neutral
        }
    }

    static func safetyAdjustmentLabel(_ code: CheckInProposalSnapshotSafetyAdjustmentsItem) -> String {
        SharedConstants.coachingSafetyAdjustmentLabels[code.rawValue]
            ?? code.rawValue.replacingOccurrences(of: "_", with: " ").capitalized
    }

    static func intakeSourceLabel(_ source: IntakeEvidenceSource?) -> String {
        guard let source else { return "None" }
        return SharedConstants.coachingIntakeSourceLabels[source.rawValue] ?? source.rawValue.capitalized
    }

    static func weightSourceLabel(_ source: WeightEvidenceSource?) -> String {
        guard let source else { return "None" }
        return SharedConstants.coachingWeightSourceLabels[source.rawValue] ?? source.rawValue.capitalized
    }

    static func orderedDayTargets(_ weekly: WeeklyMacroTargets) -> [(
        day: DayCalorieDistributionWeekendDaysItem, target: DailyMacroTarget
    )] {
        [
            (.sun, weekly.byDay.sun),
            (.mon, weekly.byDay.mon),
            (.tue, weekly.byDay.tue),
            (.wed, weekly.byDay.wed),
            (.thu, weekly.byDay.thu),
            (.fri, weekly.byDay.fri),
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
