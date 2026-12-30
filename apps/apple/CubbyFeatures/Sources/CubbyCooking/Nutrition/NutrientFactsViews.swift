import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// One nutrient as it prints and is spoken, shared by every screen that lists nutrition.
struct NutrientFact: Identifiable {
    let id: String
    let label: String
    /// The figure alone; `unit` prints smaller beside it.
    let value: String
    let unit: String?
    let spoken: String
    var dailyValue: String?
    var spokenDailyValue: String?
    var note: String?
    var isPartial = false

    var text: String { [value, unit].compactMap { $0 }.joined(separator: " ") }

    init(
        id: String, label: String, amount: MeasuredAmount, style: MeasureStyle, estimated: Bool = false,
        dailyValue: Double? = nil
    ) {
        self.id = id
        self.label = label
        value = MeasuredText.value(amount, style: style, estimated: estimated)
        // A dash or "Pending" has no unit to state.
        unit = amount.total == nil ? nil : style.unit
        spoken = MeasuredText.spoken(amount, style: style, estimated: estimated)
        isPartial = amount.bounds != nil && amount.hasUnknownContribution
        if !amount.isPartial, let dailyValue, dailyValue > 0,
            let bounds = amount.bounds, bounds.supplementFdcIds.isEmpty
        {
            let share = amount.scaled(by: 100 / dailyValue)
            self.dailyValue = "\(MeasuredText.value(share, style: .percent))% DV"
            spokenDailyValue =
                "\(MeasuredText.figure(bounds.scaled(by: 100 / dailyValue), style: .percent, reading: .spoken)) percent of daily value"
        }
        if let count = amount.bounds?.inferredZeroCount, count > 0 {
            note = "\(count) inferred from label"
        }
    }

    init(_ nutrient: DiaryNutrient, in rollup: MacroRollup) {
        self.init(
            id: nutrient.manualKey, label: nutrient.label, amount: rollup[nutrient], style: nutrient.style,
            estimated: rollup.hasEstimates)
    }

    init(_ item: NutrientCatalogItem, amount: MeasuredAmount) {
        self.init(
            id: item.key, label: item.label, amount: amount, style: item.style, dailyValue: item.dailyValue)
    }

    /// A figure a label or USDA states, printed with the digits it was recorded with.
    init(stated row: NutritionDisplayFacts.Row) {
        let item = NutrientCatalogItem.all.first { $0.key == row.key }
        self.init(
            id: row.key, label: item?.label ?? row.label, amount: MeasuredAmount(known: row.amount),
            style: item?.style ?? .number, dailyValue: item?.dailyValue, stated: row)
    }

    private init(
        id: String, label: String, amount: MeasuredAmount, style: MeasureStyle, dailyValue: Double?,
        stated row: NutritionDisplayFacts.Row
    ) {
        let derived = NutrientFact(
            id: id, label: label, amount: amount, style: style, dailyValue: dailyValue)
        guard let amount = row.amount else {
            self = derived
            return
        }
        self = NutrientFact(
            id: id, label: label, value: ValueFormat.number(amount), unit: style.unit,
            spoken: row.isInferred ? "zero, inferred from label" : derived.spoken,
            dailyValue: derived.dailyValue, spokenDailyValue: derived.spokenDailyValue,
            note: row.isInferred ? "Inferred from label" : nil)
    }

    private init(
        id: String, label: String, value: String, unit: String?, spoken: String, dailyValue: String?,
        spokenDailyValue: String?, note: String?
    ) {
        self.id = id
        self.label = label
        self.value = value
        self.unit = unit
        self.spoken = spoken
        self.dailyValue = dailyValue
        self.spokenDailyValue = spokenDailyValue
        self.note = note
    }

    fileprivate var accessibilityText: String {
        let stated = [spoken, spokenDailyValue].compactMap { $0 }.joined(separator: ", ")
        return "\(label): \(stated)"
    }
}

extension NutrientCatalogItem {
    var style: MeasureStyle { isCalories ? .calories : .mass(unit) }
}

/// Key nutrients at a glance: one line, then two across, then one column. A figure never wraps its
/// unit or its `+` onto a second line.
struct NutrientGrid: View {
    let facts: [NutrientFact]
    var prominent = false
    var showsIcons = false

    private var pairs: [[NutrientFact]] {
        stride(from: 0, to: facts.count, by: 2).map { Array(facts[$0..<min($0 + 2, facts.count)]) }
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
                ForEach(facts) { cell($0) }
            }
            Grid(
                alignment: .leading, horizontalSpacing: CubbyTokens.Space.md,
                verticalSpacing: CubbyTokens.Space.sm
            ) {
                ForEach(pairs, id: \.first?.id) { pair in
                    GridRow { ForEach(pair) { cell($0) } }
                }
            }
            column(wrapping: false)
            column(wrapping: true)
        }
    }

    private func column(wrapping: Bool) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ForEach(facts) { cell($0, wrapping: wrapping) }
        }
    }

    private func icon(_ fact: NutrientFact) -> CubbyIcon? {
        fact.id == "cost" ? .money : DiaryNutrient.allCases.first { $0.manualKey == fact.id }?.icon
    }

    private func cell(_ fact: NutrientFact, wrapping: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                if showsIcons, let icon = icon(fact) { NutritionMetricIcon(icon: icon) }
                Text(fact.label)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Text(fact.value)
                    .font(
                        prominent ? .title3.weight(.semibold).monospacedDigit() : .callout.monospacedDigit())
                if let unit = fact.unit {
                    Text(unit)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .lineLimit(wrapping ? nil : 1)
            .fixedSize(horizontal: !wrapping, vertical: true)
            if let note = fact.note {
                Text(note)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(fact.accessibilityText)
    }
}

/// One nutrient per row, with its daily value where the catalog has one.
struct NutrientRow: View {
    let fact: NutrientFact

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                name
                Spacer(minLength: CubbyTokens.Space.sm)
                value.lineLimit(1)
                dailyValue.frame(minWidth: 48, alignment: .trailing)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                name
                value.fixedSize(horizontal: false, vertical: true)
                dailyValue
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(fact.accessibilityText)
    }

    private var name: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
            Text(fact.label)
                .font(.caption)
                .foregroundStyle(CubbyTokens.foreground)
            if fact.isPartial { SummaryFloorMarker() }
            if let note = fact.note {
                Text(note).font(.caption2).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private var value: some View {
        Text(fact.text)
            .font(.caption.weight(.medium).monospacedDigit())
            .foregroundStyle(fact.unit == nil ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
    }

    @ViewBuilder private var dailyValue: some View {
        if let text = fact.dailyValue {
            Text(text)
                .font(.caption2.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

/// Every catalog nutrient in its group, from whatever supplies the amounts.
struct NutrientCatalogRows: View {
    var excluding: Set<String> = []
    let amount: (NutrientCatalogItem) -> MeasuredAmount

    var body: some View {
        ForEach(NutrientCatalogItem.Group.allCases) { group in
            let items = NutrientCatalogItem.all.filter { $0.group == group && !excluding.contains($0.key) }
            if !items.isEmpty {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(group.rawValue).cubbyEyebrow().accessibilityAddTraits(.isHeader)
                    ForEach(items) { NutrientRow(fact: NutrientFact($0, amount: amount($0))) }
                }
            }
        }
    }
}

/// One product's stated nutrition: its basis, the key macros, then every other figure it states.
/// Figures belong to that basis; nothing here is an aggregate.
package struct NutritionDisplayFacts: View {
    package struct Row: Hashable {
        let key: String
        let label: String
        let amount: Double?
        let isInferred: Bool

        package init(key: String, label: String, amount: Double?, isInferred: Bool) {
            self.key = key
            self.label = label
            self.amount = amount
            self.isInferred = isInferred
        }

        init?(_ raw: JSONValue) {
            guard let label = raw["label"]?.stringValue else { return nil }
            self.init(
                key: raw["key"]?.stringValue ?? label, label: label, amount: raw["amount"]?.doubleValue,
                isInferred: raw["inferred"]?.boolValue == true)
        }
    }

    private let basis: String
    private let rows: [Row]

    package init(basis: String, rows: [Row]) {
        self.basis = basis
        self.rows = rows
    }

    private static let keyNutrients = DiaryNutrient.allCases.filter { $0 != .fiber }.map(\.manualKey)

    package var body: some View {
        let facts = rows.map { NutrientFact(stated: $0) }
        let leading = Self.keyNutrients.compactMap { key in facts.first { $0.id == key } }
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if !basis.isEmpty {
                Text(basis).font(.subheadline.weight(.medium))
            }
            if !leading.isEmpty { NutrientGrid(facts: leading) }
            ForEach(facts.filter { fact in !Self.keyNutrients.contains(fact.id) }) { NutrientRow(fact: $0) }
        }
    }
}
