import SwiftUI

/// One actionable gap in the rail's `What needs to happen` tray.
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

    package init(label: String, value: String) {
        self.label = label
        self.value = value
    }
}

/// The validation and action rail beside a selected record: the live quality meter, the
/// `What needs to happen` gap cards, pending proposals (iridescent, unconfirmed), and a provenance
/// summary. It is presentation only: the caller loads the record and supplies every value, so the
/// same rail fills the Mac `.inspector` and a Dossier column.
package struct DataQualityInspectorRail<Header: View>: View {
    package typealias Gap = InspectorGap
    package typealias Fact = InspectorFact

    /// 0...100, nil while the record has no score.
    package let score: Double?
    /// The status word ("Needs data", "Complete").
    package let statusLabel: String?
    package let gaps: [Gap]
    package var pendingProposals: Int = 0
    package var provenance: [Fact] = []
    package var isLoading = false
    package var error: String? = nil
    package var onOpenDossier: (() -> Void)? = nil
    package var onReviewProposals: (() -> Void)? = nil
    private let header: Header

    package init(
        score: Double?, statusLabel: String?, gaps: [Gap], pendingProposals: Int = 0,
        provenance: [Fact] = [], isLoading: Bool = false, error: String? = nil,
        onOpenDossier: (() -> Void)? = nil, onReviewProposals: (() -> Void)? = nil,
        @ViewBuilder header: () -> Header
    ) {
        self.score = score
        self.statusLabel = statusLabel
        self.gaps = gaps
        self.pendingProposals = pendingProposals
        self.provenance = provenance
        self.isLoading = isLoading
        self.error = error
        self.onOpenDossier = onOpenDossier
        self.onReviewProposals = onReviewProposals
        self.header = header()
    }

    package var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                header
                qualityCard
                if pendingProposals > 0 { proposalsCard }
                gapsTray
                if !provenance.isEmpty { provenanceTray }
                if let onOpenDossier {
                    CubbyButton(
                        "Open Dossier", systemImage: "arrow.up.forward.square", role: .primary,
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
                if isLoading { ProgressView().controlSize(.small) }
            }
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(score.map { "\(Int($0.rounded()))" } ?? "—")
                    .font(.cubbyFigure)
                    .foregroundStyle(CubbyTokens.foreground)
                if let statusLabel {
                    Text(statusLabel).font(.subheadline).foregroundStyle(meterTint)
                }
            }
            ProgressView(value: min(max((score ?? 0) / 100, 0), 1))
                .tint(meterTint)
                .accessibilityLabel("Quality score")
                .accessibilityValue(score.map { "\(Int($0.rounded())) of 100" } ?? "Not scored")
            if let error {
                Text(error).font(.caption).foregroundStyle(CubbyTokens.destructive)
            }
        }
    }

    private var meterTint: Color {
        guard let score else { return CubbyTokens.graphiteSecondary }
        if score >= 90 { return CubbyTokens.positive }
        if score >= 60 { return CubbyTokens.warning }
        return CubbyTokens.urgency
    }

    private var proposalsCard: some View {
        SheetCard(spacing: CubbyTokens.Space.xs) {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(systemName: "sparkle")
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(CubbyTokens.info)
                    .accessibilityHidden(true)
                Text("\(pendingProposals) \(pendingProposals == 1 ? "proposal" : "proposals") to confirm")
                    .font(.subheadline.weight(.semibold))
            }
            if let onReviewProposals {
                Button("Review", action: onReviewProposals)
                    .buttonStyle(.cubbyQuiet)
            }
        }
        .iridescentProposal()
    }

    private var gapsTray: some View {
        TrayContainer("What needs to happen", symbol: "sparkle") {
            if gaps.isEmpty {
                Text(isLoading ? "Checking…" : "Nothing. This record is complete.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, CubbyTokens.Space.xs)
            } else {
                ForEach(gaps) { gap in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(gap.label).font(.subheadline.weight(.medium))
                        if let detail = gap.detail, !detail.isEmpty {
                            Text(detail).font(.caption).foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(CubbyTokens.Space.sm)
                    .sunroomSurface(.sheet)
                    .accessibilityElement(children: .combine)
                }
            }
        } accessory: {
            if !gaps.isEmpty { LiveCountBadge(count: gaps.count) }
        }
    }

    private var provenanceTray: some View {
        TrayContainer("Provenance", symbol: "arrow.turn.down.right") {
            WellInset {
                ForEach(provenance) { fact in
                    LabeledContent(fact.label) {
                        Text(fact.value).monospacedDigit().foregroundStyle(CubbyTokens.foreground)
                    }
                    .font(.caption)
                }
            }
        }
    }
}

package extension DataQualityInspectorRail where Header == EmptyView {
    init(
        score: Double?, statusLabel: String?, gaps: [Gap], pendingProposals: Int = 0,
        provenance: [Fact] = [], isLoading: Bool = false, error: String? = nil,
        onOpenDossier: (() -> Void)? = nil, onReviewProposals: (() -> Void)? = nil
    ) {
        self.init(
            score: score, statusLabel: statusLabel, gaps: gaps, pendingProposals: pendingProposals,
            provenance: provenance, isLoading: isLoading, error: error, onOpenDossier: onOpenDossier,
            onReviewProposals: onReviewProposals, header: { EmptyView() })
    }
}
