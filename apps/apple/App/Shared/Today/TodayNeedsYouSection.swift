import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecords
import SwiftUI

struct TodayNeedsYouRows: View {
    /// `rows` sit in a grouped section (Mac Today); `cards` draw each cluster as its own flat sheet
    /// on the canvas (iPhone and iPad Today).
    enum Style { case rows, cards }

    let model: TodayNeedsYouModel
    var style: Style = .rows
    var expanded: Bool = false
    @State private var showsMissingFacts = false

    var body: some View {
        if let digest = model.digest {
            // Alerts lead: real-world anomalies, each with the warning mark and the live count.
            ForEach(model.groups.filter(\.isAlert), id: \.clusterKey) { group in
                NeedsYouClusterRow(group: group, isAlert: true, style: style, refresh: model.refresh)
            }
            let optional = model.groups.filter { !$0.isAlert }
            if !optional.isEmpty {
                if expanded {
                    missingFactsLabel(count: digest.missingFactCount)
                    optionalRows(optional)
                } else {
                    DisclosureGroup(isExpanded: $showsMissingFacts) {
                        optionalRows(optional)
                    } label: {
                        missingFactsLabel(count: digest.missingFactCount)
                    }
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .padding(.horizontal, style == .cards ? CubbyTokens.Space.xs : 0)
                }
            }
            if expanded, model.hasMore, !model.isRefreshing, model.error == nil {
                LoadingIndicator(label: "Loading more questions")
                    .task(id: model.nextOffset) { await model.loadMore() }
            }
        } else if model.error == nil {
            LoadingIndicator(label: "Loading Needs you")
        }
        if let error = model.error {
            InlineLoadFailure(message: error) { await model.refresh() }
        }
    }

    private func optionalRows(_ groups: [NeedsYouListResponseGroupsItem]) -> some View {
        ForEach(groups, id: \.clusterKey) { group in
            NeedsYouClusterRow(group: group, isAlert: false, style: style, refresh: model.refresh)
        }
    }

    private func missingFactsLabel(count: Int) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Label("Missing facts", icon: .unfiled).font(.subheadline)
            Spacer(minLength: CubbyTokens.Space.sm)
            Text(ValueFormat.count(count)).font(.caption.weight(.semibold).monospacedDigit())
        }
        .foregroundStyle(CubbyTokens.graphiteSecondary)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Missing facts, \(ValueFormat.count(count)), optional")
        .accessibilityIdentifier("today.needsYou.missingFacts")
    }
}

/// Opens the native cluster triage sheet from its row and refreshes the digest on return.
private struct NeedsYouClusterRow: View {
    let group: NeedsYouListResponseGroupsItem
    let isAlert: Bool
    let style: TodayNeedsYouRows.Style
    let refresh: () async -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var showingReview = false

    var body: some View {
        let primary = group.sample.primaryRef
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
            : AnyLayout(HStackLayout(spacing: CubbyTokens.Space.sm))
        Button {
            showingReview = true
        } label: {
            layout {
                HStack(spacing: CubbyTokens.Space.sm) {
                    if isAlert {
                        Image(.warning).symbolVariant(.fill)
                            .foregroundStyle(CubbyTokens.warning)
                            .cubbyIconSlot()
                            .accessibilityLabel("Alert")
                    } else if let entity = primary.flatMap({ EntityKey(rawValue: $0.entity.rawValue) }) {
                        DomainMark(entity, style: .symbol, size: 15, hued: true)
                            .cubbyIconSlot()
                    }
                    VStack(alignment: .leading, spacing: 1) {
                        Text(group.sample.prompt ?? "Needs your answer")
                            .font(.subheadline.weight(isAlert ? .semibold : .regular))
                            .foregroundStyle(isAlert ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary)
                        if let summary = group.sample.anomaly?.summary, !summary.isEmpty {
                            Text(summary)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                .lineLimit(2)
                        } else if let fact = group.sample.missingFact?.fact, !fact.isEmpty {
                            Text(fact)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                .lineLimit(2)
                        } else if let primary {
                            let candidates = group.sample.candidateRefs
                            Text(refsLine(primary: primary, candidates: candidates))
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                                .lineLimit(1)
                                .accessibilityIdentifier("today.needsYou.refs.\(group.clusterKey)")
                                .task(id: group.sample.id) {
                                    for ref in [primary] + candidates.prefix(1) {
                                        ref.recordReference?.requestTitle(in: appModel)
                                    }
                                }
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                HStack(spacing: CubbyTokens.Space.sm) {
                    if let anomaly = group.sample.anomaly {
                        StatusPill(text: anomaly.codeLabel, tone: .warning)
                    } else if let suggestion = group.sample.aiSuggestion {
                        NeedsYouAIBadge(confidence: suggestion.confidence)
                    }
                    if style == .cards || !isAlert {
                        Text(ValueFormat.count(group.count))
                            .font(.caption.weight(.semibold).monospacedDigit())
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    } else {
                        LiveCountBadge(count: group.count, attention: true)
                    }
                    Text("Review")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.interaction)
                }
            }
            .padding(.horizontal, style == .cards ? CubbyTokens.Space.md : 0)
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
            .modifier(ClusterSurface(style: style))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("today.needsYou.\(group.clusterKey)")
        .sheet(isPresented: $showingReview, onDismiss: { Task { await refresh() } }) {
            NeedsYouClusterTriageSheet(clusterKey: group.clusterKey, client: appModel.client)
        }
    }

    private struct ClusterSurface: ViewModifier {
        let style: TodayNeedsYouRows.Style

        func body(content: Content) -> some View {
            if style == .cards {
                content.sunroomSurface(.sheet, fill: CubbyTokens.surface)
            } else {
                content
            }
        }
    }

    /// "primary vs secondary", or "primary vs N candidates" for a multi-candidate duplicate.
    private func refsLine(primary: NeedsYouEntityRef, candidates: [NeedsYouEntityRef]) -> String {
        switch candidates.count {
        case 0: refText(primary)
        case 1: "\(refText(primary)) vs \(refText(candidates[0]))"
        default: "\(refText(primary)) vs \(ValueFormat.count(candidates.count)) candidates"
        }
    }

    /// A compared record as "Uber · $9.36"; its code only until the name has loaded.
    private func refText(_ ref: NeedsYouEntityRef) -> String {
        guard let reference = ref.recordReference?.resolved(in: appModel), reference.isNamed else {
            return ref.id
        }
        return [reference.label, reference.shownQualifier, reference.fact]
            .compactMap { $0 }.joined(separator: " · ")
    }

}
