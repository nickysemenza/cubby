import Charts
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One point per purchase date, weighted by the number of packs on each expense.
private struct PaidDay: Identifiable {
    let id: String
    let date: Date
    let lines: [ProductPaidPrice]
    let price: Double

    init?(day: String, lines: [ProductPaidPrice]) {
        let quantity = lines.reduce(0.0) { $0 + $1.quantity }
        guard quantity > 0, let date = HouseholdDay.date(from: day) else { return nil }
        self.date = date
        self.id = day
        self.lines = lines
        price = lines.reduce(0.0) { $0 + Double($1.costMinor) } / 100 / quantity
    }
}

struct ReceiptPriceHistory: View {
    let productID: ProductCode
    @Environment(AppModel.self) private var appModel
    @State private var days: [PaidDay]?
    @State private var selection: Date?
    @State private var locked: String?
    @State private var failure: String?
    @State private var retry = 0

    private var focused: PaidDay? {
        if let locked { return days?.first { $0.id == locked } }
        guard let selection else { return days?.last }
        return days?.min {
            abs($0.date.timeIntervalSince(selection)) < abs($1.date.timeIntervalSince(selection))
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let failure {
                Text(failure).font(.caption).foregroundStyle(CubbyTokens.destructive)
                Button("Retry prices") { retry += 1 }
            }
            if let days, let day = focused {
                LabeledContent("Paid per item", value: day.price.usdColumn + " · " + day.id)
                    .monospacedDigit()
                if days.count > 1 {
                    Chart {
                        ForEach(days) { point in
                            PointMark(x: .value("Date", point.date), y: .value("Paid", point.price))
                                .foregroundStyle(CubbyTokens.interaction)
                                .symbolSize(point.id == day.id ? 54 : 18)
                        }
                        RuleMark(x: .value("Selected date", day.date)).foregroundStyle(.secondary)
                    }
                    .environment(\.timeZone, HouseholdDay.timeZone)
                    .chartXSelection(value: $selection)
                    .frame(height: 112)
                    .accessibilityLabel("Receipt prices per item")
                    HStack {
                        Button("Earlier") { step(-1, day: day, in: days) }.disabled(day.id == days.first?.id)
                        Button("Later") { step(1, day: day, in: days) }.disabled(day.id == days.last?.id)
                        Spacer()
                        if locked != nil {
                            Button("Latest") {
                                locked = nil; selection = nil
                            }
                        } else {
                            Button("Lock") { locked = day.id }
                        }
                    }
                }
                if locked != nil || days.count == 1 {
                    ForEach(day.lines, id: \.expenseId) { line in
                        LabeledContent {
                            Text((Double(line.costMinor) / 100).usdColumn + " ÷ " + line.quantity.formatted())
                                .monospacedDigit()
                        } label: {
                            RecordReferenceLink(
                                ref: RecordReference(
                                    entity: .expense, id: line.expenseId, title: line.expenseName),
                                hasMenu: false)
                        }
                    }
                }
            } else if days != nil {
                Text("No dated purchases with a known quantity.").font(.caption)
            }
        }
        .task(id: retry) {
            do {
                let lines = try await appModel.client.productPaidPrices(.init(ids: [productID]))
                try Task.checkCancellation()
                days = Dictionary(grouping: lines, by: \.date)
                    .compactMap { PaidDay(day: $0.key, lines: $0.value) }
                    .sorted { $0.date < $1.date }
                failure = nil
            } catch {
                if !Task.isCancelled { failure = error.userMessage }
            }
        }
        .onChange(of: appModel.entityMutationRevision) {
            if !appModel.entityMutationKeys.isDisjoint(with: [.purchase, .expense, .product]) {
                locked = nil
                selection = nil
                retry += 1
            }
        }
    }

    private func step(_ delta: Int, day: PaidDay, in days: [PaidDay]) {
        guard let index = days.firstIndex(where: { $0.id == day.id }), days.indices.contains(index + delta)
        else { return }
        locked = days[index + delta].id
    }
}
