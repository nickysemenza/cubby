import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// Lazy detail section for Product, Purchase, Expense, and Inventory records.
/// Never fetches the provenance graph until the user opens the inspector.
struct EntityProvenanceSection: View {
    let descriptor: EntityDescriptor
    let subject: EntityRef

    @Environment(AppModel.self) private var appModel
    @State private var isExpanded = false
    @State private var model: EntityProvenanceModel?

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            DisclosureGroup(isExpanded: $isExpanded) {
                if let model {
                    EntityProvenanceView(descriptor: descriptor, model: model)
                        .padding(.top, CubbyTokens.Space.xs)
                } else {
                    LoadingIndicator(label: "Loading provenance")
                }
            } label: {
                Text("Sources and provenance")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                    .accessibilityAddTraits(.isHeader)
            }
            .accessibilityIdentifier("detail.provenance.disclosure")
        }
        .onChange(of: isExpanded) { _, expanded in
            guard expanded else { return }
            if model == nil {
                model = EntityProvenanceModel(subject: subject, client: appModel.client)
            }
            Task { await model?.loadIfNeeded() }
        }
        .onChange(of: subject) {
            isExpanded = false
            model = nil
        }
    }
}

struct EntityProvenanceView: View {
    let descriptor: EntityDescriptor
    @Bindable var model: EntityProvenanceModel

    @State private var expandedFactID: String?
    @State private var whyTarget: InspectionTrail?
    @Environment(InspectorDock.self) private var dock: InspectorDock?
    @State private var showingImageChain = false

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if model.isLoading && model.graph == nil {
                LoadingIndicator(label: "Loading provenance graph")
            } else if let error = model.errorMessage, model.graph == nil {
                InlineLoadFailure(message: error) { await model.reload() }
            } else if let graph = model.graph {
                SourceFilters(
                    graph: graph,
                    selectedTier: model.selectedTier,
                    onSelectTier: { model.toggleTier($0) },
                    onClearTier: { model.selectedTier = nil }
                )
                if !graph.roles.isEmpty {
                    ProvenanceRolesStrip(
                        roles: graph.roles,
                        descriptor: descriptor,
                        onOpenWhy: openWhyField
                    )
                }
                layerPeelControls(graph: graph)
                factsList()
                if let error = model.errorMessage {
                    InlineLoadFailure(message: error) {
                        if model.hasMore {
                            await model.loadMore()
                        } else {
                            await model.reload()
                        }
                    }
                }
                if model.hasMore {
                    Button {
                        Task { await model.loadMore() }
                    } label: {
                        Group {
                            if model.isLoadingMore {
                                LoadingIndicator.spinner(label: "Loading more facts")
                            } else {
                                Text("Load more facts (\(model.facts.count)/\(graph.page.totalFacts))")
                                    .font(.caption.weight(.medium))
                            }
                        }
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.bordered)
                    .disabled(model.isLoadingMore)
                }
            }
        }
        #if os(macOS)
            .popover(item: $whyTarget) { trail in
                FieldInspectorPanel(trail: trail) { whyTarget = nil }
            }
        #else
            .sheet(item: $whyTarget) { trail in
                FieldInspectorPanel(trail: trail) { whyTarget = nil }
            }
        #endif
        .sheet(isPresented: $showingImageChain) {
            NavigationStack {
                DisplayImageChainView(subject: model.subject) {
                    showingImageChain = false
                }
                .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
            }
        }
    }

    private func openWhyField(_ fieldKey: String) {
        if fieldKey == "imageChain" {
            showingImageChain = true
            return
        }
        if let field = descriptor.field(fieldKey), field.explanation != nil {
            whyTarget = InspectionTrail.open(
                FieldInspection(field: field, subject: model.subject), dock: dock)
        }
    }

    @ViewBuilder
    private func layerPeelControls(graph: EntityProvenanceGraphOutput) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text("Compare sources")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if !model.peeledLayers.isEmpty {
                    Button {
                        model.resetPeel()
                    } label: {
                        Text("Restore all")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(CubbyTokens.interaction)
                            .frame(minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            Text("Hide a source to see which values would change. Your records stay the same.")
                .font(.caption)
                .foregroundStyle(.secondary)
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                ForEach(graph.layers, id: \.key) { chip in
                    let peeled = model.peeledLayers.contains(chip.key)
                    Button {
                        model.togglePeelLayer(chip.key)
                    } label: {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            Circle()
                                .fill(ProvenancePalette.color(for: chip.key))
                                .frame(width: 7, height: 7)
                                .accessibilityHidden(true)
                            Text(chip.label)
                                .strikethrough(peeled)
                            Text(ValueFormat.count(chip.activeCount))
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(peeled ? CubbyTokens.graphiteSecondary : CubbyTokens.foreground)
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .padding(.vertical, CubbyTokens.Space.xs)
                        .background(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                                .fill(peeled ? CubbyTokens.surface : CubbyTokens.well)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.chip, style: .continuous)
                                .strokeBorder(
                                    peeled ? CubbyTokens.hairlineStrong : CubbyTokens.hairline,
                                    style: StrokeStyle(
                                        lineWidth: CubbyTokens.hairlineWidth,
                                        dash: peeled ? [3, 3] : []
                                    )
                                )
                        )
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("provenance.layer.\(chip.key.rawValue)")
                }
            }
        }
    }

    @ViewBuilder
    private func factsList() -> some View {
        let rows = model.visibleFacts
        if rows.isEmpty {
            Text("No facts match the selected ring filter.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .padding(.vertical, CubbyTokens.Space.sm)
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                ForEach(rows, id: \.id) { fact in
                    ProvenanceFactRowView(
                        fact: fact,
                        peeledLayers: model.peeledLayers,
                        isExpanded: expandedFactID == fact.id,
                        descriptor: descriptor,
                        onToggleExpand: {
                            expandedFactID = expandedFactID == fact.id ? nil : fact.id
                        },
                        onOpenWhy: openWhyField
                    )
                }
            }
        }
    }
}

// MARK: - Source filters

private struct SourceFilters: View {
    let graph: EntityProvenanceGraphOutput
    let selectedTier: ProvenanceLayerTier?
    let onSelectTier: (ProvenanceLayerTier) -> Void
    let onClearTier: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack {
                Text("Filter by source")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if selectedTier != nil {
                    Button(action: onClearTier) {
                        Text("Clear filter")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(CubbyTokens.interaction)
                            .frame(minHeight: CubbyTokens.hitTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }

            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                ForEach(graph.summary.tiers, id: \.tier) { ring in
                    let isSelected = selectedTier == ring.tier
                    Button {
                        onSelectTier(ring.tier)
                    } label: {
                        HStack(spacing: CubbyTokens.Space.sm) {
                            Circle()
                                .fill(ProvenancePalette.color(for: ring.tier))
                                .frame(width: 8, height: 8)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                Text(ring.label)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(CubbyTokens.foreground)
                                Text("\(ring.winningCount) won · \(ring.sourceCount) src")
                                    .font(.caption2)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                            Spacer(minLength: CubbyTokens.Space.xs)
                            Text("\(Int((ring.weight * 100).rounded()))%")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        .padding(.horizontal, CubbyTokens.Space.sm)
                        .padding(.vertical, CubbyTokens.Space.xs)
                        .frame(minHeight: CubbyTokens.hitTarget)
                        .background(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                                .fill(isSelected ? CubbyTokens.linkSurface : CubbyTokens.surface)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                                .strokeBorder(
                                    isSelected ? CubbyTokens.interaction : CubbyTokens.hairline,
                                    lineWidth: CubbyTokens.hairlineWidth)
                        )
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("provenance.ring.\(ring.tier.rawValue)")
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if graph.summary.redactedSources > 0 {
                let count = graph.summary.redactedSources
                Text(
                    "\(ValueFormat.count(count)) private mail \(count == 1 ? "source" : "sources") redacted for another household member."
                )
                .font(.caption2)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .padding(CubbyTokens.Space.sm)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                .fill(CubbyTokens.well)
        )
    }

}

// MARK: - People & Ownership Attribution Strip

private struct ProvenanceRolesStrip: View {
    let roles: [ProvenanceRoleAttribution]
    let descriptor: EntityDescriptor
    let onOpenWhy: (String) -> Void

    private let columns = [
        GridItem(.flexible(), spacing: CubbyTokens.Space.sm),
        GridItem(.flexible(), spacing: CubbyTokens.Space.sm),
    ]

    var body: some View {
        LazyVGrid(columns: columns, alignment: .leading, spacing: CubbyTokens.Space.sm) {
            ForEach(roles, id: \.role) { role in
                let why = role.whyField.flatMap { descriptor.field($0)?.explanation != nil ? $0 : nil }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(role.label)
                        .cubbyEyebrow()
                    Text(role.summary)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                        .lineLimit(2)
                    if let sourceLabel = role.sourceLabel {
                        Text(sourceLabel)
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(CubbyTokens.Space.sm)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                        .fill(CubbyTokens.well)
                )
                .accessibilityElement(children: .combine)
                .contextMenu {
                    if let why {
                        Button("Explain \(role.label)", systemImage: CubbyIcon.info.systemName) {
                            onOpenWhy(why)
                        }
                    }
                }
                .accessibilityActions {
                    if let why {
                        Button("Explain \(role.label)") {
                            onOpenWhy(why)
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Option C Fact Row + SourceStack Drill-down

private struct ProvenanceFactRowView: View {
    let fact: ProvenanceFactRow
    let peeledLayers: Set<ProvenanceLayerKey>
    let isExpanded: Bool
    let descriptor: EntityDescriptor
    let onToggleExpand: () -> Void
    let onOpenWhy: (String) -> Void

    private var peeledState: PeeledProvenanceFact {
        EntityProvenanceModel.resolvePeeledFact(fact, peeledLayers: peeledLayers)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Button(action: onToggleExpand) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .firstTextBaseline) {
                        AttributeLabel(
                            fact.label,
                            icon: descriptor.field(fact.id)?.icon
                                ?? fact.whyField.flatMap(descriptor.field)?.icon ?? .info
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.primary)
                        Spacer()
                        Text(peeledState.effectiveValue ?? "Not recorded")
                            .font(.caption.weight(peeledState.effectiveValue == nil ? .regular : .medium))
                            .foregroundStyle(peeledState.effectiveValue == nil ? .secondary : .primary)
                            .multilineTextAlignment(.trailing)
                    }
                    WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                        ForEach(fact.candidates, id: \.id) { candidate in
                            let isPeeled = peeledLayers.contains(candidate.layerKey)
                            let isWinner = peeledState.effectiveCandidate?.id == candidate.id
                            HStack(spacing: CubbyTokens.Space.xs) {
                                Circle()
                                    .fill(ProvenancePalette.color(for: candidate.layerKey))
                                    .frame(width: 6, height: 6)
                                    .accessibilityHidden(true)
                                Text("\(candidate.sourceLabel): \(candidate.value)")
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                            .font(.caption2)
                            .foregroundStyle(
                                isPeeled
                                    ? CubbyTokens.graphiteSecondary
                                    : (isWinner ? CubbyTokens.foreground : CubbyTokens.foregroundSecondary)
                            )
                            .padding(.horizontal, CubbyTokens.Space.sm)
                            .padding(.vertical, CubbyTokens.Space.xs)
                            .background(
                                RoundedRectangle(
                                    cornerRadius: CubbyTokens.Radius.chip, style: .continuous
                                )
                                .fill(
                                    isWinner && !isPeeled
                                        ? CubbyTokens.linkSurface
                                        : CubbyTokens.well)
                            )
                            .overlay(
                                RoundedRectangle(
                                    cornerRadius: CubbyTokens.Radius.chip, style: .continuous
                                )
                                .strokeBorder(
                                    isWinner && !isPeeled
                                        ? CubbyTokens.interaction
                                        : CubbyTokens.hairlineStrong,
                                    style: StrokeStyle(
                                        lineWidth: CubbyTokens.hairlineWidth,
                                        dash: isWinner && !isPeeled ? [] : [3, 3]
                                    )
                                )
                            )
                            .strikethrough(isPeeled)
                        }
                    }
                }
                .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("provenance.fact.\(fact.id)")

            if isExpanded {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    if let why = fact.whyField,
                        why == "imageChain" || descriptor.field(why)?.explanation != nil
                    {
                        Button {
                            onOpenWhy(why)
                        } label: {
                            Label(
                                why == "imageChain" ? "Inspect image chain" : "Why this value",
                                icon: .info
                            )
                            .font(.caption.weight(.medium))
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                    }
                    let levels = EntityProvenanceModel.sourceStackLevels(
                        for: fact, peeledLayers: peeledLayers)
                    SourceStackView(label: "\(fact.label) sources", levels: levels) { level in
                        if level.index < fact.candidates.count {
                            let candidate = fact.candidates[level.index]
                            if let reason = candidate.reason {
                                Text(reason)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            if let ref = candidate.evidenceRef {
                                Text(ref)
                                    .font(.caption2.monospaced())
                                    .foregroundStyle(.secondary)
                            }
                        }
                    }
                }
                .padding(CubbyTokens.Space.sm)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                        .fill(CubbyTokens.well)
                )
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        Separator()
    }
}

private enum ProvenancePalette {
    static func color(for tier: ProvenanceLayerTier) -> Color {
        switch tier {
        case .memberOverride: CubbyTokens.categoryRamp[4]
        case .primaryEvidence: CubbyTokens.categoryRamp[2]
        case .bankSettlement: CubbyTokens.categoryRamp[0]
        case .derivedRule: CubbyTokens.categoryRamp[1]
        case .unrecognized: CubbyTokens.graphiteSecondary
        }
    }

    static func color(for layer: ProvenanceLayerKey) -> Color {
        switch layer {
        case .manual: CubbyTokens.categoryRamp[4]
        case .photo: CubbyTokens.positive
        case .order: CubbyTokens.categoryRamp[2]
        case .bank: CubbyTokens.categoryRamp[0]
        case .policy: CubbyTokens.categoryRamp[1]
        case .unrecognized: CubbyTokens.graphiteSecondary
        }
    }
}
