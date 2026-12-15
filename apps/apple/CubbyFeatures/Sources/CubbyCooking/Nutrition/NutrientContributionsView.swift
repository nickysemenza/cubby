import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Explains one nutrient's total: the foods that make up most of it, the foods whose own range could
/// move it most, and every food whose value is missing.
struct NutrientContributionsDisclosure: View {
    let foods: [MealNutritionFood]

    @State private var isExpanded = false
    @State private var nutrient: DiaryNutrient = .calories

    private var contributions: NutrientContributions<JSONValue> {
        NutrientContributions(
            foods.map { food in
                .init(
                    id: food.id, name: food.name,
                    amount: food.totals.map(nutrient.amount) ?? .missing)
            })
    }

    var body: some View {
        if !foods.isEmpty {
            DisclosureGroup(isExpanded: $isExpanded) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    Picker("Nutrient", selection: $nutrient) {
                        ForEach(DiaryNutrient.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.menu)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    NutrientContributionsList(contributions: contributions, style: nutrient.style)
                        .id(nutrient)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, CubbyTokens.Space.xs)
            } label: {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Image(.breakdown)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityHidden(true)
                    Text("What makes up this total")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                }
            }
            .accessibilityIdentifier("nutrition.contributions")
        }
    }
}

private struct NutrientContributionsList: View {
    typealias Contributions = NutrientContributions<JSONValue>

    let contributions: Contributions
    let style: MeasureStyle

    @State private var showsAll = false

    var body: some View {
        let leading = Contributions.leading(contributions.ranked, count: 5, by: \.lower)
        let widest = Contributions.leading(contributions.widest, count: 3, by: \.spread)
        if !contributions.ranked.isEmpty {
            group("Biggest contributors", entries: showsAll ? contributions.ranked : leading) {
                MeasuredText.label($0.amount, style: style)
            } spoken: {
                MeasuredText.spoken($0.amount, style: style)
            }
            if contributions.ranked.count > leading.count {
                Button(
                    showsAll ? "Show biggest only" : "Show all \(contributions.ranked.count)"
                ) { showsAll.toggle() }
                .font(.caption.weight(.medium))
                .foregroundStyle(CubbyTokens.interaction)
                .buttonStyle(.plain)
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
            }
        }
        if !widest.isEmpty {
            group("Could change the total most", entries: widest) {
                "\(spread($0, reading: .compact)) range"
            } spoken: {
                "its range spans \(spread($0, reading: .spoken))"
            }
        }
        if !contributions.incomplete.isEmpty {
            group("Gaps in the evidence", entries: contributions.incomplete) {
                $0.amount.hasPending
                    ? "Calculating"
                    : $0.amount.hasProxy
                        ? "Limited coverage" : $0.amount.isPartial ? "Partly known" : "Not known"
            } spoken: {
                $0.amount.hasPending
                    ? "still calculating"
                    : $0.amount.hasProxy
                        ? "limited coverage" : $0.amount.isPartial ? "partly known" : "not known"
            }
        }
    }

    private func spread(_ entry: Contributions.Entry, reading: MeasuredText.Reading) -> String {
        let amount = MeasuredAmount(known: entry.amount.bounds?.spread)
        return reading == .spoken
            ? MeasuredText.spoken(amount, style: style) : MeasuredText.label(amount, style: style)
    }

    private func group(
        _ title: String, entries: [Contributions.Entry],
        value: @escaping (Contributions.Entry) -> String,
        spoken: @escaping (Contributions.Entry) -> String
    ) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(title).cubbyEyebrow().accessibilityAddTraits(.isHeader)
            ForEach(entries) { entry in
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        name(entry).lineLimit(1)
                        Spacer(minLength: CubbyTokens.Space.sm)
                        figure(value(entry)).lineLimit(1)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        name(entry).fixedSize(horizontal: false, vertical: true)
                        figure(value(entry)).fixedSize(horizontal: false, vertical: true)
                    }
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("\(entry.name): \(spoken(entry))")
            }
        }
    }

    private func name(_ entry: Contributions.Entry) -> some View {
        Text(entry.name).font(.caption).foregroundStyle(CubbyTokens.foreground)
    }

    private func figure(_ text: String) -> some View {
        Text(text).font(.caption.monospacedDigit()).foregroundStyle(CubbyTokens.foregroundSecondary)
    }
}
