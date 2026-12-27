import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Each batch behind a meal: its cooked weight and where that came from, what was eaten and what is
/// left, and every portion with its share, nutrition and cost. Draws nothing for a meal with no recipes.
struct MealYieldSection: View {
    let mealID: String

    @Environment(AppModel.self) private var appModel
    @State private var batches: [MealYieldBalance]?
    @State private var loadedMealID: String?
    @State private var failure: String?
    @State private var isLoading = false

    var body: some View {
        // A stack, not a Group: the tasks must outlive whichever branch is drawn.
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if let failure {
                InlineLoadFailure(message: failure, isRetrying: isLoading) { await load() }
            }
            if let batches, !batches.isEmpty {
                SummaryBlockHeader("Yield and portions")
                ForEach(batches) { MealBatchView(batch: $0) }
            } else if batches == nil, failure == nil {
                LoadingIndicator(label: "Loading yields")
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("meal.summary.yield")
        .task(id: mealID) {
            // Scrolling back to the same meal rereads it in place.
            if loadedMealID != mealID {
                loadedMealID = mealID
                batches = nil
            }
            await load()
        }
        .task(id: appModel.entityMutationRevision) {
            guard appModel.entityMutationRevision > 0, appModel.entityMutationKeys.contains(.meal)
            else { return }
            await load()
        }
    }

    private func load() async {
        isLoading = true
        defer { isLoading = false }
        do {
            let out = try await appModel.client.mealPreparations(mealID: mealID)
            try Task.checkCancellation()
            batches = out.preparations.map { MealYieldBalance($0, mealID: mealID) }
            failure = nil
        } catch {
            guard !Task.isCancelled else { return }
            failure = error.userMessage
            Diagnostics.report(error, context: "meal.summary.yield")
        }
    }
}

private struct MealBatchView: View {
    let batch: MealYieldBalance

    var body: some View {
        SheetCard {
            header
            balance
            if let over = batch.overAssigned {
                NutritionWarningLine(
                    message:
                        "Portions add up to \(ValueFormat.amount(unit: "g", value: over)) more than the batch."
                )
            }
            ForEach(batch.warnings, id: \.self) { NutritionWarningLine(message: $0) }
            if batch.portions.isEmpty {
                Text("Nobody has a portion yet.")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            ForEach(batch.portions) { portion in
                SheetCardDivider(inset: 0)
                portionRow(portion)
            }
            if let note = batch.note, !note.isEmpty {
                WellInset {
                    Text("Cook's note").cubbyEyebrow()
                    Text(note)
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
    }

    private var header: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            NavigationLink(value: Route.entityDetail(.recipe, id: batch.recipeID)) {
                Text(batch.recipeName)
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.interaction)
                    .multilineTextAlignment(.leading)
            }
            .buttonStyle(.plain)
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text("\(ValueFormat.number(batch.scale))× batch")
                if let day = batch.cookedOn {
                    Text("Leftovers from \(DatePresentation.format(day: day, as: .monthDay) ?? day)")
                }
                if batch.isClosed { Text("Finished") }
            }
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }

    private var balance: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            NutrientGrid(
                facts: [
                    weight("yield", "Cooked weight", batch.yield),
                    weight("eaten", "Eaten", batch.eaten),
                    weight("remaining", "Left", batch.remaining),
                    NutrientFact(id: "cost", label: "Batch cost", amount: batch.cost, style: .currency),
                ])
            Text(basisText)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func weight(_ id: String, _ label: String, _ amount: MeasuredAmount) -> NutrientFact {
        NutrientFact(id: id, label: label, amount: amount, style: .grams)
    }

    private var basisText: String {
        var parts = [
            batch.basis == .missing
                ? "No cooked weight is recorded, so shares and leftovers may be unknown."
                : "Cooked weight: \(batch.basis.label.lowercased())"
        ]
        if !batch.containers.isEmpty {
            parts.append(
                batch.containers.map {
                    "\($0.label) \(ValueFormat.amount(unit: "g", value: $0.grams))"
                }.joined(separator: ", "))
        }
        if let shared = batch.shared.bounds?.lower, shared > 0 {
            parts.append("\(ValueFormat.amount(unit: "g", value: shared)) shared with others")
        }
        return parts.joined(separator: " · ")
    }

    private func portionRow(_ portion: MealYieldBalance.Portion) -> some View {
        let day = portion.otherMeal.map { DatePresentation.format(day: $0, as: .monthDay) ?? $0 }
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text(portion.eater)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                StatusPill(
                    text: portion.state.label, tone: portion.state.pillTone, symbol: portion.state.icon)
                if let day { Text(day).font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary) }
            }
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                Text(portion.amount)
                if portion.batchShare.bounds != nil {
                    Text("\(MeasuredText.value(portion.batchShare, style: .percent))% of batch")
                }
                Text(portion.nutrition.label(.calories)).foregroundStyle(CubbyTokens.foreground)
                Text("P \(portion.nutrition.label(.protein))")
                if portion.cost.bounds != nil || portion.cost.hasPending {
                    Text(MeasuredText.label(portion.cost, style: .currency))
                }
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            [
                portion.eater, portion.state.label, day, portion.amount,
                portion.batchShare.bounds == nil
                    ? nil
                    : "\(MeasuredText.spoken(portion.batchShare, style: .percent)) percent of the batch",
                portion.nutrition.spokenSummary(),
                "cost \(MeasuredText.spoken(portion.cost, style: .currency))",
            ].compactMap { $0 }.joined(separator: ", "))
    }
}
