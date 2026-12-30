import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Observation
import SwiftUI

/// Time windows for the Health archive's body composition lanes.
nonisolated enum HealthBodyCompositionRange: String, CaseIterable, Hashable, Sendable {
    case ninetyDays
    case oneYear
    case all

    var label: String {
        switch self {
        case .ninetyDays: "90D"
        case .oneYear: "1Y"
        case .all: "10Y"
        }
    }

    var days: Int {
        switch self {
        case .ninetyDays: 90
        case .oneYear: 365
        case .all: 3650
        }
    }

    var granularity: PlotGranularity {
        switch self {
        case .ninetyDays, .oneYear: .week
        case .all: .month
        }
    }

    var compare: PlotCompareMode {
        switch self {
        case .ninetyDays, .oneYear: .previousPeriod
        case .all: .none
        }
    }

    var trimLeadingEmpty: Bool {
        self == .all
    }

    var spanLabel: String {
        switch self {
        case .ninetyDays: "90d avg"
        case .oneYear: "1y avg"
        case .all: "10y avg"
        }
    }
}

/// The archive's body composition lanes (scale weight, lean body mass, body fat %, and BMI) on one
/// shared time spine, gated on `plot.catalog` health authorization.
@MainActor
@Observable
final class HealthBodyCompositionModel {
    static let metrics: [PlotMetricId] = [
        .coachingScaleWeight,
        .healthLeanBodyMass,
        .healthBodyFat,
        .healthBmi,
    ]

    var range: HealthBodyCompositionRange = .oneYear
    var selection = MarkSelection()
    private(set) var frame: PlotFrame?
    private(set) var loadedRange: HealthBodyCompositionRange?
    private(set) var failure: String?
    /// Keeps the range picker visible once the member has shown data, even if a narrower range is empty.
    private(set) var hasObservedData = false
    private var generation = 0

    /// The body composition query for `member` over `range` ending `today`.
    static func request(
        catalog: PlotCatalogOutput,
        member: LedgerPartyShortcode?,
        range: HealthBodyCompositionRange,
        today: String
    ) -> PlotQueryInput? {
        guard catalog.healthAuthorized else { return nil }
        let offered = Set(catalog.metrics.map(\.id))
        let available = metrics.filter { offered.contains($0) }
        guard !available.isEmpty,
            let window = PlotAdapter.window(endingOn: today, days: range.days)
        else {
            return nil
        }
        return PlotQueryInput(
            dateFrom: window.from,
            dateTo: window.to,
            granularity: range.granularity,
            compare: range.compare,
            trimLeadingEmpty: range.trimLeadingEmpty ? true : nil,
            series: available.map { metric in
                PlotSeriesRequest(
                    seriesKey: metric.rawValue,
                    metric: metric,
                    filters: .init(member: member)
                )
            }
        )
    }

    /// Observed lanes in display order; series with no readings in the window stay out.
    static func lanes(_ frame: PlotFrame) -> [PlotLane] {
        let byMetric = Dictionary(
            frame.parts.map { ($0.metric, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        return metrics.compactMap { metric in
            guard let lane = byMetric[metric], lane.points.contains(where: { $0.value != nil }) else {
                return nil
            }
            return lane
        }
    }

    /// Hides the section on a 403 refusal, as a revoked catalog does; other errors offer a retry.
    static func failureMessage(for error: any Error) -> String? {
        (error as? CubbyAPIError)?.status == 403 ? nil : error.userMessage
    }

    func load(
        member: LedgerPartyShortcode?,
        client: CubbyClient,
        forceRefreshCatalog: Bool = false,
        now: Date = .now
    ) async {
        generation += 1
        let current = generation
        let requestedRange = range
        selection.release()
        do {
            let catalog = try await client.cachedPlotCatalog(
                PlotCatalogInput(member: member), forceRefresh: forceRefreshCatalog)
            try Task.checkCancellation()
            guard current == generation else { return }
            guard
                let request = Self.request(
                    catalog: catalog,
                    member: member,
                    range: requestedRange,
                    today: HouseholdDay.string(for: now)
                )
            else {
                frame = nil
                loadedRange = nil
                failure = nil
                if !catalog.healthAuthorized { hasObservedData = false }
                return
            }
            let output = try await client.plotQuery(request)
            try Task.checkCancellation()
            guard current == generation else { return }
            let loaded = PlotAdapter.frame(output)
            frame = loaded
            loadedRange = requestedRange
            if !Self.lanes(loaded).isEmpty {
                hasObservedData = true
            }
            failure = nil
        } catch {
            guard !error.isCancellation, current == generation else { return }
            frame = nil
            loadedRange = nil
            selection.release()
            failure = Self.failureMessage(for: error)
            if failure != nil {
                Diagnostics.report(error, context: "health.body-composition")
            } else {
                hasObservedData = false
            }
        }
    }

    func reset() {
        generation += 1
        frame = nil
        loadedRange = nil
        failure = nil
        hasObservedData = false
        selection.release()
    }
}

/// Synced body composition lanes (scale weight, lean body mass, body fat %, and BMI) bound to one
/// shared `MarkSelection` so scrubbing any lane reads every metric at the same period.
struct HealthBodyCompositionSection: View {
    let member: LedgerPartyShortcode?
    @Bindable var model: HealthBodyCompositionModel
    @Environment(AppModel.self) private var appModel

    var body: some View {
        let lanes = model.frame.map(HealthBodyCompositionModel.lanes) ?? []
        if !lanes.isEmpty || model.hasObservedData || model.failure != nil {
            Section {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    ChoiceStrip(
                        "Range",
                        selection: $model.range,
                        options: HealthBodyCompositionRange.allCases.map { ($0, $0.label) }
                    )

                    if let frame = model.frame, let loadedRange = model.loadedRange, !lanes.isEmpty {
                        VStack(spacing: CubbyTokens.Space.sm) {
                            ForEach(Array(lanes.enumerated()), id: \.element.id) { index, lane in
                                if index > 0 {
                                    Rectangle()
                                        .fill(CubbyTokens.hairline)
                                        .frame(height: CubbyTokens.hairlineWidth)
                                }
                                BodyCompositionLaneRow(
                                    lane: lane,
                                    frame: frame,
                                    spanLabel: loadedRange.spanLabel,
                                    selection: $model.selection
                                )
                            }
                        }
                    } else if model.failure == nil && model.frame != nil {
                        Text("No body composition readings in this window.")
                            .font(.callout)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                .sunroomRowOnPhone()

                if let failure = model.failure {
                    InlineLoadFailure(message: failure) {
                        await model.load(member: member, client: appModel.client)
                    }
                    .sunroomRowOnPhone()
                }
            } header: {
                Text("Body composition")
            } footer: {
                Text(
                    "InBody readings take precedence when multiple sources log on the same day. Apple Health records lean body mass (fat-free mass); days without a direct sample derive weight × (1 − body fat %). Drag across any lane to read a period; tap to keep it."
                )
            }
            .accessibilityIdentifier("health.bodyComposition.section")
            .onChange(of: model.range) {
                Task { await model.load(member: member, client: appModel.client) }
            }
        }
    }
}

private struct BodyCompositionLaneRow: View {
    let lane: PlotLane
    let frame: PlotFrame
    let spanLabel: String
    @Binding var selection: MarkSelection

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                PlotSwatch(style: lane.style)
                Text(lane.label)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(1)
                Spacer(minLength: CubbyTokens.Space.xs)
                if selection.isLocked {
                    Image(.lock)
                        .imageScale(.small)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .accessibilityHidden(true)
                }
                Text(figure)
                    .font(.callout.monospacedDigit().weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
            }
            .accessibilityElement(children: .combine)

            Text(detail)
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .lineLimit(1)
                .minimumScaleFactor(0.85)

            PeriodSeriesChart(lane: lane, selection: $selection, mark: .line, height: 42)
        }
        .accessibilityElement(children: .contain)
    }

    private var activePoint: PeriodPoint? {
        lane.points.first { $0.id == selection.active }
    }

    private var figure: String {
        activePoint?.valueText ?? lane.figureText
    }

    private var detail: String {
        if let bucket = frame.bucket(activePoint?.id) {
            return frame.label(bucket)
        }
        guard let delta = PlotAdapter.delta(lane.figure, from: lane.compareFigure, unit: lane.unit) else {
            return spanLabel
        }
        return "\(spanLabel) · \(delta)"
    }
}
