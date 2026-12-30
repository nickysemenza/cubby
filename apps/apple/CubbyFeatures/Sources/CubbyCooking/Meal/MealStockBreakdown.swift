import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Current stock is available from today forward. Historical plans keep their shopping week.
extension ShoppingListInput {
    static func throughMealDay(_ day: String, today: String = HouseholdDay.string(for: Date())) -> Self? {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        guard let date = HouseholdDay.date(from: day),
            let start = calendar.date(
                byAdding: .day, value: 1 - calendar.component(.weekday, from: date), to: date)
        else { return nil }
        return Self(
            from: day >= today ? PlainDate(rawValue: today) : PlainDate(start, in: calendar.timeZone),
            to: PlainDate(rawValue: day))
    }
}

struct MealStockBreakdown: View {
    let mealID: String
    let day: String
    @Environment(AppModel.self) private var appModel
    @State private var result: ShoppingListOut?
    @State private var failure: String?
    @State private var refresh = 0
    @State private var loading = false

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack {
                CubbySectionHeader("Stock by meal", style: .editorial)
                Spacer()
                Button(failure == nil ? "Refresh" : "Retry") { refresh += 1 }
                    .disabled(loading)
            }
            if let failure {
                Text(result == nil ? failure : "Showing previous stock. " + failure)
                    .font(.callout)
            }
            if let result {
                let items = result.items.filter { item in item.perMeal.contains { $0.mealId == mealID } }
                let buy = items.filter { $0.membership == .buy }
                Text("Plan from \(result.from.rawValue) through \(day) · \(buy.count) to buy")
                    .font(.caption).foregroundStyle(.secondary)
                if !result.omittedMeals.isEmpty || !result.unexpanded.isEmpty {
                    Text("Some needs could not be calculated. Review the plan before shopping.")
                }
                if items.isEmpty { Text("No ingredient breakdown for this meal.") }
                ForEach(buy + items.filter { $0.membership != .buy }, id: \.self) { item in
                    Divider()
                    StockIngredient(item: item, mealID: mealID)
                }
            } else if failure == nil {
                LoadingIndicator(label: "Checking earlier meals")
            }
            if let range = ShoppingListInput.throughMealDay(day) {
                OpenOnWebButton(
                    target: .route(
                        path: "/meals/shopping-list",
                        query: ["from": range.from.rawValue, "to": day, "view": "matrix"]),
                    label: "Check off the shopping list")
            }
        }
        .reloadsForEntityChanges(of: [.meal, .recipe, .inventory, .product, .ingredient]) {
            refresh += 1
        }
        .task(id: refresh) {
            let generation = refresh
            loading = true
            defer {
                if generation == refresh { loading = false }
            }
            guard let input = ShoppingListInput.throughMealDay(day) else {
                failure = "Check the meal date."
                return
            }
            do {
                let next = try await appModel.client.mealShoppingList(input)
                try Task.checkCancellation()
                guard generation == refresh else { return }
                result = next
                failure = nil
            } catch {
                guard !Task.isCancelled, generation == refresh else { return }
                failure = error.userMessage
            }
        }
    }
}

private struct StockIngredient: View {
    let item: ShoppingListItem
    let mealID: String

    var body: some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                ForEach(item.stock ?? [], id: \.productId) { stock in
                    Text(stock.name ?? "Matching product").font(.subheadline.bold())
                    if let quantities = stock.quantities {
                        Text(
                            "On hand \(ValueFormat.amount(unit: item.basisUnit, value: quantities.onHand)) · Held \(amount(quantities.reserved))"
                        )
                    }
                    if !stock.incomparable.isEmpty { Text("Some quantities use incompatible units.") }
                }
                ForEach(item.perMeal.stableKeyed { "\($0.mealId):\($0.date.rawValue)" }) { entry in
                    let line = entry.value
                    Text("\(line.date.rawValue) · \(line.mealName)")
                        .fontWeight(line.mealId == mealID ? .bold : .regular)
                    if case .value(let allocation?) = line.allocation {
                        Text("Start \(amount(allocation.opening)) · Need \(amount(allocation.demand))")
                        Text(
                            "Used \(amount(allocation.used)) · Left \(amount(allocation.left)) · Short \(amount(allocation.unmet))"
                        )
                    } else {
                        Text(reason(line)).foregroundStyle(.secondary)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .font(.caption).monospacedDigit()
        } label: {
            ViewThatFits(in: .horizontal) {
                HStack {
                    Text(item.name); Spacer(); Text(status).monospacedDigit()
                }.fixedSize(horizontal: true, vertical: false)
                VStack(alignment: .leading) {
                    Text(item.name); Text(status).monospacedDigit()
                }
            }
        }
    }

    private var status: String {
        switch item.membership {
        case .covered: "Covered"
        case .usuallyOnHand: "Assumed on hand"
        case .buy:
            if let short = item.shortfall {
                "Plan short "
                    + ValueFormat.amount(
                        unit: item.basisUnit, value: short,
                        upperValue: item.shortfallUpper.valueIfPresent ?? nil)
            } else {
                "Check quantity"
            }
        case .unrecognized: "Check stock"
        }
    }

    private func amount(_ range: StockRangeOut) -> String {
        ValueFormat.amount(
            unit: item.basisUnit, value: range.least, upperValue: range.most == range.least ? nil : range.most
        )
    }

    private func reason(_ line: ShoppingListContribution) -> String {
        switch line.unallocatedReason.valueIfPresent ?? nil {
        case .optional: "Optional"
        case .unmeasured: "To taste"
        case .missingAmount: "Missing quantity"
        case .incompatibleNeeds, .incomparableStock: "Units cannot be compared"
        default: "No stock allocation"
        }
    }
}
