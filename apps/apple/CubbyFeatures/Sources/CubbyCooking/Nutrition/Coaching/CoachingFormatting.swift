import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Weight display preference for coaching surfaces. API values stay in kilograms; the UI converts
/// cleanly at display and input boundaries.
package enum CoachingWeightUnit: String, CaseIterable, Hashable, Sendable {
    case lb
    case kg

    package static var systemDefault: Self {
        Locale.autoupdatingCurrent.measurementSystem == .metric ? .kg : .lb
    }

    package var label: String {
        switch self {
        case .lb: "lb"
        case .kg: "kg"
        }
    }

    package func displayValue(fromKg kg: Double) -> Double {
        switch self {
        case .lb: kg * 2.20462262185
        case .kg: kg
        }
    }

    package func kilograms(fromDisplay value: Double) -> Double {
        switch self {
        case .lb: value / 2.20462262185
        case .kg: value
        }
    }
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
    static let minCalorieFloorKcal = 1200
    static let maxCalorieCeilingKcal = 6000
    static let maxLossRatePct = 1.5
    static let maxGainRatePct = 1.0

    static func weight(_ kg: Double?, unit: CoachingWeightUnit) -> String {
        guard let kg else { return "—" }
        let value = unit.displayValue(fromKg: kg)
        return "\(decimal(value, fractionDigits: 1)) \(unit.label)"
    }

    static func signedWeightDelta(_ kg: Double?, unit: CoachingWeightUnit, suffix: String = "") -> String {
        guard let kg else { return "—" }
        let value = unit.displayValue(fromKg: kg)
        let rounded = (value * 100).rounded() / 100
        let sign = rounded > 0 ? "+" : ""
        return "\(sign)\(decimal(rounded, fractionDigits: 2)) \(unit.label)\(suffix)"
    }

    static func velocity(_ kgPerWeek: Double?, unit: CoachingWeightUnit) -> String {
        guard let kgPerWeek else { return "—" }
        let value = unit.displayValue(fromKg: kgPerWeek)
        let rounded = (value * 100).rounded() / 100
        let sign = rounded > 0 ? "+" : ""
        return "\(sign)\(decimal(rounded, fractionDigits: 2)) \(unit.label)/wk"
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
        switch index {
        case 0: "Sunday"
        case 1: "Monday"
        case 2: "Tuesday"
        case 3: "Wednesday"
        case 4: "Thursday"
        case 5: "Friday"
        case 6: "Saturday"
        default: "Day \(index)"
        }
    }

    static func shortWeekday(_ day: DayCalorieDistributionWeekendDaysItem) -> String {
        switch day {
        case .sun: "Sun"
        case .mon: "Mon"
        case .tue: "Tue"
        case .wed: "Wed"
        case .thu: "Thu"
        case .fri: "Fri"
        case .sat: "Sat"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func goalLabel(_ goal: CoachingGoalKind) -> String {
        switch goal {
        case .lose: "Lose weight"
        case .maintain: "Maintain"
        case .gain: "Gain weight"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func goalShortLabel(_ goal: CoachingGoalKind) -> String {
        switch goal {
        case .lose: "Lose"
        case .maintain: "Maintain"
        case .gain: "Gain"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func coachingModeLabel(_ mode: CoachingMode) -> String {
        switch mode {
        case .adaptive: "Adaptive"
        case .manual: "Manual"
        case .unrecognized(let value): value.capitalized
        }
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
            let days = (distribution.weekendDays ?? [.fri, .sat]).map(shortWeekday).joined(separator: ", ")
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

    static func confidenceLabel(_ confidence: CoachingConfidence) -> String {
        switch confidence {
        case .high: "High confidence"
        case .medium: "Moderate confidence"
        case .low: "Early estimate"
        case .none: "No estimate yet"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func confidenceDetail(_ confidence: CoachingConfidence) -> String {
        switch confidence {
        case .high: "Steady recent intake and weigh-ins."
        case .medium: "Good recent coverage; uncertainty narrows with more days."
        case .low: "Building baseline; wide uncertainty range."
        case .none: "Needs paired intake and weigh-ins to estimate."
        case .unrecognized: ""
        }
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
        guard let reason else { return "Paused" }
        return switch reason {
        case .insufficientHistory: "Building 7-day baseline"
        case .sparseIntake: "Paused · Not enough logged days"
        case .sparseWeight: "Paused · Not enough weigh-ins"
        case .excessivePartialDays: "Paused · Partial days need review"
        case .manualMode: "Manual targets active"
        case .unrecognized: "Paused"
        }
    }

    static func completenessLabel(_ kind: DayCompletenessKind) -> String {
        switch kind {
        case .complete: "Complete"
        case .partial: "Partial"
        case .uncertain: "Uncertain"
        case .fasting: "Fasting"
        case .untracked: "Untracked"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func completenessTone(_ kind: DayCompletenessKind) -> StatusPill.Tone {
        switch kind {
        case .complete: .positive
        case .partial, .uncertain: .warning
        case .fasting, .untracked, .unrecognized: .neutral
        }
    }

    static func reviewOptionLabel(_ review: DayCompletenessReview) -> String {
        switch review {
        case .complete: "Complete"
        case .partial: "Partial"
        case .fasting: "Fasting"
        case .untracked: "Untracked"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func reviewOptionDetail(_ review: DayCompletenessReview) -> String {
        switch review {
        case .complete: "Logged all food eaten that day"
        case .partial: "Some food wasn't logged; exclude from energy balance"
        case .fasting: "Intentional 0 kcal day"
        case .untracked: "Not logged; treated as missing, never zero"
        case .unrecognized: ""
        }
    }

    static func completenessSourceLabel(_ source: CompletenessSource) -> String {
        switch source {
        case .inferred: "Inferred"
        case .memberReview: "Reviewed"
        case .historicalImport: "Imported"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func uncertainDayShortReason(for day: CoachingUncertainDay) -> String {
        guard let reason = day.reason else { return "Needs classification" }
        return switch reason {
        case .missingUsualMeal: "A usual meal is missing"
        case .unusuallyLowIntake: "Well below usual intake"
        case .singleEntryLowIntake: "Single low-calorie item"
        case .incompleteFoodNutrition: "Some items missing calories"
        case .missingKcalData: "Logged items missing calories"
        case .noEatenFoodsWithPlansOrSkips: "Only planned or skipped items"
        case .unrecognized(let value): value.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    static func uncertainDayReasonText(for day: CoachingUncertainDay) -> String {
        guard let reason = day.reason else {
            return "Flagged for completeness confirmation."
        }
        switch reason {
        case .unusuallyLowIntake:
            return "Logged calories are unusually low compared to your usual intake."
        case .singleEntryLowIntake:
            return "Only one low-calorie entry was logged."
        case .incompleteFoodNutrition:
            return "One or more logged foods are missing calorie data."
        case .missingKcalData:
            return "Foods were logged without calorie totals."
        case .noEatenFoodsWithPlansOrSkips:
            return "Meals were planned or skipped with no eaten foods logged."
        case .missingUsualMeal:
            return "A meal you usually log is missing and the day's total is below your usual intake."
        case .unrecognized(let value):
            return value.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    static func dayStatusReasonText(for day: CoachingDayStatusOut) -> String? {
        guard let reason = day.reviewReason else { return nil }
        switch reason {
        case .unusuallyLowIntake:
            return "Unusually low logged intake"
        case .singleEntryLowIntake:
            return "Single low-calorie entry"
        case .incompleteFoodNutrition:
            return "Incomplete food nutrition"
        case .missingKcalData:
            return "Missing calorie data"
        case .noEatenFoodsWithPlansOrSkips:
            return "Planned or skipped meals with no eaten logs"
        case .missingUsualMeal:
            return "Usual meal missing"
        case .unrecognized(let value):
            return value.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    static func recommendationLabel(_ rec: CheckInProposalSnapshotRecommendation) -> String {
        switch rec {
        case .adjust: "Adjust targets"
        case .maintain: "Keep targets"
        case .hold: "Hold steady"
        case .manual: "Manual targets"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func recommendationTone(_ rec: CheckInProposalSnapshotRecommendation) -> StatusPill.Tone {
        switch rec {
        case .adjust, .maintain: .positive
        case .hold: .warning
        case .manual, .unrecognized: .neutral
        }
    }

    static func checkInStatusLabel(_ status: CheckInDecisionStatus) -> String {
        switch status {
        case .proposed: "Proposed"
        case .accepted: "Accepted"
        case .edited: "Edited"
        case .skipped: "Skipped"
        case .held: "Held"
        case .unrecognized(let value): value.capitalized
        }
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
        switch code {
        case .rateCapped: "Weekly rate capped to safety bound"
        case .weeklyStepClamped: "Weekly calorie step clamped"
        case .calorieFloorApplied: "Calorie floor applied"
        case .calorieCeilingApplied: "Calorie ceiling applied"
        case .macroFloorAdjusted: "Essential fat floor preserved"
        case .dayDistributionFloorClamped: "Low-day floor clamped"
        case .unrecognized(let value): value.replacingOccurrences(of: "_", with: " ").capitalized
        }
    }

    static func intakeSourceLabel(_ source: IntakeEvidenceSource?) -> String {
        guard let source else { return "None" }
        return switch source {
        case .cubbyDiary: "Cubby diary"
        case .historicalImport: "Imported history"
        case .fasting: "Intentional fast"
        case .unrecognized(let value): value.capitalized
        }
    }

    static func weightSourceLabel(_ source: WeightEvidenceSource?) -> String {
        guard let source else { return "None" }
        return switch source {
        case .healthArchive: "Apple Health"
        case .historicalImport: "Imported history"
        case .unrecognized(let value): value.capitalized
        }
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

    static func todayPlainDate() -> PlainDate {
        PlainDate(rawValue: HouseholdDay.string(for: .now))
    }

    static func shiftPlainDate(_ plainDate: PlainDate, days: Int) -> PlainDate {
        guard let date = HouseholdDay.date(from: plainDate.rawValue) else { return plainDate }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        guard let shifted = calendar.date(byAdding: .day, value: days, to: date) else { return plainDate }
        return PlainDate(rawValue: HouseholdDay.string(for: shifted))
    }
}

// MARK: - Replay Comparison & Independent Switch Readiness

/// Side-by-side statistical summary of imported benchmarks versus Cubby's independently computed
/// causal series over overlapping dates. Benchmarks are never mixed into computed values.
struct CoachingReplayComparison: Equatable, Sendable {
    struct MetricComparison: Equatable, Sendable {
        let overlapDays: Int
        let latestDate: PlainDate
        let latestComputed: Double
        let latestImported: Double
        let meanDelta: Double
        let meanAbsoluteDelta: Double
        let maxAbsoluteDelta: Double
        let source: String?
    }

    let trendWeight: MetricComparison?
    let expenditure: MetricComparison?
    let historicalTargetDays: Int
    let latestHistoricalTargetKcal: Double?
    let latestHistoricalTargetSource: String?

    var hasAnyComparison: Bool {
        trendWeight != nil || expenditure != nil || historicalTargetDays > 0
    }

    static func compute(from series: [CoachingDailyStateOut]) -> Self {
        var trendPairs: [(date: PlainDate, computed: Double, imported: Double, source: String?)] = []
        var expPairs: [(date: PlainDate, computed: Double, imported: Double, source: String?)] = []
        var targetCount = 0
        var latestTarget: Double?
        var latestTargetSource: String?

        for day in series {
            guard let benchmarks = day.benchmarks else { continue }
            if let computed = day.trendWeightKg, let imported = benchmarks.trendWeightKg {
                trendPairs.append((day.date, computed, imported, benchmarks.trendSource))
            }
            if let computed = day.expenditureKcal, let imported = benchmarks.expenditureKcal {
                expPairs.append((day.date, computed, imported, benchmarks.expenditureSource))
            }
            if let target = benchmarks.historicalTargetKcal {
                targetCount += 1
                latestTarget = target
                latestTargetSource = benchmarks.historicalTargetSource
            }
        }

        return Self(
            trendWeight: summarize(trendPairs),
            expenditure: summarize(expPairs),
            historicalTargetDays: targetCount,
            latestHistoricalTargetKcal: latestTarget,
            latestHistoricalTargetSource: latestTargetSource
        )
    }

    private static func summarize(
        _ pairs: [(date: PlainDate, computed: Double, imported: Double, source: String?)]
    ) -> MetricComparison? {
        guard let last = pairs.last else { return nil }
        let deltas = pairs.map { $0.computed - $0.imported }
        let count = Double(deltas.count)
        let meanDelta = deltas.reduce(0, +) / count
        let absDeltas = deltas.map(abs)
        let mae = absDeltas.reduce(0, +) / count
        let maxAbs = absDeltas.max() ?? 0
        return MetricComparison(
            overlapDays: pairs.count,
            latestDate: last.date,
            latestComputed: last.computed,
            latestImported: last.imported,
            meanDelta: meanDelta,
            meanAbsoluteDelta: mae,
            maxAbsoluteDelta: maxAbs,
            source: last.source
        )
    }
}

/// Per-member switch readiness checklist derived purely from current data.
/// Never executes a switch and never waits on the other household member or full Health backfill.
struct CoachingSwitchReadiness: Equatable, Sendable {
    enum ItemStatus: Equatable, Sendable {
        case ready
        case attention
        case optional
        case notReady

        var label: String {
            switch self {
            case .ready: "Ready"
            case .attention: "Needs review"
            case .optional: "Optional"
            case .notReady: "Not yet"
            }
        }

        var tone: StatusPill.Tone {
            switch self {
            case .ready: .positive
            case .attention: .warning
            case .optional, .notReady: .neutral
            }
        }

        var icon: CubbyIcon {
            switch self {
            case .ready: .approve
            case .attention: .warning
            case .optional: .info
            case .notReady: .incomplete
            }
        }
    }

    struct CheckItem: Identifiable, Equatable, Sendable {
        let id: String
        let title: String
        let detail: String
        let status: ItemStatus
    }

    let items: [CheckItem]
    let readyCount: Int
    let requiredCount: Int

    static func evaluate(
        overview: CoachingOverviewOut,
        healthStatus: HealthStatus?,
        replay: CoachingReplayComparison,
        weightUnit: CoachingWeightUnit
    ) -> Self {
        let last14 = Array(overview.series.suffix(14))
        let validIntakeDays = last14.filter {
            $0.dayCompleteness == .complete || $0.dayCompleteness == .fasting
        }.count
        let weighInDays = last14.filter { $0.scaleWeightKg != nil }.count
        let weightCoverage = healthStatus?.coverage.first {
            $0.type.localizedCaseInsensitiveContains("BodyMass")
        }

        var items: [CheckItem] = []

        // 1. Coaching program
        if let program = overview.program {
            items.append(
                CheckItem(
                    id: "program",
                    title: "Member program configured",
                    detail:
                        "\(CoachingFormat.goalLabel(program.goalKind)) · \(CoachingFormat.coachingModeLabel(program.coachingMode)) mode since \(CoachingFormat.fullDate(program.effectiveFrom)).",
                    status: .ready
                ))
        } else {
            items.append(
                CheckItem(
                    id: "program",
                    title: "Member program configured",
                    detail: "Set a goal, protein target, and weekly schedule for \(overview.member.name).",
                    status: .notReady
                ))
        }

        // 2. Scale weight feed (explicitly independent of full archive backfill)
        if weighInDays >= 3 {
            let backfillNote =
                weightCoverage?.complete == false
                ? " Full Health archive backfill is still running, which does not block switching."
                : ""
            items.append(
                CheckItem(
                    id: "weight",
                    title: "Recent scale weight feed",
                    detail: "\(weighInDays) weigh-ins in the last 14 days.\(backfillNote)",
                    status: .ready
                ))
        } else if let status = healthStatus, status.connected {
            items.append(
                CheckItem(
                    id: "weight",
                    title: "Recent scale weight feed",
                    detail:
                        "Apple Health is connected, with \(weighInDays) weigh-in\(weighInDays == 1 ? "" : "s") in the last 14 days (3+ recommended).",
                    status: .attention
                ))
        } else {
            items.append(
                CheckItem(
                    id: "weight",
                    title: "Recent scale weight feed",
                    detail:
                        "\(weighInDays) weigh-in\(weighInDays == 1 ? "" : "s") in the last 14 days. Connect Apple Health on iPhone for automatic scale weights.",
                    status: .notReady
                ))
        }

        // 3. Recent intake completeness
        if validIntakeDays >= 8 {
            items.append(
                CheckItem(
                    id: "intake",
                    title: "14-day intake logging coverage",
                    detail: "\(validIntakeDays) of 14 recent days marked complete or intentional fasting.",
                    status: .ready
                ))
        } else {
            items.append(
                CheckItem(
                    id: "intake",
                    title: "14-day intake logging coverage",
                    detail: "\(validIntakeDays) of 8 minimum valid intake days in the last 14 days.",
                    status: validIntakeDays > 0 ? .attention : .notReady
                ))
        }

        // 4. Uncertain days
        if overview.uncertainDays.isEmpty {
            items.append(
                CheckItem(
                    id: "uncertain",
                    title: "Uncertain days reviewed",
                    detail: "No unresolved uncertain days in the active review window.",
                    status: .ready
                ))
        } else {
            let count = overview.uncertainDays.count
            items.append(
                CheckItem(
                    id: "uncertain",
                    title: "Uncertain days reviewed",
                    detail:
                        "\(count) day\(count == 1 ? "" : "s") flagged for owner completeness confirmation.",
                    status: .attention
                ))
        }

        // 5. Adaptive expenditure estimate
        if let latest = overview.latestState, !latest.isHeld,
            latest.expenditureKcal != nil,
            latest.confidence == .high || latest.confidence == .medium
        {
            items.append(
                CheckItem(
                    id: "expenditure",
                    title: "Adaptive expenditure settled",
                    detail:
                        "\(CoachingFormat.kcal(latest.expenditureKcal)) (\(CoachingFormat.confidenceLabel(latest.confidence))).",
                    status: .ready
                ))
        } else if let latest = overview.latestState, latest.isHeld {
            items.append(
                CheckItem(
                    id: "expenditure",
                    title: "Adaptive expenditure settled",
                    detail: CoachingFormat.holdReasonLabel(latest.holdReason),
                    status: .attention
                ))
        } else {
            items.append(
                CheckItem(
                    id: "expenditure",
                    title: "Adaptive expenditure settled",
                    detail: "Waiting for enough paired intake and weigh-in days to estimate expenditure.",
                    status: .notReady
                ))
        }

        // 6. Optional replay benchmark comparison
        if replay.hasAnyComparison {
            var parts: [String] = []
            if let weight = replay.trendWeight {
                parts.append(
                    "trend MAE \(CoachingFormat.weight(weight.meanAbsoluteDelta, unit: weightUnit)) over \(weight.overlapDays)d"
                )
            }
            if let exp = replay.expenditure {
                parts.append(
                    "expenditure MAE \(CoachingFormat.kcal(exp.meanAbsoluteDelta)) over \(exp.overlapDays)d")
            }
            items.append(
                CheckItem(
                    id: "replay",
                    title: "Historical replay benchmark",
                    detail: parts.isEmpty
                        ? "Imported target snapshots available for comparison."
                        : "Computed vs imported: \(parts.joined(separator: "; ")).",
                    status: .ready
                ))
        } else {
            items.append(
                CheckItem(
                    id: "replay",
                    title: "Historical replay benchmark",
                    detail:
                        "Optional. No imported benchmarks yet; switching does not require historical exports.",
                    status: .optional
                ))
        }

        // 7. Cutover date (informational, no real switch triggered)
        if let cutover = overview.program?.cutoverDate {
            items.append(
                CheckItem(
                    id: "cutover",
                    title: "Individual cutover date",
                    detail:
                        "Configured for \(CoachingFormat.fullDate(cutover)). Days before use historical precedence; days on/after prefer Cubby diary.",
                    status: .ready
                ))
        } else {
            items.append(
                CheckItem(
                    id: "cutover",
                    title: "Individual cutover date",
                    detail:
                        "Not set yet. You can keep reviewing replay and daily targets here without switching now.",
                    status: .optional
                ))
        }

        let required = items.filter { $0.status != .optional }
        let ready = required.filter { $0.status == .ready }.count
        return Self(items: items, readyCount: ready, requiredCount: required.count)
    }
}
