import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

struct DiaryEntryReviewPreview: View {
    let preview: EntryChangeOut

    static func canApply(_ preview: EntryChangeOut) -> Bool {
        preview.canApply && !preview.fingerprint.isEmpty && !preview.rows.isEmpty
            && preview.rows.allSatisfy { row in
                guard row.blocked == nil else { return false }
                switch row.action {
                case .keep, .remove: return true
                case .relink:
                    // Missing nutrition can be acknowledged. An unusable measurement needs correction.
                    return row.after != nil && row.warnings.allSatisfy { $0 == .nutritionUnknown }
                case .unrecognized: return false
                }
            }
    }

    var body: some View {
        Section {
            ForEach(preview.rows, id: \.entry) { row in
                rowReview(row)
            }
        } header: {
            Text("Entries")
        } footer: {
            if !Self.canApply(preview) {
                Text("Go back to address blocked entries or correct amounts, then preview again.")
            }
        }
        Section("Daily nutrition") {
            ForEach(preview.impact, id: \.self) { day in
                dayReview(day)
            }
        }
    }

    private func rowReview(_ row: DiaryEntryReviewRow) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(row.before.name)
                .font(.headline)
            Text(
                DiaryEntryReviewFormat.context(
                    row.eater.name,
                    DatePresentation.format(day: row.date.rawValue, as: .weekdayMonthDay)
                        ?? row.date.rawValue,
                    actionLabel(row.action)
                )
            )
            .font(.subheadline)
            .foregroundStyle(.secondary)
            if let after = row.after, row.action == .relink {
                if row.before.name != after.name {
                    DiaryEntryReviewComparison(label: "Food", before: row.before.name, after: after.name)
                }
                if row.before.amount != after.amount || row.before.grams != after.grams {
                    DiaryEntryReviewComparison(
                        label: "Amount",
                        before: DiaryEntryReviewFormat.amount(row.before.amount, grams: row.before.grams),
                        after: DiaryEntryReviewFormat.amount(after.amount, grams: after.grams))
                }
                DiaryEntryReviewNutritionChanges(before: row.before.nutrition, after: after.nutrition)
            } else {
                Text(DiaryEntryReviewFormat.amount(row.before.amount, grams: row.before.grams))
                    .foregroundStyle(.secondary)
            }

            if let block = row.blocked {
                Label(blockLabel(block), icon: .warning)
            }
            ForEach(row.warnings, id: \.self) { warning in
                Label(warningLabel(warning), icon: .warning)
            }
            if !row.becomesUnknown.isEmpty {
                let names = row.becomesUnknown.map { DiaryEntryReviewFormat.nutrientLabel($0.rawValue) }
                Text("Becomes unknown: \(names.joined(separator: ", "))")
                    .font(.subheadline)
            }
            DiaryEntryReviewEvidence(evidence: row.evidence)
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private func dayReview(_ day: DiaryEntryDayImpact) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text(
                DiaryEntryReviewFormat.context(
                    day.eater.name,
                    DatePresentation.format(day: day.date.rawValue, as: .weekdayMonthDay) ?? day.date.rawValue
                )
            )
            .font(.headline)
            .accessibilityAddTraits(.isHeader)

            if day.actual == day.projected {
                totalsReview("Eaten and projected", change: day.actual)
            } else {
                totalsReview("Eaten", change: day.actual)
                totalsReview("Projected", change: day.projected)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private func totalsReview(_ title: String, change: DiaryTotalsChange) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(title)
                .font(.subheadline.weight(.semibold))
            let changes = DiaryEntryReviewNutritionChanges(before: change.before, after: change.after)
            if changes.isEmpty {
                if (change.before == nil) != (change.after == nil) {
                    DiaryEntryReviewComparison(
                        label: "Counted intake",
                        before: change.before == nil ? "No entries count" : "Nutrition unknown",
                        after: change.after == nil ? "No entries count" : "Nutrition unknown")
                } else {
                    Text("No change to nutrition totals.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            } else {
                changes
            }
        }
    }

    private func actionLabel(_ action: DiaryEntryReviewRowAction) -> String {
        switch action {
        case .relink: "Relink"
        case .keep: "Keep"
        case .remove: "Remove"
        case .unrecognized: "Unsupported change"
        }
    }

    private func blockLabel(_ block: MealEntryChangeBlock) -> String {
        switch block {
        case .amountMissing: "Enter the measured amount before relinking."
        case .alreadyLinked: "This entry is already linked to that food."
        case .unrecognized: "This entry is blocked by the server."
        }
    }

    private func warningLabel(_ warning: MealEntryChangeWarning) -> String {
        switch warning {
        case .amountNotConvertible:
            "The catalog food cannot convert this amount. Enter a supported measurement."
        case .nutritionUnknown: "The catalog food has no known calorie value for this amount."
        case .unrecognized: "The server returned a warning this app cannot review."
        }
    }
}

private struct DiaryEntryReviewNutritionChanges: View {
    let before: CompactNutrition?
    let after: CompactNutrition?

    private var changed: [NutrientCatalogItem] {
        NutrientCatalogItem.all.filter { item in
            estimate(before, key: item.key) != estimate(after, key: item.key)
        }
    }

    var isEmpty: Bool { changed.isEmpty }

    var body: some View {
        ForEach(changed.filter { $0.group == .macros }) { item in
            comparison(item)
        }
        let other = changed.filter { $0.group != .macros }
        if !other.isEmpty {
            DisclosureGroup("Other nutrient changes") {
                ForEach(other) { item in
                    comparison(item)
                }
            }
        }
    }

    private func comparison(_ item: NutrientCatalogItem) -> some View {
        DiaryEntryReviewComparison(
            label: item.label,
            before: description(before, item: item),
            after: description(after, item: item))
    }

    private func description(_ values: CompactNutrition?, item: NutrientCatalogItem) -> String {
        guard let values else { return "No entries count" }
        let measurement = estimate(values, key: item.key)
        guard let total = measurement.total else {
            return measurement.hasPending ? "Still calculating" : "Unknown"
        }
        let low = DiaryEntryReviewFormat.decimal(total.lower)
        let high = DiaryEntryReviewFormat.decimal(total.upper)
        let figures = total.isPoint ? low : "\(low) to \(high)"
        var result = "\(figures) \(item.unit)"
        if measurement.hasProxy {
            result += " estimated from \(measurement.covered) of \(measurement.alternatives) alternatives"
        }
        if measurement.hasUnknownContribution {
            result +=
                measurement.hasPending
                ? " so far, some values still calculating" : " known, some values missing"
        }
        if !total.supplementFdcIds.isEmpty {
            result += ", includes a USDA estimate"
        }
        if total.inferredZeroCount > 0 {
            result += ", includes zero inferred from labels"
        }
        return result
    }

    private func estimate(_ values: CompactNutrition?, key: String) -> MeasuredAmount {
        MeasuredAmount(values?[key] ?? nil)
    }
}

struct DiaryEntryReviewEvidence: View {
    let evidence: MealEntryEvidence?

    var body: some View {
        if let evidence {
            DisclosureGroup("Original evidence") {
                if let name = evidence.name {
                    LabeledContent("Food", value: name)
                }
                if let serving = evidence.serving {
                    LabeledContent("Recorded serving", value: DiaryEntryReviewFormat.amount(serving))
                }
                if let grams = evidence.grams {
                    LabeledContent("Recorded weight", value: "\(DiaryEntryReviewFormat.decimal(grams)) g")
                }
                if let localTime = evidence.localTime {
                    LabeledContent("Recorded local time", value: localTime)
                }
                if let usda = evidence.usda {
                    LabeledContent("USDA food", value: usda.description)
                    LabeledContent("USDA data type", value: usda.dataTypeLabel)
                }
                if let estimate = evidence.estimate {
                    let method = estimate.method.rawValue.replacingOccurrences(of: "_", with: " ").capitalized
                    LabeledContent("Estimate method", value: method)
                    if let note = estimate.note.valueIfPresent ?? nil {
                        Text(note)
                    }
                }
                if let nutrients = evidence.nutrients {
                    ForEach(nutrients.keys.sorted(), id: \.self) { key in
                        if let value = nutrients[key] {
                            LabeledContent(
                                DiaryEntryReviewFormat.nutrientLabel(key),
                                value: DiaryEntryReviewFormat.recordedNutrient(value, key: key))
                        }
                    }
                }
            }
        }
    }
}

struct DiaryEntryReviewComparison: View {
    let label: String
    let before: String
    let after: String

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label)
                .font(.subheadline.weight(.medium))
            Text("Before: \(before)")
                .foregroundStyle(.secondary)
            Text("After: \(after)")
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }
}

enum DiaryEntryReviewFormat {
    static func context(_ parts: String?...) -> String { parts.compactMap { $0 }.joined(separator: " · ") }

    static func amount(_ value: MealFoodAmount?, grams: Double? = nil) -> String {
        if let value {
            let recorded = ValueFormat.amount(unit: value.unit, value: value.value)
            if let grams, value.unit != "g" { return "\(recorded) (\(decimal(grams)) g)" }
            return recorded
        }
        if let grams { return "\(decimal(grams)) g" }
        return "No amount recorded"
    }

    static func number(from input: String) -> Double? {
        CoachingFormat.parseDecimal(input)
    }

    static func decimal(_ value: Double) -> String {
        ValueFormat.count(value, maxFractionDigits: 2)
    }

    static func nutrient(_ value: Double?, item: NutrientCatalogItem) -> String {
        value.map { "\(decimal($0)) \(item.unit)" } ?? "Unknown"
    }

    static func nutrientLabel(_ key: String) -> String {
        NutrientCatalogItem.all.first { $0.key == key }?.label ?? key
    }

    static func recordedNutrient(_ value: Double, key: String) -> String {
        guard let item = NutrientCatalogItem.all.first(where: { $0.key == key }) else {
            return decimal(value)
        }
        return nutrient(value, item: item)
    }
}
