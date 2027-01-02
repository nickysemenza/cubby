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
    private var stale = false
    private(set) var rows: [String: [PaidDay]] = [:]
    private(set) var dates: [String] = []
    var reading = MarkSelection()
    private(set) var failed = false
    private(set) var retrying = false

    func request(_ ids: [String]) -> Request { Request(ids: ids, revision: revision) }
    func invalidate() {
        revision += 1
        stale = true
    }
    func load(_ ids: [String], client: CubbyClient) async {
        let requested = Set(ids)
        rows = rows.filter { requested.contains($0.key) }
        let wasFailed = failed
        retrying = wasFailed
        if !wasFailed { failed = false }
        // Shown prices stay until their replacement answers.
        let missing = stale ? ids : ids.filter { rows[$0] == nil }
        var loadFailed = false
        do {
            for start in stride(from: 0, to: missing.count, by: 100) {
                let slice = missing[start..<min(start + 100, missing.count)]
                let results = try await client.productPaidPrices(.init(ids: slice.map { ProductCode($0) }))
                try Task.checkCancellation()
                let groups = Dictionary(grouping: results, by: { $0.productId.rawValue })
                for id in slice {
                    rows[id] = PaidDay.days(groups[id] ?? [])
                }
            }
        } catch {
            guard !Task.isCancelled else { return }
            loadFailed = true
        }
        guard !Task.isCancelled else { return }
        retrying = false
        failed = loadFailed
        if !failed { stale = false }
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
            let dayID = active ?? last.id
            let formattedDay = DatePresentation.format(day: dayID, as: .dateShort) ?? dayID
            HStack(spacing: CubbyTokens.Space.xs) {
                if days.count > 1 {
                    let values = Dictionary(uniqueKeysWithValues: days.map { ($0.id, $0.price) })
                    PeriodSeriesChart(
                        points: prices.dates.map { day in
                            PeriodPoint(
                                id: day,
                                label: DatePresentation.format(day: day, as: .dateShort) ?? day,
                                value: values[day],
                                valueText: values[day]?.usdColumn ?? "No purchase")
                        }, mark: .bar, label: "Paid per stock unit", selection: $prices.reading
                    )
                    .frame(maxWidth: 100)
                }
                VStack(alignment: .trailing, spacing: 0) {
                    Text(selected.map { $0.price.usdColumn + " / unit" } ?? "No purchase")
                    Text(formattedDay).foregroundStyle(.secondary)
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
                        Image(.receipt)
                            .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Receipts")
                }
            }.font(.caption.monospacedDigit()).frame(maxWidth: .infinity, alignment: .trailing)
        } else if prices.failed && prices.rows[id] == nil {
            HStack(spacing: CubbyTokens.Space.xs) {
                Label("Receipts unavailable", icon: .warning)
                    .foregroundStyle(CubbyTokens.warningInk)
                Button {
                    prices.invalidate()
                } label: {
                    Label(
                        prices.retrying ? SharedCopy.Loading.retrying : SharedCopy.Failure.retry,
                        icon: .refresh
                    )
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .disabled(prices.retrying)
            }
            .font(.caption)
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }
}
