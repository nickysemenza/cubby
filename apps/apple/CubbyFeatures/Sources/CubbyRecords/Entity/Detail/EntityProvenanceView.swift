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
        Section {
            DisclosureGroup(isExpanded: $isExpanded) {
                if let model {
                    EntityProvenanceView(descriptor: descriptor, model: model)
                        .padding(.top, CubbyTokens.Space.xs)
                } else {
                    LoadingIndicator(label: "Loading provenance")
                }
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text("Fact provenance & ownership layers")
                        .font(.subheadline.weight(.medium))
                    Text("Concentric Influence Rings & Layer-Peel X-Ray")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
            }
            .accessibilityIdentifier("detail.provenance.disclosure")
        } header: {
            Text("Fact provenance").detailContentsHeader()
        }
        .onChange(of: isExpanded) { _, expanded in
            guard expanded else { return }
            if model == nil {
                model = EntityProvenanceModel(subject: subject, client: appModel.client)
            }
            Task { await model?.loadIfNeeded() }
        }
        .onChange(of: subject) { _, nextSubject in
            isExpanded = false
            model = nil
            _ = nextSubject
        }
    }
}

private struct WhyFieldSheetTarget: Identifiable {
    let field: FieldDescriptor
    var id: String { field.key }
}

/// Option A (Concentric Influence Rings hero) + Option C (Layer-Peel X-Ray) inspector,
/// integrated with `SourceStackView`, `WhyThisValueView`, and `DisplayImageChainView`.
struct EntityProvenanceView: View {
    let descriptor: EntityDescriptor
    @Bindable var model: EntityProvenanceModel

    @State private var expandedFactID: String?
    @State private var whyTarget: WhyFieldSheetTarget?
    @State private var showingImageChain = false

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if model.isLoading && model.graph == nil {
                LoadingIndicator(label: "Loading provenance graph")
            } else if let error = model.errorMessage, model.graph == nil {
                InlineLoadFailure(message: error) { await model.reload() }
            } else if let graph = model.graph {
                ConcentricRingsHeroCard(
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
                factsList(graph: graph)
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
                        if model.isLoadingMore {
                            ProgressView().controlSize(.small)
                        } else {
                            Text("Load more facts (\(model.facts.count)/\(graph.page.totalFacts))")
                                .font(.caption.weight(.medium))
                        }
                    }
                    .buttonStyle(.bordered)
                    .disabled(model.isLoadingMore)
                }
            }
        }
        .sheet(item: $whyTarget) { target in
            NavigationStack {
                WhyThisValueView(field: target.field, subject: model.subject) {
                    whyTarget = nil
                }
                .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
            }
        }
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
            whyTarget = WhyFieldSheetTarget(field: field)
        }
    }

    @ViewBuilder
    private func layerPeelControls(graph: EntityProvenanceGraphOutput) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack {
                Text("Layer-Peel X-Ray")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if !model.peeledLayers.isEmpty {
                    Button("Restore all") { model.resetPeel() }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.plain)
                        .foregroundStyle(.tint)
                }
            }
            Text("Tap a layer chip to peel overrides and inspect fallback precedence.")
                .font(.caption)
                .foregroundStyle(.secondary)
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(graph.layers, id: \.key) { chip in
                        let peeled = model.peeledLayers.contains(chip.key)
                        Button {
                            model.togglePeelLayer(chip.key)
                        } label: {
                            HStack(spacing: 5) {
                                Circle()
                                    .fill(ProvenancePalette.color(for: chip.key))
                                    .frame(width: 7, height: 7)
                                Text(chip.label)
                                    .strikethrough(peeled)
                                Text("\(chip.activeCount)")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(
                                Capsule()
                                    .fill(peeled ? Color.clear : Color.secondary.opacity(0.12))
                            )
                            .overlay(
                                Capsule()
                                    .strokeBorder(
                                        Color.secondary.opacity(peeled ? 0.35 : 0.2),
                                        style: StrokeStyle(lineWidth: 1, dash: peeled ? [3, 3] : [])
                                    )
                            )
                            .opacity(peeled ? 0.45 : 1)
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("provenance.layer.\(chip.key.rawValue)")
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func factsList(graph: EntityProvenanceGraphOutput) -> some View {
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

// MARK: - Option A: Concentric Influence Rings Hero

private struct ConcentricRingsHeroCard: View {
    let graph: EntityProvenanceGraphOutput
    let selectedTier: ProvenanceLayerTier?
    let onSelectTier: (ProvenanceLayerTier) -> Void
    let onClearTier: () -> Void

    private var segments: [ProvenanceRingSegment] {
        EntityProvenanceModel.ringSegments(for: graph.summary.tiers)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack {
                Text("Influence rings")
                    .font(.subheadline.weight(.semibold))
                Spacer()
                if selectedTier != nil {
                    Button("Clear filter", action: onClearTier)
                        .font(.caption.weight(.medium))
                        .buttonStyle(.plain)
                        .foregroundStyle(.tint)
                }
            }

            HStack(alignment: .center, spacing: CubbyTokens.Space.md) {
                ringsGraphic
                    .frame(width: 136, height: 136)

                VStack(alignment: .leading, spacing: 6) {
                    ForEach(graph.summary.tiers, id: \.tier) { ring in
                        let isSelected = selectedTier == ring.tier
                        Button {
                            onSelectTier(ring.tier)
                        } label: {
                            HStack(spacing: 6) {
                                Circle()
                                    .fill(ProvenancePalette.color(for: ring.tier))
                                    .frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(ring.label)
                                        .font(.caption.weight(.semibold))
                                        .foregroundStyle(.primary)
                                    Text("\(ring.winningCount) won · \(ring.sourceCount) src")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer(minLength: 4)
                                Text("\(Int((ring.weight * 100).rounded()))%")
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .fill(
                                        isSelected
                                            ? Color.accentColor.opacity(0.12)
                                            : Color.secondary.opacity(0.06))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 8, style: .continuous)
                                    .strokeBorder(
                                        isSelected ? Color.accentColor : Color.clear,
                                        lineWidth: 1)
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("provenance.ring.\(ring.tier.rawValue)")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            if graph.summary.redactedSources > 0 {
                Text(
                    "\(graph.summary.redactedSources) private mail source(s) redacted for another household member."
                )
                .font(.caption2)
                .foregroundStyle(.secondary)
            }
        }
        .padding(CubbyTokens.Space.sm)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(Color.secondary.opacity(0.05))
        )
    }

    private var ringsGraphic: some View {
        ZStack {
            if segments.isEmpty {
                Circle()
                    .stroke(
                        Color.secondary.opacity(0.25),
                        style: StrokeStyle(lineWidth: 12, dash: [4, 4])
                    )
                    .padding(10)
            } else {
                ForEach(segments) { segment in
                    let inset: CGFloat = segment.ringIndex == 0 ? 8 : segment.ringIndex == 1 ? 23 : 36
                    let width: CGFloat = segment.ringIndex == 0 ? 11 : segment.ringIndex == 1 ? 9 : 7
                    let dimmed = selectedTier != nil && selectedTier != segment.tier
                    let baseOpacity = segment.ringIndex == 0 ? 0.92 : segment.ringIndex == 1 ? 0.65 : 0.42
                    Circle()
                        .trim(from: segment.startFraction, to: segment.endFraction)
                        .stroke(
                            ProvenancePalette.color(for: segment.tier),
                            style: StrokeStyle(lineWidth: width, lineCap: .butt)
                        )
                        .rotationEffect(.degrees(-90))
                        .padding(inset)
                        .opacity(dimmed ? 0.2 : baseOpacity)
                        .onTapGesture { onSelectTier(segment.tier) }
                }
            }

            VStack(spacing: 1) {
                Text(graph.subject.id)
                    .font(.caption2.monospaced().weight(.bold))
                    .lineLimit(1)
                    .minimumScaleFactor(0.7)
                Text("\(graph.summary.resolvedFacts)/\(graph.summary.totalFacts)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            .frame(width: 52)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "Influence rings for \(graph.subject.id), \(graph.summary.resolvedFacts) of \(graph.summary.totalFacts) facts live"
        )
    }
}

// MARK: - People & Ownership Attribution Strip

private struct ProvenanceRolesStrip: View {
    let roles: [ProvenanceRoleAttribution]
    let descriptor: EntityDescriptor
    let onOpenWhy: (String) -> Void

    private let columns = [
        GridItem(.flexible(), spacing: 8),
        GridItem(.flexible(), spacing: 8),
    ]

    var body: some View {
        LazyVGrid(columns: columns, alignment: .leading, spacing: 8) {
            ForEach(roles, id: \.role) { role in
                VStack(alignment: .leading, spacing: 4) {
                    HStack {
                        Text(role.label.uppercased())
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Spacer()
                        if let why = role.whyField,
                            descriptor.field(why)?.explanation != nil
                        {
                            Button {
                                onOpenWhy(why)
                            } label: {
                                Image(systemName: "info.circle")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Explain \(role.label)")
                        }
                    }
                    Text(role.summary)
                        .font(.caption.weight(.semibold))
                        .lineLimit(2)
                    if let sourceLabel = role.sourceLabel {
                        Text(sourceLabel)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.secondary.opacity(0.06))
                )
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
        VStack(alignment: .leading, spacing: 6) {
            Button(action: onToggleExpand) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(fact.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.primary)
                        Spacer()
                        Text(peeledState.effectiveValue ?? "Not recorded")
                            .font(.caption.weight(peeledState.effectiveValue == nil ? .regular : .medium))
                            .foregroundStyle(peeledState.effectiveValue == nil ? .secondary : .primary)
                            .multilineTextAlignment(.trailing)
                    }
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 4) {
                            ForEach(fact.candidates, id: \.id) { candidate in
                                let isPeeled = peeledLayers.contains(candidate.layerKey)
                                let isWinner = peeledState.effectiveCandidate?.id == candidate.id
                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(ProvenancePalette.color(for: candidate.layerKey))
                                        .frame(width: 6, height: 6)
                                    Text("\(candidate.sourceLabel): \(candidate.value)")
                                        .lineLimit(1)
                                }
                                .font(.caption2)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 3)
                                .background(
                                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        .fill(
                                            isWinner && !isPeeled
                                                ? Color.accentColor.opacity(0.14)
                                                : Color.secondary.opacity(0.08))
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 5, style: .continuous)
                                        .strokeBorder(
                                            isWinner && !isPeeled
                                                ? Color.accentColor
                                                : Color.secondary.opacity(0.25),
                                            style: StrokeStyle(
                                                lineWidth: 1,
                                                dash: isWinner && !isPeeled ? [] : [3, 3]
                                            )
                                        )
                                )
                                .strikethrough(isPeeled)
                                .opacity(isPeeled ? 0.3 : (isWinner ? 1 : 0.7))
                            }
                        }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("provenance.fact.\(fact.id)")

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    if let why = fact.whyField,
                        why == "imageChain" || descriptor.field(why)?.explanation != nil
                    {
                        Button {
                            onOpenWhy(why)
                        } label: {
                            Label(
                                why == "imageChain" ? "Inspect image chain" : "Why this value",
                                systemImage: "info.circle"
                            )
                            .font(.caption.weight(.medium))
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
                .padding(8)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.secondary.opacity(0.05))
                )
            }
        }
        .padding(.vertical, 4)
        Divider()
    }
}

private enum ProvenancePalette {
    static func color(for tier: ProvenanceLayerTier) -> Color {
        switch tier {
        case .memberOverride: .pink
        case .primaryEvidence: .blue
        case .bankSettlement: .purple
        case .derivedRule: .orange
        case .unrecognized: .gray
        }
    }

    static func color(for layer: ProvenanceLayerKey) -> Color {
        switch layer {
        case .manual: .pink
        case .photo: .green
        case .order: .blue
        case .bank: .purple
        case .policy: .orange
        case .unrecognized: .gray
        }
    }
}
