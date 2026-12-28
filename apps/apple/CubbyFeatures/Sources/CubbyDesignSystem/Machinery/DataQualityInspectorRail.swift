import CubbyKitCore
import SwiftUI

/// One actionable gap in the rail's `Gaps` tray.
package struct InspectorGap: Identifiable, Hashable {
    package let id: String
    package let label: String
    package var detail: String? = nil

    package init(id: String, label: String, detail: String? = nil) {
        self.id = id
        self.label = label
        self.detail = detail
    }
}

/// One provenance line in the rail.
package struct InspectorFact: Identifiable, Hashable {
    package var id: String { label }
    package let label: String
    package let value: String
    package let icon: CubbyIcon

    package init(label: String, value: String, icon: CubbyIcon) {
        self.label = label
        self.value = value
        self.icon = icon
    }
}

/// The validation and action rail beside a selected record: the score with one segment per counted
/// check, the `Gaps` cards, and a provenance summary. Picking a segment marks its gap and the
/// other way round. It is presentation only: the caller loads the record and supplies every value, so the
/// same rail fills the Mac `.inspector` and a Dossier column.
package struct DataQualityInspectorRail<Header: View>: View {
    package typealias Gap = InspectorGap
    package typealias Fact = InspectorFact

    /// 0...100, nil while the record has no score.
    package let score: Double?
    /// The status word ("Needs data", "Complete").
    package let statusLabel: String?
    package let gaps: [Gap]
    /// The counted checks behind the score; empty while nothing is counted.
    package var segments: [ScoreSegment] = []
    /// `5 of 6 · 1 exempt`.
    package var tally: String? = nil
    package var provenance: [Fact] = []
    package var isLoading = false
    package var error: String? = nil
    package var onExplain: (() -> Void)? = nil
    package var onOpenDossier: (() -> Void)? = nil
    private let header: Header
    @State private var selection = MarkSelection()

    package init(
        score: Double?, statusLabel: String?, gaps: [Gap], segments: [ScoreSegment] = [],
        tally: String? = nil, provenance: [Fact] = [], isLoading: Bool = false, error: String? = nil,
        onExplain: (() -> Void)? = nil, onOpenDossier: (() -> Void)? = nil,
        @ViewBuilder header: () -> Header
    ) {
        self.score = score
        self.statusLabel = statusLabel
        self.gaps = gaps
        self.segments = segments
        self.tally = tally
        self.provenance = provenance
        self.isLoading = isLoading
        self.error = error
        self.onExplain = onExplain
        self.onOpenDossier = onOpenDossier
        self.header = header()
    }

    package var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                header
                qualityCard
                gapsTray
                if !provenance.isEmpty { provenanceTray }
                if let onOpenDossier {
                    CubbyButton(
                        "Open Dossier", icon: .externalLink, role: .primary,
                        fullWidth: true
                    ) {
                        onOpenDossier()
                    }
                    // No Return shortcut: Return belongs to the focused search field or inline
                    // editor, and the table's own primary action already opens the selection.
                    .help("Open the full record (or double-click the row, or press Return in the table)")
                }
            }
            .padding(CubbyTokens.Space.md)
        }
        .background(CubbyTokens.canvas)
    }

    private var qualityCard: some View {
        SheetCard(spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline) {
                Text("Data quality").cubbyEyebrow()
                Spacer()
                if isLoading { LoadingIndicator.spinner(label: "Loading data quality") }
            }
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(score.map { "\(Int($0.rounded()))" } ?? "—")
                    .font(.cubbyFigure)
                    .foregroundStyle(CubbyTokens.foreground)
                if let statusLabel {
                    Text(statusLabel).font(.subheadline)
                        .foregroundStyle(
                            gaps.isEmpty ? CubbyTokens.graphiteSecondary : CubbyTokens.warningInk)
                }
                Spacer(minLength: 0)
                if let tally {
                    Text(tally).font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .accessibilityElement(children: .combine)
            if !segments.isEmpty {
                SegmentedScoreBar(segments: segments, label: "Quality checks", selection: $selection)
                Text(segments.first { $0.id == selection.active }?.title ?? "One segment per counted check")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .lineLimit(1)
                    .accessibilityHidden(true)
            }
            if let onExplain {
                Button("Explain score", action: onExplain)
                    .buttonStyle(.borderless)
                    .font(.caption)
                    .frame(minHeight: CubbyTokens.hitTarget)
            }
            if let error {
                Text(error).font(.caption).foregroundStyle(CubbyTokens.destructive)
            }
        }
    }

    private var gapsTray: some View {
        TrayContainer("Gaps", symbol: .task) {
            if gaps.isEmpty {
                Text(isLoading ? "Checking…" : "Nothing. This record is complete.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, CubbyTokens.Space.xs)
            } else {
                ForEach(gaps) { gap in
                    Button {
                        selection.toggle(gap.id)
                    } label: {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(gap.label).font(.subheadline.weight(.medium))
                            if let detail = gap.detail, !detail.isEmpty {
                                Text(detail).font(.caption).foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(CubbyTokens.Space.sm)
                        .sunroomSurface(.sheet)
                        .overlay(alignment: .leading) {
                            if selection.active == gap.id {
                                Rectangle().fill(CubbyTokens.interaction).frame(width: 3)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .onHover { selection.preview($0 ? gap.id : nil) }
                    .accessibilityElement(children: .combine)
                    .accessibilityAddTraits(selection.active == gap.id ? .isSelected : [])
                }
            }
        } accessory: {
            if !gaps.isEmpty { LiveCountBadge(count: gaps.count) }
        }
    }

    private var provenanceTray: some View {
        TrayContainer("Provenance", symbol: .inherited) {
            WellInset {
                ForEach(provenance) { fact in
                    LabeledContent {
                        Text(fact.value).monospacedDigit().foregroundStyle(CubbyTokens.foreground)
                    } label: {
                        AttributeLabel(fact.label, icon: fact.icon)
                    }
                    .font(.caption)
                }
            }
        }
    }
}

package extension DataQualityInspectorRail where Header == EmptyView {
    init(
        score: Double?, statusLabel: String?, gaps: [Gap], segments: [ScoreSegment] = [],
        tally: String? = nil, provenance: [Fact] = [], isLoading: Bool = false, error: String? = nil,
        onExplain: (() -> Void)? = nil, onOpenDossier: (() -> Void)? = nil
    ) {
        self.init(
            score: score, statusLabel: statusLabel, gaps: gaps, segments: segments, tally: tally,
            provenance: provenance, isLoading: isLoading, error: error, onExplain: onExplain,
            onOpenDossier: onOpenDossier,
            header: { EmptyView() })
    }
}
