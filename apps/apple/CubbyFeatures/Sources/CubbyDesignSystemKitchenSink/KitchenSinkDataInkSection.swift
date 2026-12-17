import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// Layer 4 — DataInk specimens (`CompactEntityRow`, `ProgressMeter`, `StockBurnBar`,
/// `SegmentedScoreBar`, `AllocationBar`, `PeriodSeriesChart`, `MonogramTile`, `DateDisplay`, `Thumb`,
/// `WrappingFactsLayout`).
enum KitchenSinkDataInkSection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "compactEntityRow",
            layer: .dataInk,
            title: "CompactEntityRow & RecordRailColumns",
            files: ["DataInk/CompactEntityRow.swift"],
            summary:
                "Shared two-line + data-ink record row with trailing tabular rail columns, supplement slot, and AX stacking."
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
            files: ["DataInk/MonogramTile.swift"],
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
                "Signed bars or an observed line over named periods; gaps break the line, a lock keeps the reading."
        ) { PeriodSeriesChartSpecimen(config: $0) },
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
        }
    }
}
