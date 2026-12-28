import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// Layer 3 — the shared Summary block kit under `Surfaces/Summary/`, composed by every curated
/// Summary lens (generic layouts and the Recipe, Project and Meal Summaries). Synthetic data only.
enum KitchenSinkSummarySection {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "summaryBlockModels",
            layer: .surfaces,
            title: "Summary tones, ◐ floor marker, block header & rule",
            files: ["Surfaces/Summary/SummaryBlockModels.swift"],
            summary:
                "SummaryTone (condition, domain, category ramp), SummaryFigure, the ◐ SummaryFloorMarker and SummaryRule."
        ) { SummaryModelsSpecimen(config: $0) },
        .rendered(
            "summaryMasthead",
            layer: .surfaces,
            title: "SummaryMastheadView",
            files: ["Surfaces/Summary/SummaryMastheadView.swift"],
            summary:
                "Domain mark and kind eyebrow, editorial serif title, dek, state pills, and a meta strip under a 2pt ink rule."
        ) { SummaryMastheadSpecimen(config: $0) },
        .rendered(
            "heroFigureStrip",
            layer: .surfaces,
            title: "HeroFigureStripView & SummaryProportionBar",
            files: ["Surfaces/Summary/HeroFigureStripView.swift"],
            summary:
                "One regular-weight mono hero figure, up to three hairline-parted secondaries, and an optional proportional split bar."
        ) { HeroFigureStripSpecimen(config: $0) },
        .rendered(
            "compactPhotoGrid",
            layer: .surfaces,
            title: "CompactPhotoGridView",
            files: ["Surfaces/Summary/CompactPhotoGridView.swift"],
            summary:
                "1-up, 2-up, 3-up and 2×2 (+N) grids of a record's real photos; collapses to nothing when empty."
        ) { CompactPhotoGridSpecimen(config: $0) },
        .rendered(
            "narrativeBlock",
            layer: .surfaces,
            title: "NarrativeBlockView",
            files: ["Surfaces/Summary/NarrativeBlockView.swift"],
            summary:
                "Notes as serif prose with headings, pulled quotes, and '> Decision:' callout cards with cost deltas."
        ) { NarrativeBlockSpecimen(config: $0) },
        .rendered(
            "milestoneArc",
            layer: .surfaces,
            title: "MilestoneArcView",
            files: ["Surfaces/Summary/MilestoneArcView.swift"],
            summary:
                "Season or schedule track with elapsed fill, milestone dots, a terracotta Today tick, and an overdue-aware dated list."
        ) { MilestoneArcSpecimen(config: $0) },
        .rendered(
            "stackedBreakdown",
            layer: .surfaces,
            title: "StackedBreakdownView",
            files: ["Surfaces/Summary/StackedBreakdownView.swift"],
            summary:
                "Proportional segmented bar over aligned swatch, share and mono value rows, with tap-to-highlight and a total."
        ) { StackedBreakdownSpecimen(config: $0) },
        .rendered(
            "receiptLedger",
            layer: .surfaces,
            title: "ReceiptLedgerView",
            files: ["Surfaces/Summary/ReceiptLedgerView.swift"],
            summary:
                "Hairline itemized receipt or spec sheet with adjustments, subtotal, ink-ruled total, and a reconciliation stamp."
        ) { ReceiptLedgerSpecimen(config: $0) },
        .rendered(
            "fullRecordBridge",
            layer: .surfaces,
            title: "FullRecordBridgeFooterView",
            files: ["Surfaces/Summary/FullRecordBridgeFooterView.swift"],
            summary:
                "A menu that jumps from a summary to a section of the full record."
        ) { FullRecordBridgeSpecimen(config: $0) },
    ]
}

private struct SummaryModelsSpecimen: View {
    let config: KitchenSinkConfig
    private let tones: [(String, SummaryTone)] = [
        ("Neutral", .neutral), ("Positive", .positive), ("Warning", .warning),
        ("Destructive", .destructive), ("Urgency", .urgency), ("Interaction", .interaction),
        ("Cook", .domain(.cook)), ("Category 3", .category(2)),
    ]

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            CubbySectionHeader(
                config.pick("Block header", "A block header long enough to wrap onto a second line"),
                style: .editorial
            ) {
                Text("12").font(.caption.monospacedDigit()).foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                ForEach(tones, id: \.0) { name, tone in
                    HStack(spacing: CubbyTokens.Space.xs) {
                        SummarySwatch(color: tone.color)
                        Text(name).font(.caption)
                    }
                }
            }
            SummaryRule()
            HStack(spacing: CubbyTokens.Space.xs) {
                Text("$41.90").font(.cubbyData)
                SummaryFloorMarker(reason: "2 ingredients have no price")
                Text("◐ marks a floor: at least this much").font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            SummaryRule(strong: true)
        }
    }
}

private struct SummaryMastheadSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
            SummaryMastheadView(
                domain: .cook, eyebrow: "Cook · Recipe",
                title: config.pick(
                    "Synthetic Ruby Curry",
                    "A Very Long Synthetic Weeknight Curry With Roasted Squash and Toasted Seeds"),
                dek: "Tomato, cream and a jar of house garam masala.",
                meta: [
                    SummaryFigure("Yield", value: "1.8 kg", icon: .weight),
                    SummaryFigure("Serves", value: "4", icon: .people),
                    SummaryFigure("Cost / serving", value: "$3.40", isFloor: true, icon: .money),
                    SummaryFigure("kcal / serving", value: "612", icon: .calories),
                ]
            ) {
                StatusPill(text: "Tested", tone: .positive, symbol: .approve)
                StatusPill(text: "Main", category: true)
            }
            SummaryMastheadView(
                domain: .house, eyebrow: "House · Location", title: "Garage shelf B", editorial: false)
        }
    }
}

private struct HeroFigureStripSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        HeroFigureStripView(
            hero: SummaryFigure(
                "Spent", value: config.pick("$16,539", "$1,216,539"), context: "of $20,000 estimate",
                icon: .money),
            secondary: [
                SummaryFigure("Estimate", value: "$20,000", icon: .target),
                SummaryFigure("Remaining", value: "$1,197", tone: .positive, icon: .wallet),
                SummaryFigure(
                    "Committed", value: "$2,450", tone: .warning, isFloor: config.worstCase, icon: .receipt),
            ],
            split: [
                SummarySplitSegment("Alex", value: 9120, valueText: "$9,120", tone: .category(0)),
                SummarySplitSegment("Sam", value: 6233, valueText: "$6,233", tone: .category(1)),
                SummarySplitSegment("Unattributed", value: 1000, valueText: "$1,000", tone: .neutral),
            ],
            splitCaption: "Funded"
        )
    }
}

private struct CompactPhotoGridSpecimen: View {
    let config: KitchenSinkConfig

    private func photos(_ count: Int) -> [SummaryPhoto] {
        (0..<count).compactMap { index in
            URL(string: "https://example.invalid/synthetic-\(index).jpg").map {
                SummaryPhoto(id: "p\(index)", url: $0, label: "Synthetic photo \(index + 1)")
            }
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("1-up").cubbyEyebrow()
            CompactPhotoGridView(photos: photos(1))
            Text("3-up").cubbyEyebrow()
            CompactPhotoGridView(photos: photos(3))
            Text(config.pick("2×2", "2×2 with +33")).cubbyEyebrow()
            CompactPhotoGridView(photos: photos(config.worstCase ? 37 : 4)) { _, _ in }
            Text("Empty (renders nothing)").cubbyEyebrow()
            CompactPhotoGridView(photos: [])
        }
    }
}

private struct NarrativeBlockSpecimen: View {
    let config: KitchenSinkConfig

    private var notes: String {
        """
        ## Why we built it
        The patio gets full afternoon sun, so the pergola is about **shade first** and dining second.

        > Decision: Cedar over pressure-treated pine for the posts +$1,200

        Footings went in before the first frost. \(config.pick("", "The slab cured slowly through a wet fortnight, which pushed the framing crew back by a week and moved the lighting rough-in after the roof battens."))

        > The neighbours asked for the plan drawings.
        """
    }

    var body: some View {
        NarrativeBlockView(markdown: notes)
    }
}

private struct MilestoneArcSpecimen: View {
    let config: KitchenSinkConfig

    private var day: TimeInterval { 86_400 }

    var body: some View {
        let today = Date(timeIntervalSinceReferenceDate: 820_000_000)
        MilestoneArcView(
            start: today.addingTimeInterval(-40 * day),
            end: today.addingTimeInterval(config.worstCase ? -2 * day : 60 * day),
            today: today,
            milestones: [
                SummaryMilestone(
                    id: "a", label: "Footings poured", date: today.addingTimeInterval(-30 * day),
                    isDone: true,
                    icon: .construction
                ),
                SummaryMilestone(
                    id: "b", label: "Framing inspection", date: today.addingTimeInterval(-3 * day),
                    isDone: false, icon: .inspector),
                SummaryMilestone(
                    id: "c", label: "Lighting and finish", date: today.addingTimeInterval(45 * day),
                    isDone: false, icon: .electrical),
            ],
            tint: AppDomain.plan.color
        )
    }
}

private struct StackedBreakdownSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        let vendors = [
            ("Cedar Mill Supply", 7_420.0), ("Northside Concrete", 3_180.0), ("Bright Electric", 2_450.0),
            ("Hardware Co.", 1_310.0), ("Stone Yard", 960.0), ("Rental Depot", 620.0), ("Paint Shop", 410.0),
        ]
        StackedBreakdownView(
            title: "By vendor",
            rows: vendors.prefix(config.worstCase ? 7 : 4).enumerated().map { index, vendor in
                SummaryBreakdownRow(
                    label: vendor.0, value: vendor.1,
                    valueText: ValueFormat.columnCurrency(vendor.1),
                    tone: .category(index), isFloor: index == 2)
            },
            totalText: "$16,539.00"
        )
    }
}

private struct ReceiptLedgerSpecimen: View {
    let config: KitchenSinkConfig

    var body: some View {
        ReceiptLedgerView(
            title: "Receipt",
            lines: [
                ReceiptLine(label: "Burr coffee grinder", detail: "Qty 1 · PRD-SYN1", amount: "$149.00"),
                ReceiptLine(
                    label: config.pick("Paper filters", "Unbleached cone paper filters, size 4, pack of 100"),
                    detail: "Qty 2 @ $6.50", amount: "$13.00"),
                ReceiptLine(label: "Subtotal", amount: "$162.00", kind: .subtotal, icon: .receipt),
                ReceiptLine(label: "Tax", amount: "$13.37", kind: .adjustment, icon: .fee),
                ReceiptLine(label: "Shipping", amount: "$0.00", kind: .adjustment, icon: .shipment),
                ReceiptLine(label: "Total", amount: "$175.37", kind: .total, icon: .money),
            ],
            stamp: config.worstCase
                ? ReceiptStamp(text: "Off by $2.10", tone: .warning, symbol: .warning)
                : ReceiptStamp(text: "Reconciles", tone: .positive),
            footnote: "Matched to one card charge."
        )
    }
}

private struct FullRecordBridgeSpecimen: View {
    let config: KitchenSinkConfig
    @State private var opened = "—"

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            FullRecordBridgeFooterView(
                links: [
                    SummaryBridgeLink(id: "relations", label: "Purchases", count: 4),
                    SummaryBridgeLink(id: "evidence", label: "Evidence", count: config.pick(2, 1_204)),
                    SummaryBridgeLink(id: "activity", label: "Activity", count: 23),
                    SummaryBridgeLink(id: "properties", label: "Properties"),
                ]
            ) { link in
                opened = link.label
            }
            Text("Opened: \(opened)").font(.caption).foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}
