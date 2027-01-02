import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Compact record-header summary showing a score or blank reason, counts, and segmented bar.
package struct QualityScoreHeaderContent: View {
    package let label: String
    package let progress: String?
    package let counts: String?
    package let segments: [ScoreSegment]

    package init(
        label: String,
        progress: String? = nil,
        counts: String? = nil,
        segments: [ScoreSegment] = []
    ) {
        self.label = label
        self.progress = progress
        self.counts = counts
        self.segments = segments
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text(label).font(.subheadline.weight(.semibold).monospacedDigit())
                Spacer(minLength: CubbyTokens.Space.sm)
                Label("Checklist", icon: .info)
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.interaction)
            }
            if let progress {
                Text(progress)
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            if let counts {
                Text(counts)
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            if !segments.isEmpty {
                SegmentedScoreBar(segments: segments, label: "Quality checks")
                    .accessibilityHidden(true)
            }
        }
        .frame(minHeight: CubbyTokens.touchTarget)
        .contentShape(Rectangle())
    }
}

/// Shared quality breakdown rendering points, blank reason, and grouped checks.
package struct QualityChecklistBreakdownContent: View {
    package let breakdown: QualityBreakdown
    package let score: QualityScore
    package let groupHeaderStyle: CubbySectionHeader<EmptyView>.Style
    package let nextSection: ((String) -> String?)?
    package let openSection: ((String) -> Void)?

    package init(
        breakdown: QualityBreakdown,
        score: QualityScore,
        groupHeaderStyle: CubbySectionHeader<EmptyView>.Style = .section,
        nextSection: ((String) -> String?)? = nil,
        openSection: ((String) -> Void)? = nil
    ) {
        self.breakdown = breakdown
        self.score = score
        self.groupHeaderStyle = groupHeaderStyle
        self.nextSection = nextSection
        self.openSection = openSection
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if score.totalWeight > 0 {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(
                        "\(ValueFormat.count(score.earnedWeight)) of \(ValueFormat.count(score.totalWeight)) points"
                    )
                    .font(.subheadline.monospacedDigit())
                    if score.halved {
                        Text("An open essential check halves the score.").font(.footnote)
                    }
                    if let cap = score.scoreCap {
                        Text("Score capped at \(ValueFormat.count(cap)).").font(.footnote)
                    }
                }
            }
            if score.score == nil {
                let blankHeading = score.blankSummary ?? score.blankReason
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(blankHeading).font(.subheadline.weight(.semibold))
                    if !breakdown.summary.isEmpty, breakdown.summary != blankHeading {
                        Text(breakdown.summary)
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                }
            } else if breakdown.checks.isEmpty {
                Text(breakdown.summary)
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
            }
            if !breakdown.checks.isEmpty {
                checkGroup("Missing", checks: breakdown.checks.filter { $0.state == .gap })
                checkGroup("Passed", checks: breakdown.checks.filter { $0.state == .satisfied })
                checkGroup("Exempt", checks: breakdown.checks.filter { $0.state == .excepted })
                checkGroup(
                    "Other checks",
                    checks: breakdown.checks.filter {
                        $0.state != .gap && $0.state != .satisfied && $0.state != .excepted
                    })
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func checkGroup(_ title: String, checks: [ExplainedQualityCheck]) -> some View {
        if !checks.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader(title, style: groupHeaderStyle)
                ForEach(checks.sorted { $0.exceptionRank < $1.exceptionRank }, id: \.check) { check in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(check.label).font(.subheadline.weight(.semibold))
                        let points =
                            check.weight == 1
                            ? "1 point" : "\(ValueFormat.count(check.weight)) points"
                        Text("\(check.weightLabel) · \(points) · \(check.stateLabel)")
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                        if let detail = checkDetail(check) {
                            Text(detail)
                        }
                        if check.state == .gap,
                            let section = nextSection?(check.check),
                            let openSection
                        {
                            Button("Open \(section)") { openSection(check.check) }
                                .buttonStyle(.plain)
                                .foregroundStyle(CubbyTokens.interaction)
                                .frame(minHeight: CubbyTokens.touchTarget)
                        }
                    }
                    .font(.footnote)
                }
            }
        }
    }

    private func checkDetail(_ check: ExplainedQualityCheck) -> String? {
        if check.state == .gap || check.state == .excepted {
            let activeNote =
                check.exception?.state == .active
                ? check.exception?.note.trimmingCharacters(in: .whitespacesAndNewlines) : nil
            if let activeNote, !activeNote.isEmpty {
                return activeNote
            }
        }
        let description = check.description.trimmingCharacters(in: .whitespacesAndNewlines)
        return description.isEmpty ? nil : description
    }
}
