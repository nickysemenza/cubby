import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// A list's quality cell: the score in a fixed tabular column, its checks as a small strip, then
/// the status in words. In a narrow column the strip gives way first and the words last.
struct QualityTableCell: View {
    let quality: QualityScore
    let label: String?

    private var waits: Bool { quality.status == "needs_data" || quality.status == "defect" }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            Text(quality.figure)
                .monospacedDigit()
                .foregroundStyle(
                    quality.score == nil ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                )
                .frame(minWidth: 24, alignment: .trailing)
                .layoutPriority(2)
            if !quality.segments.isEmpty {
                SegmentedScoreBar(segments: quality.segments, label: "Quality checks")
                    .frame(minWidth: 0, maxWidth: 48)
            }
            if let label {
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
}
