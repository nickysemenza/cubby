import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// One resolved priority row prepared from `resolutionEvidence.chain` and `resolutionEvidence.steps`.
struct FieldLedgerEntry: Identifiable {
    struct Badge: Hashable {
        let label: String
        let tone: ReportPresentation.Tone?
    }

    let id: String
    let rank: Int
    let title: String
    let row: ReportPresentation.RecordRow?
    let steps: [FieldDecisionStep]
    let status: SourceStackLevel.Status
    let statusLabel: String?
    let reference: RecordReference?
    let showsTitleBesideReference: Bool
    let isNextOnReset: Bool
    let rowBadges: [Badge]
    let modeTag: String?

    var primaryStep: FieldDecisionStep? { steps.first }
    var referenceTitle: String? { reference?.title }
    var referenceID: String? { reference?.id }

    struct ContributorParts {
        let headerTitle: String?
        let summaryRow: ReportPresentation.RecordRow?
        let entries: [FieldLedgerEntry]
    }

    /// Splits a contributor block into an optional merged summary header (row 0) and priority
    /// entries numbered from 1. Prepended server summary rows carry no decision step for row 0
    /// and either shift subsequent steps by +1 or omit a row state.
    static func contributorParts(
        _ contributor: FieldExplanationOutputResolutionEvidenceContributorsItem,
        referenceName: (EntityKey, String) -> String? = { _, _ in nil }
    ) -> ContributorParts {
        let block = contributor.chain
        let steps = contributor.steps ?? []
        let hasStepAtZero = steps.contains { $0.rowIndex == 0 }
        let mergesSummary =
            block.rows.count > 1
            && !hasStepAtZero
            && (!steps.isEmpty || block.rows[0].state == nil)
        guard mergesSummary else {
            let title =
                block.title.flatMap { title in
                    !title.isEmpty && title != block.rows.first?.title ? title : nil
                }
            return ContributorParts(
                headerTitle: title,
                summaryRow: nil,
                entries: entries(block: block, steps: contributor.steps, referenceName: referenceName))
        }
        let presented = ReportPresentation.records(block).rows
        let summary = presented[0]
        let headerTitle =
            block.title.flatMap { title in
                !title.isEmpty && title != summary.title ? title : nil
            }
        let remaining = Array(presented.dropFirst())
        let remainingRaw = Array(block.rows.dropFirst())
        let shiftedEntries = buildEntries(
            presented: remaining,
            rawRows: remainingRaw,
            steps: steps,
            rowIndexShift: 1,
            nextSource: nil,
            offset: 0,
            referenceName: referenceName)
        return ContributorParts(headerTitle: headerTitle, summaryRow: summary, entries: shiftedEntries)
    }

    /// Flatten contributors into one numbered ledger only when every contributor is a single-row
    /// leaf with no distinct heading, footer, decision steps, or omitted rows (e.g., direct
    /// unit-price expense samples). Multi-row or kit/allocated contributors stay separated.
    static func flattensContributors(
        _ contributors: [FieldExplanationOutputResolutionEvidenceContributorsItem]
    ) -> Bool {
        !contributors.isEmpty
            && contributors.allSatisfy { item in
                item.chain.rows.count == 1
                    && (item.chain.title == nil || item.chain.title == item.chain.rows.first?.title)
                    && item.chain.footer == nil
                    && (item.steps?.isEmpty ?? true)
                    && (item.coverage?.omitted ?? 0) == 0
            }
    }

    static func entries(
        block: ReportRecordsBlock,
        steps: [FieldDecisionStep]?,
        nextSource: FieldEnvelope.Source? = nil,
        offset: Int = 0,
        referenceName: (EntityKey, String) -> String? = { _, _ in nil }
    ) -> [FieldLedgerEntry] {
        buildEntries(
            presented: ReportPresentation.records(block).rows,
            rawRows: block.rows,
            steps: steps ?? [],
            rowIndexShift: 0,
            nextSource: nextSource,
            offset: offset,
            referenceName: referenceName)
    }

    private static func buildEntries(
        presented: [ReportPresentation.RecordRow],
        rawRows: [ReportRecordsBlockRowsItem],
        steps: [FieldDecisionStep],
        rowIndexShift: Int,
        nextSource: FieldEnvelope.Source?,
        offset: Int,
        referenceName: (EntityKey, String) -> String?
    ) -> [FieldLedgerEntry] {
        var stepsByRow: [Int: [FieldDecisionStep]] = [:]
        var orphanSteps: [FieldDecisionStep] = []
        for step in steps {
            let shiftedIndex = step.rowIndex - rowIndexShift
            if shiftedIndex >= 0 && shiftedIndex < presented.count {
                stepsByRow[shiftedIndex, default: []].append(step)
            } else {
                orphanSteps.append(step)
            }
        }
        var result: [FieldLedgerEntry] = []
        result.reserveCapacity(presented.count + orphanSteps.count)
        for (index, row) in presented.enumerated() {
            let rawRow = rawRows[index]
            let rowSteps = stepsByRow[index] ?? []
            let primary = rowSteps.first
            let status = SourceStack.status(for: primary, rowStateKind: rawRow.state?.kind)
            let statusLabel = status.displayLabel(
                serverLabel: rawRow.state?.label, hasStep: primary != nil)
            let matchesNext = Self.matches(entity: row.entity, id: row.recordID, source: nextSource)
            let isNextOnReset = status == .overridden && matchesNext
            let (reference, showsTitle) = Self.resolvedReference(
                title: row.title, entity: row.entity, recordID: row.recordID,
                steps: rowSteps, nextSource: matchesNext ? nextSource : nil,
                referenceName: referenceName)
            let badges = (rawRow.badges ?? []).map {
                Badge(
                    label: $0.label,
                    tone: $0.tone.flatMap { ReportPresentation.Tone(rawValue: $0.rawValue) })
            }
            let modeTag = Self.extractedModeTag(
                steps: rowSteps, rowEntity: row.entity, rowID: row.recordID)
            result.append(
                FieldLedgerEntry(
                    id: "\(offset + index):\(rawRow.key ?? row.recordID ?? row.title)",
                    rank: offset + index + 1,
                    title: row.title,
                    row: row,
                    steps: rowSteps,
                    status: status,
                    statusLabel: statusLabel,
                    reference: reference,
                    showsTitleBesideReference: showsTitle,
                    isNextOnReset: isNextOnReset,
                    rowBadges: badges,
                    modeTag: modeTag))
        }
        for (orphanOffset, step) in orphanSteps.enumerated() {
            let rank = offset + result.count + 1
            let title = FieldKeyWords.spaced(step.source).capitalized
            let status = SourceStack.status(for: step, rowStateKind: nil)
            let statusLabel = status.displayLabel(serverLabel: nil, hasStep: true)
            let (reference, showsTitle) = Self.resolvedReference(
                title: title, entity: step.branch?.entityKind, recordID: step.branch?.entityId,
                steps: [step], nextSource: nil, referenceName: referenceName)
            result.append(
                FieldLedgerEntry(
                    id: "orphan:\(orphanOffset):\(step.rowIndex):\(step.source)",
                    rank: rank,
                    title: title,
                    row: nil,
                    steps: [step],
                    status: status,
                    statusLabel: statusLabel,
                    reference: reference,
                    showsTitleBesideReference: showsTitle,
                    isNextOnReset: false,
                    rowBadges: [],
                    modeTag: nil))
        }
        return result
    }

    static func isModeBindingObservation(
        _ observation: FieldExplanationSource,
        rowEntity: EntityKey?,
        rowID: String?
    ) -> Bool {
        guard observation.fields?.isEmpty ?? true else { return false }
        guard let rowEntity, let rowID,
            observation.entity?.entityKind == rowEntity,
            observation.entity?.entityId == rowID,
            let object = observation.value.objectValue
        else { return false }
        let keys = Set(object.keys)
        guard keys == ["mode", "category"] || keys == ["mode"] else { return false }
        return object["mode"]?.stringValue != nil
    }

    static func extractedModeTag(
        steps: [FieldDecisionStep],
        rowEntity: EntityKey?,
        rowID: String?
    ) -> String? {
        for step in steps {
            for observation in step.observed
            where isModeBindingObservation(observation, rowEntity: rowEntity, rowID: rowID) {
                guard
                    let raw = observation.value["mode"]?.stringValue?
                        .trimmingCharacters(in: .whitespacesAndNewlines),
                    !raw.isEmpty
                else { continue }
                return FieldKeyWords.spaced(raw).lowercased()
            }
        }
        return nil
    }

    static func observationName(_ observation: FieldExplanationSource) -> String? {
        guard let name = observation.value["name"]?.stringValue else { return nil }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func matches(entity: EntityKey?, id: String?, source: FieldEnvelope.Source?) -> Bool {
        guard let entity, let id, let source else { return false }
        return source.entity == entity && source.entityID == id
    }

    private static func resolvedReference(
        title: String,
        entity: EntityKey?,
        recordID: String?,
        steps: [FieldDecisionStep],
        nextSource: FieldEnvelope.Source?,
        referenceName: (EntityKey, String) -> String?
    ) -> (RecordReference?, Bool) {
        guard let entity, let id = recordID else { return (nil, true) }
        let observedName =
            steps.flatMap(\.observed)
            .first(where: { $0.entity?.entityKind == entity && $0.entity?.entityId == id })
            .flatMap(observationName)
        let explicitName =
            observedName
            ?? nextSource?.name.flatMap {
                $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0
            }
            ?? referenceName(entity, id)
        if let explicitName {
            let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            let distinctTitle = !trimmedTitle.isEmpty && explicitName != trimmedTitle
            return (RecordReference(entity: entity, id: id, title: explicitName), distinctTitle)
        }
        let fallbackTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        return (
            RecordReference(entity: entity, id: id, title: fallbackTitle.isEmpty ? nil : fallbackTitle),
            false
        )
    }
}

/// One tight priority row: compact rank, flexible source title + record link, and auto-sized
/// trailing value/status stack capped so narrow docked Mac and phone sheets never crush columns.
struct FieldLedgerRow: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    var rank: Int
    var title: String
    var reference: RecordReference? = nil
    var showsTitleBesideReference = false
    var status: SourceStackLevel.Status = .context
    var statusLabel: String? = nil
    var value: String? = nil
    var isNextOnReset = false
    var badges: [FieldLedgerEntry.Badge] = []
    var modeTag: String? = nil
    var branch: RecordReference? = nil
    var externalLink: (label: String, url: URL, hint: String?)? = nil

    static let indent: CGFloat = CubbyTokens.Space.xs + 18 + CubbyTokens.Space.sm

    private var isUsed: Bool { status == .deciding }
    private var isBlocked: Bool { status == .blocked }
    private var isDimmed: Bool {
        switch status {
        case .fallback, .skipped: true
        case .deciding, .blocked, .unsupported, .overridden, .context: false
        }
    }
    private var hasTrailing: Bool {
        (value != nil && !(value?.isEmpty ?? true))
            || (statusLabel != nil && !(statusLabel?.isEmpty ?? true))
            || isNextOnReset
    }

    var body: some View {
        let stacked = typeSize.isAccessibilitySize
        Group {
            if stacked {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                        rankView
                        sourceView
                    }
                    if hasTrailing {
                        trailingView(alignment: .leading)
                    }
                }
            } else {
                LedgerRowColumnsLayout(spacing: CubbyTokens.Space.sm, maxTrailingFraction: 0.48) {
                    rankView
                    sourceView
                    if hasTrailing {
                        trailingView(alignment: .trailing)
                    }
                }
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .padding(.horizontal, CubbyTokens.Space.xs)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            if isUsed {
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                    .fill(CubbyTokens.positiveSurface.opacity(0.65))
            } else if isBlocked {
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                    .fill(CubbyTokens.destructiveSurface.opacity(0.45))
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .opacity(isDimmed ? 0.78 : 1)
        .accessibilityElement(children: .contain)
    }

    private var rankView: some View {
        Text(String(rank))
            .font(.caption.monospacedDigit())
            .fontWeight(isUsed || isBlocked ? .semibold : .regular)
            .foregroundStyle(
                isUsed
                    ? CubbyTokens.positive
                    : isBlocked ? CubbyTokens.destructive : CubbyTokens.graphiteSecondary
            )
            .frame(minWidth: 18, alignment: .leading)
            .accessibilityLabel("Priority \(rank)")
    }

    private var sourceView: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let reference {
                if showsTitleBesideReference {
                    ViewThatFits(in: .horizontal) {
                        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                            Text(title)
                                .font(.callout.weight(.medium))
                                .foregroundStyle(
                                    isDimmed ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                                )
                                .fixedSize()
                            RecordReferenceLink(ref: reference, style: .chip).fixedSize()
                            modeTagView
                        }
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            Text(title)
                                .font(.callout.weight(.medium))
                                .foregroundStyle(
                                    isDimmed ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground
                                )
                                .fixedSize(horizontal: false, vertical: true)
                            referenceWithModeTag(reference)
                        }
                    }
                } else {
                    referenceWithModeTag(reference)
                }
            } else {
                titleWithModeTag
            }
            if let branch {
                RecordReferenceLink(ref: branch, showsMark: true)
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let externalLink {
                Link(externalLink.label, destination: externalLink.url)
                    .font(.caption)
                    .fixedSize(horizontal: false, vertical: true)
                    .help(externalLink.hint ?? externalLink.label)
            }
            if !badges.isEmpty {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(badges.stableKeyed(by: \.label)) { entry in
                        let badge = entry.value
                        Text(badge.label)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(Self.toneColor(badge.tone))
                    }
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func referenceWithModeTag(_ reference: RecordReference) -> some View {
        if let modeTag, !modeTag.isEmpty {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    RecordReferenceLink(ref: reference, style: .chip).fixedSize()
                    modeTagView
                }
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    RecordReferenceLink(ref: reference, showsMark: true)
                        .font(.callout)
                        .fixedSize(horizontal: false, vertical: true)
                    modeTagView
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    RecordReferenceLink(ref: reference, showsMark: true)
                        .font(.callout)
                        .fixedSize(horizontal: false, vertical: true)
                    modeTagView
                }
            }
        } else {
            ViewThatFits(in: .horizontal) {
                RecordReferenceLink(ref: reference, style: .chip).fixedSize()
                RecordReferenceLink(ref: reference, showsMark: true)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .font(.callout)
        }
    }

    @ViewBuilder
    private var titleWithModeTag: some View {
        let label = Text(title)
            .font(.callout.weight(.medium))
            .foregroundStyle(isDimmed ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
        if let modeTag, !modeTag.isEmpty {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    label.fixedSize()
                    modeTagView
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    label.fixedSize(horizontal: false, vertical: true)
                    modeTagView
                }
            }
        } else {
            label.fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder
    private var modeTagView: some View {
        if let modeTag, !modeTag.isEmpty {
            Text(modeTag)
                .font(.caption2.weight(.medium))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .padding(.horizontal, CubbyTokens.Space.xs)
                // token-ok: compact 1pt vertical inset for ledger mode badge
                .padding(.vertical, 1)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                        .fill(CubbyTokens.well)
                )
                .fixedSize()
                .accessibilityIdentifier("field.explanation.mode-tag")
        }
    }

    private func trailingView(alignment: HorizontalAlignment) -> some View {
        let textAlignment: TextAlignment = alignment == .trailing ? .trailing : .leading
        // token-ok: compact 1pt vertical inset for ledger mode badge
        return VStack(alignment: alignment, spacing: 1) {
            if let value, !value.isEmpty {
                Text(value)
                    .font(.callout.monospacedDigit())
                    .fontWeight(isUsed ? .semibold : .medium)
                    .foregroundStyle(isUsed ? CubbyTokens.positive : CubbyTokens.foreground)
                    .multilineTextAlignment(textAlignment)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let statusLabel, !statusLabel.isEmpty {
                Text(isUsed ? "✓ \(statusLabel)" : statusLabel)
                    .font(.caption)
                    .fontWeight(isUsed ? .semibold : isBlocked ? .medium : .regular)
                    .foregroundStyle(statusColor)
                    .multilineTextAlignment(textAlignment)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if isNextOnReset {
                Text("Next on reset")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.positive)
                    .multilineTextAlignment(textAlignment)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var statusColor: Color {
        switch status {
        case .deciding: CubbyTokens.positive
        case .blocked: CubbyTokens.destructive
        case .unsupported: CubbyTokens.warning
        case .fallback, .overridden, .skipped, .context: CubbyTokens.graphiteSecondary
        }
    }

    static func toneColor(_ tone: ReportPresentation.Tone?) -> Color {
        switch tone {
        case .positive?: CubbyTokens.positive
        case .warning?: CubbyTokens.warningInk
        case .destructive?: CubbyTokens.destructive
        case .muted?, nil: CubbyTokens.graphiteSecondary
        }
    }
}

/// Three-column ledger row layout: fixed-ideal rank, flexible source column, and auto-sized
/// trailing value/status column capped at `maxTrailingFraction` of the remaining width.
private struct LedgerRowColumnsLayout: Layout {
    var spacing: CGFloat
    var maxTrailingFraction: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard !subviews.isEmpty else { return .zero }
        let width = proposal.width
        let layout = measure(width: width, subviews: subviews)
        let totalWidth =
            width
            ?? (layout.rank.width
                + (subviews.count > 1 ? spacing + layout.source.width : 0)
                + (layout.trailing.map { spacing + $0.width } ?? 0))
        return CGSize(width: totalWidth, height: layout.totalHeight)
    }

    func placeSubviews(
        in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
    ) {
        guard !subviews.isEmpty else { return }
        let layout = measure(width: bounds.width, subviews: subviews)
        var x = bounds.minX
        subviews[0].place(
            at: CGPoint(x: x, y: bounds.minY + layout.yOffsets[0]),
            proposal: layout.proposals[0])
        x += layout.rank.width
        if subviews.count > 1 {
            x += spacing
            subviews[1].place(
                at: CGPoint(x: x, y: bounds.minY + layout.yOffsets[1]),
                proposal: layout.proposals[1])
        }
        if subviews.count > 2, let trailing = layout.trailing {
            let trailingX = max(x + layout.source.width + spacing, bounds.maxX - trailing.width)
            subviews[2].place(
                at: CGPoint(x: trailingX, y: bounds.minY + layout.yOffsets[2]),
                proposal: layout.proposals[2])
        }
    }

    private struct Measured {
        let rank: CGSize
        let source: CGSize
        let trailing: CGSize?
        let proposals: [ProposedViewSize]
        let yOffsets: [CGFloat]
        let totalHeight: CGFloat
    }

    private func measure(width: CGFloat?, subviews: Subviews) -> Measured {
        let rank = subviews[0].sizeThatFits(.unspecified)
        let source: CGSize
        let trailing: CGSize?
        if subviews.count == 1 {
            source = .zero
            trailing = nil
        } else if let width {
            let afterRank = max(0, width - rank.width - spacing)
            if subviews.count == 2 {
                source = subviews[1].sizeThatFits(ProposedViewSize(width: afterRank, height: nil))
                trailing = nil
            } else {
                let trailingCap = max(0, (afterRank - spacing) * maxTrailingFraction)
                let idealTrailing = subviews[2].sizeThatFits(.unspecified)
                let trailingWidth = min(idealTrailing.width, trailingCap)
                let measuredTrailing = subviews[2].sizeThatFits(
                    ProposedViewSize(width: trailingWidth, height: nil))
                let sourceWidth = max(0, afterRank - spacing - measuredTrailing.width)
                source = subviews[1].sizeThatFits(ProposedViewSize(width: sourceWidth, height: nil))
                trailing = measuredTrailing
            }
        } else {
            source = subviews[1].sizeThatFits(.unspecified)
            trailing = subviews.count > 2 ? subviews[2].sizeThatFits(.unspecified) : nil
        }

        let sizes: [CGSize] = [
            rank,
            subviews.count > 1 ? source : nil,
            subviews.count > 2 ? trailing : nil,
        ].compactMap { $0 }
        let proposals = sizes.map { ProposedViewSize(width: $0.width, height: $0.height) }
        let baselines = zip(subviews, proposals).map { subview, size in
            subview.dimensions(in: size)[.firstTextBaseline]
        }
        let anchor = baselines.filter { $0.isFinite && $0 > 0 }.max() ?? 0
        let yOffsets = baselines.map { baseline -> CGFloat in
            guard anchor > 0, baseline.isFinite, baseline > 0 else { return 0 }
            return anchor - baseline
        }
        let totalHeight = zip(sizes, yOffsets).map { $0.height + $1 }.max() ?? 0
        return Measured(
            rank: rank, source: source, trailing: trailing,
            proposals: proposals, yOffsets: yOffsets, totalHeight: totalHeight)
    }
}

#if DEBUG
    #Preview("Field sources") {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            FieldLedgerRow(
                rank: 1, title: "This expense", status: .deciding, statusLabel: "Used",
                value: "Synthetic landscaping")
            Divider()
            FieldLedgerRow(
                rank: 2, title: "Purchase default",
                reference: RecordReference(
                    entity: .purchase, id: "PUR-12345", title: "Synthetic spring order"),
                showsTitleBesideReference: true, status: .overridden, statusLabel: "Evaluated · overridden",
                value: "Synthetic gardening", isNextOnReset: true)
            Divider()
            FieldLedgerRow(
                rank: 3, title: "Vendor default",
                reference: RecordReference(entity: .vendor, id: "VEN-12345", title: "Synthetic mixed store"),
                showsTitleBesideReference: true, status: .blocked, statusLabel: "Blocks fallback",
                value: "Synthetic household")
            Divider()
            FieldLedgerRow(
                rank: 4, title: "Matching expense overrides", status: .fallback,
                statusLabel: "No eligible match")
        }
        .padding(CubbyTokens.Space.md)
        .environment(AppModel.preview(signedIn: true))
    }
#endif
