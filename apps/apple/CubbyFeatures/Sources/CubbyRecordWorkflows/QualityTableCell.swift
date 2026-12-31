import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// A list's quality cell: band-toned score in a fixed tabular column, proportional 3:2:1 strip,
/// and a compact gate tag when a defect, essential halving, or waiver cap applies.
package struct QualityTableCell: View {
    let quality: QualityScore
    let label: String?

    private var isDefect: Bool { quality.status == "defect" }
    private var isExemptCapped: Bool { quality.status == "complete_with_exceptions" }
    private var isComplete: Bool { quality.status == "complete" }
    private var waits: Bool { quality.status == "needs_data" }

    private var figureColor: Color {
        if isDefect { return CubbyTokens.destructive }
        if quality.score == nil { return CubbyTokens.graphiteSecondary }
        if quality.halved || (quality.score ?? 100) < 60 { return CubbyTokens.urgency }
        if waits { return CubbyTokens.warningInk }
        if isExemptCapped { return CubbyTokens.graphiteSecondary }
        return isComplete ? CubbyTokens.positive : CubbyTokens.foreground
    }

    package init(quality: QualityScore, label: String?) {
        self.quality = quality
        self.label = label
    }

    package var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            if quality.score != nil || !isDefect {
                Text(quality.figure)
                    .monospacedDigit()
                    .foregroundStyle(figureColor)
                    .frame(minWidth: 24, alignment: .trailing)
                    .layoutPriority(2)
            }
            if !quality.segments.isEmpty {
                SegmentedScoreBar(segments: quality.segments, label: "Quality checks")
                    .frame(minWidth: 0, maxWidth: 48)
            }
            if isDefect {
                gateTag("Problem", ink: CubbyTokens.destructive, surface: CubbyTokens.destructiveSurface)
            } else if quality.halved {
                gateTag("×½", ink: CubbyTokens.urgency, surface: CubbyTokens.urgencySurface)
            } else if isExemptCapped {
                gateTag("exc", ink: CubbyTokens.graphiteSecondary, surface: CubbyTokens.well)
            } else if let label {
                Text(label)
                    .lineLimit(1)
                    .foregroundStyle(waits ? CubbyTokens.warningInk : CubbyTokens.graphiteSecondary)
                    .layoutPriority(1)
            }
        }
        .help(quality.spoken)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(quality.spoken)
    }

    private func gateTag(_ text: String, ink: Color, surface: Color) -> some View {
        Text(text)
            .font(.caption2.weight(.medium).monospacedDigit())
            .foregroundStyle(ink)
            .padding(.horizontal, CubbyTokens.Space.xs)
            .padding(.vertical, 1)  // token-ok: compact 1pt vertical inset for dense table cell badge
            .background(surface, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip))
            .layoutPriority(1)
    }
}
