import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

private typealias StockCopy = SharedCopy.MealStock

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
                CubbySectionHeader(StockCopy.title, style: .editorial)
                Spacer()
                Button {
                    refresh += 1
                } label: {
                    Text(failure == nil ? "Refresh" : "Retry")
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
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
        Text(StockCopy.toBuy(count: stock.toBuy.formatted()))
            .font(.subheadline).monospacedDigit()
        if !stock.unexpanded.isEmpty {
            Text("Some sub-recipes couldn't be broken down. Their ingredients are outside this count.")
                .font(.callout).foregroundStyle(.secondary)
        }
        if stock.items.isEmpty {
            Text(StockCopy.empty)
                .foregroundStyle(.secondary)
        } else {
            if stock.toBuy == 0 {
                Text(StockCopy.noShortages)
                    .font(.callout).foregroundStyle(.secondary)
            }
            stockSection(
                StockCopy.missingGroup, items: stock.items.filter { $0.status == .missing }, on: stock.date)
            stockSection(
                StockCopy.checkStock,
                items: stock.items.filter { $0.status == .unknown || isUnrecognized($0.status) },
                on: stock.date)
            stockSection(
                StockCopy.assumedOnHand, items: stock.items.filter { $0.status == .staple }, on: stock.date)
            let covered = stock.items.filter { $0.status == .covered }
            if !covered.isEmpty {
                DisclosureGroup("\(StockCopy.covered) · \(covered.count)") {
                    stockRows(covered, on: stock.date)
                }
            }
            Text(StockCopy.planningNote)
                .font(.caption).foregroundStyle(.secondary)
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
                    statusPill
                }
                VStack(alignment: .leading) {
                    Text(item.name).fontWeight(.medium)
                    statusPill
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

            if let note {
                Text(note).font(.caption).foregroundStyle(.secondary)
            }
            ForEach(item.earlierMeals, id: \.mealId) { earlier in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    RecordReferenceLink(
                        ref: RecordReference(entity: .meal, id: earlier.mealId, title: earlier.mealName))
                    let day = DatePresentation.format(day: earlier.date.rawValue, as: .monthDay)
                    let prefix = earlier.date == date ? "" : (day ?? earlier.date.rawValue) + " · "
                    Text(prefix + StockCopy.takesFirst(amount: amount(earlier.used)))
                        .foregroundStyle(.secondary)
                }
                .font(.caption)
            }
        }
    }

    @ViewBuilder
    private var figures: some View {
        figure(StockCopy.need, amount(item.need))
        figure(StockCopy.have, item.status == .staple ? StockCopy.assumed : amount(item.available))
        figure(StockCopy.missing, amount(item.missing))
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
                StockCopy.possibleShortage(
                    amount: ValueFormat.amount(unit: item.basisUnit, value: missing.most))
            } else {
                StockCopy.shortage(amount: amount(item.missing))
            }
        case .unknown, .unrecognized: StockCopy.unknownStock
        case .staple: StockCopy.assumedStaple
        case .covered: StockCopy.covered
        }
    }

    private var statusPill: some View {
        let tone: StatusPill.Tone =
            switch item.status {
            case .missing: .warning
            case .covered: .positive
            case .staple, .unknown, .unrecognized: .neutral
            }
        return StatusPill(text: status, tone: tone)
    }

    private var note: String? {
        switch item.status {
        case .missing:
            item.hasUnmeasuredNeed == true ? StockCopy.plusUnmeasured : nil
        case .unknown, .unrecognized:
            item.need == nil
                ? StockCopy.missingQuantity
                : (item.hasUnmeasuredNeed == true ? StockCopy.plusUnmeasured : StockCopy.unavailableStock)
        case .staple: StockCopy.stapleAssumption
        case .covered: nil
        }
    }

    private func amount(_ range: StockRangeOut?) -> String {
        guard let range else { return StockCopy.unknown }
        return ValueFormat.amount(
            unit: item.basisUnit, value: range.least, upperValue: range.most == range.least ? nil : range.most
        )
    }
}
