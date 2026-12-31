import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The largest calorie sources the server listed for each day, added up over the period, then the
/// foods whose calories are missing. Each one opens to the days it was on.
struct WeeklyContributorsView: View {
    let days: [DiaryWeekDaySummary]
    let onSelectDay: (String) -> Void

    @State private var basis: DiaryIntakeBasis = .actual
    @State private var showsAll = false

    var body: some View {
        let contributors = DiaryWeekContributors(days: days, basis: basis)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            CubbySectionHeader("Where calories came from", style: .editorial)
            ChoiceStrip(
                "Count", selection: $basis, options: DiaryIntakeBasis.allCases.map { ($0, $0.title) })
            if contributors.isEmpty {
                Text(basis == .actual ? "Nothing eaten in this period." : "Nothing eaten or planned here.")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            } else {
                foods(contributors)
                gaps(contributors)
                Text(
                    "Adds up the \(DiaryWeekContributors.listedPerDay) largest sources of each day, so smaller foods are not listed."
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("nutrition.insights.contributors")
    }

    @ViewBuilder private func foods(_ contributors: DiaryWeekContributors) -> some View {
        let largest = contributors.foods.first?.calories.bounds?.upper ?? 0
        let shown = showsAll ? contributors.foods : Array(contributors.foods.prefix(6))
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ForEach(shown) { food in
                DisclosureGroup {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(food.appearances) { appearance in
                            dayLink(
                                appearance.date,
                                detail: MeasuredText.label(appearance.calories, style: .calories),
                                spoken: MeasuredText.spoken(appearance.calories, style: .calories),
                                note: appearance.isPlanned ? "Planned" : nil)
                        }
                    }
                } label: {
                    foodLabel(food, largest: largest)
                }
            }
            if contributors.foods.count > 6 {
                Button(showsAll ? "Show fewer" : "Show all \(contributors.foods.count)") {
                    showsAll.toggle()
                }
                .font(.caption.weight(.medium))
                .foregroundStyle(CubbyTokens.interaction)
                .buttonStyle(.plain)
                .frame(minHeight: CubbyTokens.hitTarget)
            }
        }
    }

    private func foodLabel(_ food: DiaryWeekContributors.Food, largest: Double) -> some View {
        let count = food.appearances.count
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(food.name).lineLimit(1)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    amount(food).lineLimit(1)
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(food.name).fixedSize(horizontal: false, vertical: true)
                    amount(food).fixedSize(horizontal: false, vertical: true)
                }
            }
            .font(.subheadline)
            .foregroundStyle(CubbyTokens.foreground)
            if largest > 0 {
                NutrientProgressBar(
                    shown: food.calories, goal: .minimum(largest), fill: CubbyTokens.interaction,
                    certainLower: food.calories.total?.lower ?? 0)
            }
            Text("\(count) \(count == 1 ? "day" : "days")")
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "\(food.name): \(MeasuredText.spoken(food.calories, style: .calories, estimated: food.isEstimated)) over \(count) \(count == 1 ? "day" : "days")"
        )
    }

    private func amount(_ food: DiaryWeekContributors.Food) -> some View {
        Text(MeasuredText.label(food.calories, style: .calories, estimated: food.isEstimated))
            .monospacedDigit()
    }

    @ViewBuilder private func gaps(_ contributors: DiaryWeekContributors) -> some View {
        if contributors.gapCount > 0 || !contributors.unreportedDays.isEmpty {
            VStack(alignment: .leading, spacing: 0) {
                Text("Gaps in the evidence")
                    .cubbyEyebrow()
                    .accessibilityAddTraits(.isHeader)
                ForEach(contributors.gaps) { gap in
                    dayLink(
                        gap.date, title: gap.name,
                        detail: gap.calories.bounds == nil
                            ? nil : MeasuredText.label(gap.calories, style: .calories),
                        spoken: MeasuredText.spoken(gap.calories, style: .calories),
                        note: gap.reasons.map(\.label).joined(separator: " · "))
                }
                if contributors.unlistedGapCount > 0 {
                    Text("And \(contributors.unlistedGapCount) more. Open a day to see them all.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                ForEach(contributors.unreportedDays, id: \.self) { day in
                    dayLink(day, detail: nil, spoken: nil, note: "No source breakdown for this day")
                }
            }
        }
    }

    private func dayLink(
        _ date: String, title: String? = nil, detail: String?, spoken: String?, note: String?
    ) -> some View {
        let day = DatePresentation.format(day: date, as: .weekdayMonthDay) ?? date
        let notes = [title == nil ? nil : day, note].compactMap { $0 }.filter { !$0.isEmpty }
        return Button {
            onSelectDay(date)
        } label: {
            HStack(spacing: CubbyTokens.Space.sm) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(title ?? day).font(.caption).foregroundStyle(CubbyTokens.foreground)
                    if !notes.isEmpty {
                        Text(notes.joined(separator: " · "))
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: CubbyTokens.Space.sm)
                if let detail {
                    Text(detail)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                Image(.chevronRight).font(.caption2).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(([title ?? day, spoken].compactMap { $0 } + notes).joined(separator: ", "))
        .accessibilityHint("Opens this day")
    }
}
