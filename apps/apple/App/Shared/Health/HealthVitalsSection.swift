import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

struct HealthVitalsSection: View {
    let series: [PlotQueryOutputSeriesItem]
    let failure: String?
    let retry: @MainActor () async -> Void

    var body: some View {
        if !series.isEmpty || failure != nil {
            Section("Vitals") {
                if !series.isEmpty {
                    ViewThatFits(in: .horizontal) {
                        HStack(spacing: CubbyTokens.Space.lg) { tiles }
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) { tiles }
                    }
                    .sunroomRowOnPhone()
                }
                if let failure {
                    InlineLoadFailure(message: failure, retry: retry)
                        .sunroomRowOnPhone()
                }
            }
        }
    }

    private var tiles: some View {
        ForEach(series, id: \.id) { item in
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Label(item.label, icon: item.metric == .healthHrv ? .heartRateVariability : .heartRate)
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                Text(PlotAdapter.format(item.total, unit: item.unit))
                    .font(.cubbyData)
                if let range = item.personalNormal {
                    HealthNormalBand(range: range, unit: item.unit)
                }
            }
        }
    }

    static func read(member: LedgerPartyShortcode?, client: CubbyClient) async throws
        -> [PlotQueryOutputSeriesItem]
    {
        let catalog = try await client.cachedPlotCatalog(PlotCatalogInput(member: member))
        let wanted: [PlotMetricId] = [.healthRestingHr, .healthHrv]
        let metrics = wanted.filter { id in catalog.metrics.contains { $0.id == id } }
        guard catalog.healthAuthorized, !metrics.isEmpty,
            let window = PlotAdapter.window(
                endingOn: HouseholdDay.string(for: .now), days: SharedConstants.healthNormalDays + 1)
        else { return [] }

        let result = try await client.plotQuery(
            PlotQueryInput(
                dateFrom: window.from, dateTo: window.to, granularity: .day,
                series: metrics.map { PlotSeriesRequest(metric: $0, filters: .init(member: member)) }
            ))
        return result.series.filter { $0.total != nil }
    }
}

private struct HealthNormalBand: View {
    let range: PlotQueryOutputSeriesItemPersonalNormal
    let unit: PlotUnit

    private func fraction(_ value: Double) -> CGFloat {
        range.max > range.min ? (value - range.min) / (range.max - range.min) : 0.5
    }

    var body: some View {
        GeometryReader { geometry in
            let width = geometry.size.width
            let center = geometry.size.height / 2
            let low = width * fraction(range.low)
            let high = width * fraction(range.high)
            Capsule().fill(CubbyTokens.hairline)
                .frame(height: 2)
                .position(x: width / 2, y: center)
            Capsule().fill(CubbyTokens.interaction.opacity(0.32))
                .frame(width: max(2, high - low), height: 6)
                .position(x: (low + high) / 2, y: center)
            Rectangle().fill(CubbyTokens.interaction)
                .frame(width: 2, height: 9)
                .position(x: width * fraction(range.p50), y: center)
            Circle().fill(
                range.latest < range.low || range.latest > range.high
                    ? CubbyTokens.destructive : CubbyTokens.interaction
            )
            .frame(width: 6, height: 6)
            .position(x: width * fraction(range.latest), y: center)
        }
        .frame(width: 64, height: 14)
        .accessibilityLabel(
            SharedCopy.Health.personalNormal(
                latest: PlotAdapter.format(range.latest, unit: unit),
                days: String(SharedConstants.healthNormalDays),
                low: PlotAdapter.format(range.low, unit: unit),
                high: PlotAdapter.format(range.high, unit: unit),
                median: PlotAdapter.format(range.p50, unit: unit)))
    }
}
