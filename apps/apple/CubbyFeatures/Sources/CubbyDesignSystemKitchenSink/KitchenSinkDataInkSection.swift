import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// Layer 4 — DataInk specimens (`CompactEntityRow`, `ProgressMeter`, `StockBurnBar`,
/// `SegmentedScoreBar`, `AllocationBar`, `PeriodSeriesChart`, `PlotSeriesStyle`, `PlotChart`,
/// `MonogramTile`, `DateDisplay`, `Thumb`, `WrappingFactsLayout`).
enum KitchenSinkDataInkSection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "compactEntityRow",
            layer: .dataInk,
            title: "CompactEntityRow & RecordRailColumns",
            files: ["DataInk/CompactEntityRow.swift"],
            summary:
                "Shared two-line + data-ink record row with trailing tabular rail columns and supplement slot."
        ) { CompactEntityRowSpecimen(config: $0) },
        .rendered(
            "progressMeter",
            layer: .dataInk,
            title: "ProgressMeter",
            files: ["DataInk/ProgressMeter.swift"],
            summary:
                "Segmented (≤12), proportional (>12), indeterminate, paused, row/block, and fraction progress tracks."
        ) { ProgressMeterSpecimen(config: $0) },
        .rendered(
            "stockBurnBar",
            layer: .dataInk,
            title: "StockBurnBar",
            files: ["DataInk/StockBurnBar.swift"],
            summary:
                "Inline remaining-stock bar with aligned days-left countdown and terracotta urgency below threshold."
        ) { StockBurnBarSpecimen(config: $0) },
        .rendered(
            "monogramTile",
            layer: .dataInk,
            title: "MonogramTile",
            files: ["DataInk/MonogramTile.swift", "DataInk/PeopleMark.swift"],
            summary:
                "Domain-hued monogram fallback tiles across all 7 AppDomains and non-Latin/numeric/empty titles."
        ) { MonogramTileSpecimen(config: $0) },
        .rendered(
            "dateDisplay",
            layer: .dataInk,
            title: "DateDisplay",
            files: ["DataInk/DateDisplay.swift"],
            summary:
                "Live-updating absolute + relative date formatting in inline, compact, and stacked layouts."
        ) { DateDisplaySpecimen(config: $0) },
        .rendered(
            "thumb",
            layer: .dataInk,
            title: "Thumb & Logo Plate",
            files: ["DataInk/Thumb.swift"],
            summary:
                "Cover thumbnail with symbol fallback, emoji, local bitmap, uploading overlay, and dark-mode logoPlate."
        ) { ThumbSpecimen(config: $0) },
        .rendered(
            "wrappingFactsLayout",
            layer: .dataInk,
            title: "WrappingFactsLayout",
            files: ["DataInk/WrappingFactsLayout.swift"],
            summary: "Custom SwiftUI Layout packing fact chips across lines without horizontal scrolling."
        ) { WrappingFactsLayoutSpecimen(config: $0) },
        .rendered(
            "segmentedScoreBar",
            layer: .dataInk,
            title: "SegmentedScoreBar",
            files: ["DataInk/SegmentedScoreBar.swift", "DataInk/MarkSelection.swift"],
            summary:
                "A score's checks as one strip: solid passed, hollow missing, solid defect, hatched exempt; read by pointer, tap, drag, keys or VoiceOver."
        ) { SegmentedScoreBarSpecimen(config: $0) },
        .rendered(
            "allocationBar",
            layer: .dataInk,
            title: "AllocationBar & RankedBarRow",
            files: ["DataInk/AllocationBar.swift"],
            summary:
                "Parts of one whole against an optional marker, and ranked rows drawn from one shared signed zero."
        ) { AllocationBarSpecimen(config: $0) },
        .rendered(
            "periodSeriesChart",
            layer: .dataInk,
            title: "PeriodSeriesChart & PeriodReadout",
            files: ["DataInk/PeriodSeriesChart.swift"],
            summary:
                "Signed bars or an observed line over named periods in any tint; gaps break the line, a still-filling bucket fades or dashes, a lock keeps the reading."
        ) { PeriodSeriesChartSpecimen(config: $0) },
        .rendered(
            "plotSeriesStyle",
            layer: .dataInk,
            title: "PlotSeriesStyle & PlotSwatch",
            files: ["DataInk/PlotSeriesStyle.swift"],
            summary:
                "The web's plot series palette case for case: roles (gap hatched, remainder, rollup), semantic and sleep tones, then the eight-colour rank ramp."
        ) { PlotSeriesStyleSpecimen(config: $0) },
        .rendered(
            "plotChart",
            layer: .dataInk,
            title: "PlotChart & PlotLegend",
            files: ["DataInk/PlotChart.swift", "DataInk/PlotAdapter.swift", "DataInk/ChartAxes.swift"],
            summary:
                "Multi-series plot.query lanes as bars, stacks, lines, areas or an additive donut, read by bucket through markReading with a ranked legend."
        ) { PlotChartSpecimen(config: $0) },
    ]
}

private struct CompactEntityRowSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        SheetCard(padding: 0, spacing: 0) {
            CompactEntityRow(
                title: config.worstCase
                    ? "Organic Single-Estate First-Cold-Press Extra-Virgin Olive Oil (750 mL Tin)"
                    : "Extra-Virgin Olive Oil",
                symbol: .shoppingList,
                emoji: "🫒"
            ) {
                Text(
                    config.worstCase
                        ? "Pantry Shelf B-14 · Needs nutrition · Wholesale pack" : "Pantry · Shelf B")
            } rail: {
                RecordRailColumns(cells: [
                    RecordRailCell(
                        id: "stock", label: "Stock", value: config.worstCase ? "14 bottles" : "2 left",
                        sub: "par 3", tone: .plain),
                    RecordRailCell(
                        id: "cost", label: "Unit", value: config.worstCase ? "$1,284.99" : "$18.50",
                        sub: "per 750 mL", tone: .muted),
                ])
            }
            .padding(.horizontal, CubbyTokens.Space.md)

            SheetCardDivider()

            CompactEntityRow(
                title: config.worstCase
                    ? "Replace Under-Sink Water Filter Cartridge & Flush Supply Line"
                    : "Replace water filter",
                symbol: .task
            ) {
                Text("House maintenance · Kitchen")
            } rail: {
                RecordRailColumns(cells: [
                    RecordRailCell(
                        id: "due", label: "Due", value: "3d overdue", sub: "Sep 12", tone: .destructive)
                ])
            }
            .padding(.horizontal, CubbyTokens.Space.md)

            SheetCardDivider()

            CompactEntityRow(
                title: "Pantry Photo Import Batch",
                symbol: .photos
            ) {
                Text("16 photos · Receipt & Pantry tags")
            } rail: {
                EmptyView()
            } supplement: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    StatusPill(
                        state: RecordState(
                            option: LabeledOption(value: "running", label: "Running", stage: .working),
                            reason: nil, waitReason: "in_progress", waitLabel: "Analyzing 16 photos",
                            jobs: nil, stalled: false),
                        size: .row
                    )
                    ProgressMeter(
                        value: ProgressValue(
                            done: 9, failed: 1, active: 2, stalled: 0, queued: 4, total: 16, unit: "photos"),
                        variant: .row
                    )
                }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
        }
    }
}

private struct ProgressMeterSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("Segmented (total ≤ 12, block variant)").cubbyEyebrow()
            ProgressMeter(
                value: ProgressValue(
                    done: 4, failed: 1, active: 2, stalled: 1, queued: 2, total: 10, unit: "orders"),
                note: config.worstCase ? "Retrying 1 stalled vendor fetch automatically" : nil,
                variant: .block
            )

            Text("Proportional bar (total > 12, block & row)").cubbyEyebrow()
            ProgressMeter(
                value: ProgressValue(
                    done: config.worstCase ? 428 : 28,
                    failed: 3, active: 6, stalled: 2, queued: 11,
                    total: config.worstCase ? 600 : 50,
                    unit: "photos"),
                variant: .block
            )
            ProgressMeter(
                value: ProgressValue(
                    done: 28, failed: 3, active: 6, stalled: 0, queued: 13, total: 50, unit: "photos"),
                variant: .row
            )

            Text("Paused & indeterminate (total unknown)").cubbyEyebrow()
            ProgressMeter(
                value: ProgressValue(done: 5, active: 0, queued: 3, total: 8, unit: "items"),
                note: "Paused",
                variant: .block,
                paused: true
            )
            ProgressMeter(
                value: ProgressValue(done: 14, active: 2, total: nil, unit: "messages"),
                variant: .block
            )

            Text("Plain fraction mode").cubbyEyebrow()
            ProgressMeter(fraction: 0.72, label: "72% shelf walk coverage", variant: .block)
            ProgressMeter(fraction: 0.38, label: "38%", variant: .row)
        }
    }
}

private struct StockBurnBarSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        WellInset {
            row("Healthy stock (85%)", fraction: 0.85, daysLeft: config.worstCase ? 180 : 18)
            row("Moderate stock (42%)", fraction: 0.42, daysLeft: 6)
            row("Low stock — urgency (18%)", fraction: 0.18, daysLeft: 2)
            row("Out of stock (0%)", fraction: 0.0, daysLeft: 0)
            row("No burn estimate", fraction: 0.64, daysLeft: nil)
        }
    }

    private func row(_ label: String, fraction: Double, daysLeft: Int?) -> some View {
        HStack {
            Text(label).font(.subheadline)
            Spacer(minLength: CubbyTokens.Space.sm)
            StockBurnBar(fraction: fraction, daysLeft: daysLeft)
        }
    }
}

private struct MonogramTileSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("All seven domains (32 pt)").cubbyEyebrow()
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                ForEach(AppDomain.allCases) { domain in
                    VStack(spacing: CubbyTokens.Space.xs) {
                        MonogramTile(title: "\(domain.title) Sample", domain: domain, size: 32)
                        Text(domain.title).font(.caption2).foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }

            Text("Sizes & edge-case titles").cubbyEyebrow()
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                tileExample("Olive oil", domain: .pantry, size: 28)
                tileExample("3M tape", domain: .house, size: 32)
                tileExample("co-op", domain: .purchases, size: 32)
                tileExample("東京 タワー", domain: .plan, size: 40)
                tileExample("— Dash first", domain: .garden, size: 40)
                tileExample(config.worstCase ? "   " : "Flour", domain: .cook, size: 44)
            }

            Text("People: one, or two who differ").cubbyEyebrow()
            HStack(spacing: CubbyTokens.Space.sm) {
                PeopleMark(people: PeopleMark.inTransferTitle("Avery Lane → Avery Lane"), size: 36)
                PeopleMark(people: PeopleMark.inTransferTitle("Avery Lane → Blake Moss"), size: 36)
            }
        }
    }

    private func tileExample(_ title: String, domain: AppDomain, size: CGFloat) -> some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            MonogramTile(title: title, domain: domain, size: size)
            VStack(alignment: .leading, spacing: 1) {
                Text(title.trimmingCharacters(in: .whitespaces).isEmpty ? "(blank)" : title)
                    .font(.caption.weight(.medium))
                Text("\(Int(size)) pt → \(MonogramTile.letters(title))")
                    .font(.caption2.monospaced())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .padding(CubbyTokens.Space.xs)
        .sunroomSurface(.well)
    }
}

private struct DateDisplaySpecimen: View {
    let config: KitchenSinkConfig

    private let recentDate = Date().addingTimeInterval(-300)
    private let yesterdayDate = Date().addingTimeInterval(-86_400)
    private let nextWeekDate = Date().addingTimeInterval(86_400 * 5)

    var body: some View {
        WellInset {
            row("Inline (recent)", view: DateDisplay(date: recentDate))
            row("Compact (yesterday)", view: DateDisplay(date: yesterdayDate, compact: true))
            row("Stacked (future)", view: DateDisplay(date: nextWeekDate, stacked: true))
            row(
                "ISO calendar day",
                view: DateDisplay(config.worstCase ? "2026-12-31T23:59:59Z" : "2026-06-15")
            )
        }
    }

    private func row<V: View>(_ label: String, view: V) -> some View {
        LabeledContent(label) {
            view.font(.subheadline)
        }
    }
}

private struct ThumbSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.md) {
            labeled("Symbol") {
                Thumb(url: nil, size: 48, symbol: .shoppingList)
            }
            labeled("Emoji") {
                Thumb(url: nil, size: 48, symbol: .food, emoji: "🍲")
            }
            labeled("Local bitmap") {
                Thumb(
                    url: nil,
                    localImage: KitchenSinkFixtures.samplePhotoOlive,
                    size: 48,
                    contentMode: .fill
                )
            }
            labeled("Uploading") {
                Thumb(
                    url: nil,
                    localImage: KitchenSinkFixtures.samplePhotoTerracotta,
                    size: 48,
                    contentMode: .fill,
                    isUploading: true
                )
            }
            labeled("logoPlate (Dark)") {
                Thumb(
                    url: nil,
                    localImage: KitchenSinkFixtures.logoMarkImage,
                    size: 48
                )
                .environment(\.logoPlate, true)
            }
            if config.worstCase {
                labeled("Wide 96×48") {
                    Thumb(
                        url: nil,
                        localImage: KitchenSinkFixtures.samplePhotoPlum,
                        width: 96,
                        height: 48,
                        contentMode: .fill
                    )
                }
            }
        }
    }

    private func labeled<V: View>(_ title: String, @ViewBuilder content: () -> V) -> some View {
        VStack(spacing: CubbyTokens.Space.xs) {
            content()
            Text(title)
                .font(.caption2)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

private struct WrappingFactsLayoutSpecimen: View {
    let config: KitchenSinkConfig

    private var facts: [String] {
        if config.worstCase {
            return [
                "Shelf B-14 · Dry Pantry",
                "750 mL glass bottle",
                "USDA FDC 171413",
                "Par level: 3 bottles",
                "Last counted 2 days ago",
                "Single-estate cold-pressed harvest",
                "Vendor: Local Co-op Grocer",
                "Avg burn: 18 days/unit",
            ]
        }
        return [
            "Pantry Shelf B",
            "750 mL",
            "Par 2",
            "Organic",
            "Verified",
        ]
    }

    var body: some View {
        WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
            ForEach(facts, id: \.self) { fact in
                Text(fact)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foreground)
                    .padding(.horizontal, CubbyTokens.Space.sm)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .background(
                        CubbyTokens.well,
                        in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                    )
            }
        }
    }
}

private struct SegmentedScoreBarSpecimen: View {
    let config: KitchenSinkConfig
    @State private var selection = MarkSelection()

    private var segments: [ScoreSegment] {
        [
            ScoreSegment(id: "name", label: "Name", state: .pass),
            ScoreSegment(id: "brand", label: "Brand", state: .pass),
            ScoreSegment(id: "image", label: "Image", state: .gap),
            ScoreSegment(id: "price", label: "Price", state: config.worstCase ? .defect : .pass),
            ScoreSegment(id: "nutrition", label: "Nutrition", state: .exempt),
        ]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            SegmentedScoreBar(segments: segments, label: "Example checks", selection: $selection)
            Text(segments.first { $0.id == selection.active }?.title ?? "Read a segment")
                .font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
            Text("Row strip").cubbyEyebrow()
            SegmentedScoreBar(segments: segments, label: "Example row checks").frame(width: 64)
        }
    }
}

private struct AllocationBarSpecimen: View {
    let config: KitchenSinkConfig
    @State private var selection = MarkSelection()

    private let parts = [
        SummarySplitSegment("Materials", value: 60, valueText: "$60.00", tone: .category(0)),
        SummarySplitSegment("Labour", value: 30, valueText: "$30.00", tone: .category(1)),
        SummarySplitSegment("Fees", value: 0.5, valueText: "$0.50", tone: .category(2)),
    ]

    var body: some View {
        let ranked = [
            ("Materials", 60.0, "$60.00"), ("Labour", 30.0, "$30.00"), ("Refund", -12.0, "−$12.00"),
        ]
        let domain = RankedBarRow.domain(ranked.map(\.1))
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            AllocationBar(
                segments: parts, label: "Example spend", marker: config.worstCase ? 70 : 120,
                selection: $selection)
            ForEach(ranked, id: \.0) { label, value, text in
                RankedBarRow(
                    bar: RankedBar(
                        id: label, label: label, value: value, valueText: text,
                        color: value < 0 ? CubbyTokens.graphiteSecondary : CubbyTokens.interaction),
                    domain: domain)
            }
        }
    }
}

private struct PeriodSeriesChartSpecimen: View {
    let config: KitchenSinkConfig
    @State private var selection = MarkSelection()

    /// Two readings of the same months, so locking one shows the other at the same month.
    private func points(_ values: [Double?]) -> [PeriodPoint] {
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun"]
        return zip(months, values).map { month, value in
            PeriodPoint(
                id: month, label: month, value: value,
                valueText: value.map { ValueFormat.currency($0) } ?? "No data")
        }
    }

    var body: some View {
        let spend = points([20, 45, 0, config.worstCase ? -18 : 12, 60, 33])
        let observed = points([4, 6, nil, 5, 9, 7])
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            PeriodSeriesChart(
                points: spend, mark: .bar, label: "Example spend", selection: $selection,
                reference: PeriodSeries.average(spend).map {
                    PeriodReference(label: "Average", value: $0, valueText: ValueFormat.currency($0))
                },
                height: 72)
            PeriodReadout(points: spend, selection: selection, resting: "Dashed line is the average")
            PeriodSeriesChart(
                points: observed, mark: .line, label: "Example price", selection: $selection, height: 40)
            PeriodReadout(
                points: observed, selection: selection, resting: "The line breaks where data is missing")
            PeriodSeriesChart(
                points: spend, mark: .bar, label: "Example month so far", selection: $selection, height: 40,
                tint: CubbyTokens.categoryRamp[1], isPartialLastBucket: true)
            PeriodSeriesChart(
                points: observed, mark: .line, label: "Example partial line", selection: $selection,
                height: 40,
                tint: CubbyTokens.categoryRamp[5], isPartialLastBucket: true)
            PeriodReadout(
                points: observed, selection: selection,
                resting: "Tinted; the newest bucket is still filling, so it fades or dashes")
        }
    }
}

private struct PlotSeriesStyleSpecimen: View {
    let config: KitchenSinkConfig

    private var rows: [(String, PlotSeriesStyle)] {
        var rows: [(String, PlotSeriesStyle)] = [
            ("Unresolved", .resolve(role: .unresolved, rank: 0, tone: nil)),
            ("Other", .resolve(role: .other, rank: 0, tone: nil)),
            ("Rollup", .resolve(role: .rollup, rank: 0, tone: nil)),
        ]
        rows += PlotSemanticTone.allCases.map { tone in
            ("Tone \(tone.rawValue)", .resolve(role: .named, rank: 0, tone: tone))
        }
        rows += (0..<(config.worstCase ? 12 : 8)).map { rank in
            ("Rank \(rank)", .resolve(role: .named, rank: rank, tone: nil))
        }
        return rows
    }

    var body: some View {
        LazyVGrid(
            columns: [GridItem(.adaptive(minimum: 150), alignment: .leading)], spacing: CubbyTokens.Space.sm
        ) {
            ForEach(rows, id: \.0) { name, style in
                HStack(spacing: CubbyTokens.Space.sm) {
                    PlotSwatch(style: style)
                    RoundedRectangle(cornerRadius: 2).fill(style.color.opacity(style.markOpacity))
                        .frame(width: 28, height: 10)
                    Text(name).font(.caption.monospaced()).foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                }
            }
        }
    }
}

private struct PlotChartSpecimen: View {
    let config: KitchenSinkConfig
    @State private var mode = PlotChartMode.stackedBar
    @State private var selection = MarkSelection()

    /// Synthetic categories over six months, the last still filling; worst case adds a negative
    /// refund month, a hatched unclassified lane and long names.
    private var frame: PlotFrame {
        let months = ["Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        let buckets = months.enumerated().map { index, month in
            PlotSpecimenBucket.make(key: "m\(index)", label: month, partial: index == months.count - 1)
        }
        func lane(
            _ id: String, _ label: String, rank: Int, role: PlotSeriesRole = .named, _ values: [Double?]
        )
            -> PlotLane
        {
            let points = PlotAdapter.points(buckets, values: values, unit: .currencyCents)
            return PlotLane(
                id: id, label: label, metric: .expenseSpendingNet, role: role,
                style: .resolve(role: role, rank: rank, tone: nil), unit: .currencyCents, additive: true,
                aggregation: .sum, points: points,
                comparePoints: points.map { point in
                    PeriodPoint(
                        id: point.id, label: point.label, value: point.value.map { $0 * 0.9 }, valueText: "")
                },
                total: values.compactMap { $0 }.reduce(0, +),
                countNoun: PlotCountNoun(singular: "expense", plural: "expenses"), isPartialLast: true)
        }
        var lanes = [
            lane(
                "a", config.pick("Groceries", "Groceries, household staples and bulk pantry"), rank: 0,
                [42_000, 39_500, 44_100, 41_000, 47_800, 18_200]),
            lane(
                "b", "Dining", rank: 1, [12_000, 15_500, 9_800, config.pick(13_000, -4_000), 16_400, 6_100]),
            lane("c", "Transit", rank: 2, [8_000, 7_500, 8_200, 7_900, 8_100, 3_300]),
            lane("o", "Other", rank: 3, role: .other, [5_000, 6_200, 4_900, 5_500, 6_000, 2_100]),
        ]
        if config.worstCase {
            lanes.append(
                lane("u", "Unclassified", rank: 4, role: .unresolved, [900, nil, 1_400, 600, 2_200, 300]))
        }
        return PlotFrame(dateFrom: "2026-07-01", dateTo: "2026-12-17", buckets: buckets, lanes: lanes)
    }

    var body: some View {
        let frame = frame
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ChoiceStrip(
                "Mode", selection: $mode,
                options: [
                    (.stackedBar, "Stacked"), (.bar, "Bars"), (.line, "Lines"), (.area, "Area"),
                    (.donut, "Donut"),
                ])
            PlotChart(frame: frame, mode: mode, title: "Example spending by category", selection: $selection)
            PlotLegend(frame: frame, mode: mode, selection: $selection) { _, _ in EmptyView() }
        }
        .onChange(of: mode) { selection.release() }
    }
}

/// A synthetic `PlotBucket`: the generated model only decodes, so the specimen builds one from JSON.
private enum PlotSpecimenBucket {
    static func make(key: String, label: String, partial: Bool) -> PlotBucket {
        let json = """
            {"key":"\(key)","label":"\(label)","start":"2026-01-01","end":"2026-01-31","isPartial":\(partial)}
            """
        // The literal above always decodes; a failure is a generator change this specimen must follow.
        return try! JSONDecoder().decode(PlotBucket.self, from: Data(json.utf8))
    }
}
