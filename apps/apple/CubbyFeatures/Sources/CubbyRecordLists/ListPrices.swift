import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One request per new page. Keep the date scale common across loaded products.
@Observable @MainActor
final class ListPrices {
    struct Request: Equatable {
        let ids: [String]
        let revision: Int
    }
    private var revision = 0
    private(set) var rows: [String: [PaidDay]] = [:]
    private(set) var dates: [String] = []
    var reading = MarkSelection()
    private(set) var failed = false

    func request(_ ids: [String]) -> Request { Request(ids: ids, revision: revision) }
    func invalidate() {
        revision += 1
        rows.removeAll()
        dates.removeAll()
        reading.release()
    }
    func load(_ ids: [String], client: CubbyClient) async {
        let requested = Set(ids)
        rows = rows.filter { requested.contains($0.key) }
        failed = false
        let missing = ids.filter { rows[$0] == nil }
        do {
            for start in stride(from: 0, to: missing.count, by: 100) {
                let slice = missing[start..<min(start + 100, missing.count)]
                let results = try await client.productPaidPrices(.init(ids: slice.map { ProductCode($0) }))
                try Task.checkCancellation()
                let groups = Dictionary(grouping: results, by: { $0.productId.rawValue })
                for id in slice {
                    rows[id] = Dictionary(grouping: groups[id] ?? [], by: \.date)
                        .compactMap { PaidDay(day: $0.key, lines: $0.value) }.sorted { $0.date < $1.date }
                }
            }
        } catch {
            guard !Task.isCancelled else { return }
            failed = true
        }
        guard !Task.isCancelled else { return }
        dates = Set(rows.values.flatMap { $0.map(\.id) }).sorted()
        reading.prune(to: dates)
    }
}

struct PaidPriceCell: View {
    let id: String
    @Bindable var prices: ListPrices
    var compact = false

    var body: some View {
        if let days = prices.rows[id], let last = days.last,
            days.count > 1 || prices.reading.active != nil || !compact
        {
            let active = prices.reading.active
            let selected = active == nil ? last : days.first { $0.id == active }
            HStack(spacing: CubbyTokens.Space.xs) {
                if days.count > 1 {
                    let values = Dictionary(uniqueKeysWithValues: days.map { ($0.id, $0.price) })
                    PeriodSeriesChart(
                        points: prices.dates.map { day in
                            PeriodPoint(
                                id: day, label: day, value: values[day],
                                valueText: values[day]?.usdColumn ?? "No purchase")
                        }, mark: .bar, label: "Paid per stock unit", selection: $prices.reading
                    )
                    .frame(maxWidth: 100)
                }
                VStack(alignment: .trailing, spacing: 0) {
                    Text(selected.map { $0.price.usdColumn + " / unit" } ?? "No purchase")
                    Text(active ?? last.id).foregroundStyle(.secondary)
                }
                if prices.reading.isLocked, let selected {
                    Menu {
                        ForEach(selected.lines, id: \.expenseId) { line in
                            RecordReferenceLink(
                                ref: RecordReference(
                                    entity: .expense, id: line.expenseId, title: line.expenseName),
                                hasMenu: false)
                        }
                    } label: {
                        Label("Receipts", icon: .receipt)
                    }.labelStyle(.iconOnly)
                }
            }.font(.caption.monospacedDigit()).frame(maxWidth: .infinity, alignment: .trailing)
        } else if prices.failed && prices.rows[id] == nil {
            Button("Retry prices") { prices.invalidate() }
        }
    }
}
