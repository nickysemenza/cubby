import CubbyDesignSystem
import CubbyKitCore
import Foundation
import SwiftUI

/// Layer 3 — shared data-ink figure strip, photo strip, and floor/rule primitives under
/// `Surfaces/Summary/`. Synthetic data only.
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
