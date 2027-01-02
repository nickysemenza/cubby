import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

struct MealStockBreakdown: View {
    let mealID: String
    @Environment(AppModel.self) private var appModel
    @State private var result: MealStockOut?
    @State private var failure: String?
    @State private var refresh = 0
    @State private var loading = false

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack {
                CubbySectionHeader("Stock for this meal", style: .editorial)
                Spacer()
                Button(failure == nil ? "Refresh" : "Retry") { refresh += 1 }
                    .disabled(loading)
            }
            if let failure {
                Text(result == nil ? failure : "Showing previous stock. " + failure)
                    .font(.callout)
            }
            if let result {
                stockList(result)
            } else if failure == nil {
                LoadingIndicator(label: "Checking earlier meals")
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
            do {
                let next = try await appModel.client.mealStock(MealStockInput(mealId: mealID))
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

    @ViewBuilder
    private func stockList(_ stock: MealStockOut) -> some View {
        Text("\(stock.toBuy) to buy")
            .font(.subheadline).monospacedDigit()
        if !stock.unexpanded.isEmpty {
            Text("Some sub-recipes couldn't be broken down. Their ingredients are outside this count.")
                .font(.callout).foregroundStyle(.secondary)
        }
        if stock.items.isEmpty {
            Text("No ingredient stock for this meal.")
                .foregroundStyle(.secondary)
        } else {
            if stock.toBuy == 0 {
                Text("No confirmed shortages.")
                    .font(.callout).foregroundStyle(.secondary)
            }
            stockSection(
                "Missing for this meal", items: stock.items.filter { $0.status == .missing }, on: stock.date)
            stockSection(
                "Check stock",
                items: stock.items.filter { $0.status == .unknown || isUnrecognized($0.status) },
                on: stock.date)
            stockSection(
                "Assumed on hand", items: stock.items.filter { $0.status == .staple }, on: stock.date)
            let covered = stock.items.filter { $0.status == .covered }
            if !covered.isEmpty {
                DisclosureGroup("Covered · \(covered.count)") {
                    stockRows(covered, on: stock.date)
                }
            }
        }
    }

    private func isUnrecognized(_ status: MealStockItemStatus) -> Bool {
        if case .unrecognized = status { return true }
        return false
    }

    @ViewBuilder
    private func stockSection(_ title: String, items: [MealStockItem], on date: PlainDate) -> some View {
        if !items.isEmpty {
            Text(title)
                .font(.subheadline.weight(.semibold))
                .accessibilityAddTraits(.isHeader)
            stockRows(items, on: date)
        }
    }

    private func stockRows(_ items: [MealStockItem], on date: PlainDate) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ForEach(items, id: \.key) { item in
                Divider()
                StockIngredient(item: item, date: date)
            }
        }
    }
}

private struct StockIngredient: View {
    let item: MealStockItem
    let date: PlainDate

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ViewThatFits(in: .horizontal) {
                HStack {
                    Text(item.name).fontWeight(.medium)
                    Spacer()
                    Text(status).foregroundStyle(.secondary)
                }
                VStack(alignment: .leading) {
                    Text(item.name).fontWeight(.medium)
                    Text(status).foregroundStyle(.secondary)
                }
            }
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
                    figures
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    figures
                }
            }
            .font(.caption).monospacedDigit()

            ForEach(item.earlierMeals, id: \.mealId) { earlier in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    RecordReferenceLink(
                        ref: RecordReference(entity: .meal, id: earlier.mealId, title: earlier.mealName))
                    let day = earlier.date == date ? "" : earlier.date.rawValue + " · "
                    Text("\(day)Takes \(amount(earlier.used)) first")
                        .foregroundStyle(.secondary)
                }
                .font(.caption)
            }
        }
    }

    @ViewBuilder
    private var figures: some View {
        figure("Need", amount(item.need))
        figure("Have for this meal", item.status == .staple ? "Assumed" : amount(item.available))
        figure("Missing", amount(item.missing))
    }

    private func figure(_ label: String, _ value: String) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(label).foregroundStyle(.secondary)
            Text(value)
        }
        .accessibilityElement(children: .combine)
    }

    private var status: String {
        switch item.status {
        case .missing:
            if let missing = item.missing, missing.least == 0 {
                "Up to \(ValueFormat.amount(unit: item.basisUnit, value: missing.most)) missing"
            } else {
                "\(amount(item.missing)) missing"
            }
        case .unknown, .unrecognized: "Stock unknown"
        case .staple: "Assumed staple"
        case .covered: "Covered"
        }
    }

    private func amount(_ range: StockRangeOut?) -> String {
        guard let range else { return "Unknown" }
        return ValueFormat.amount(
            unit: item.basisUnit, value: range.least, upperValue: range.most == range.least ? nil : range.most
        )
    }
}
