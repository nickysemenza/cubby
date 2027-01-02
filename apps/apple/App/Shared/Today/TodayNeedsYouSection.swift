import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecords
import Foundation
import SwiftUI

#if os(iOS)
    struct TodayNeedsYouSection: View {
        let model: TodayNeedsYouModel
        let maxPriorityGroups: Int
        let onOpenWork: () -> Void

        var body: some View {
            if model.showsAlertsOrStatus {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    CubbySectionHeader(TodaySection.needsYou.rawValue) {
                        if let count = model.badgeCount, count > 0 {
                            LiveCountBadge(count: count, attention: true)
                        }
                    }
                    .padding(.horizontal, CubbyTokens.Space.xs)
                    NeedsYouRows(
                        model: model, style: .inline,
                        maxPriorityGroups: maxPriorityGroups, onOpenWork: onOpenWork)
                }
            }
        }
    }
#endif

struct NeedsYouRows: View {
    /// Work and Mac use ordinary rows. iOS Today presents priority rows in one sheet.
    enum Style { case rows, inline }

    let model: TodayNeedsYouModel
    var style: Style = .rows
    var expanded: Bool = false
    /// Caps priority clusters shown on Today; nil shows every loaded alert group.
    var maxPriorityGroups: Int?
    /// Opens Work for the rest of the queue and optional questions when set on Today.
    var onOpenWork: (() -> Void)?
    @State private var showsMissingFacts = false

    var body: some View {
        if let digest = model.digest {
            // Alerts lead: real-world anomalies, each with the warning mark and the live count.
            let alerts = model.groups.filter(\.isAlert)
            let visibleAlerts =
                expanded ? alerts : maxPriorityGroups.map { Array(alerts.prefix($0)) } ?? alerts
            priorityRows(visibleAlerts)
            let optional = model.groups.filter { !$0.isAlert }
            if expanded {
                if !optional.isEmpty {
                    missingFactsLabel(count: digest.missingFactCount)
                    optionalRows(optional)
                }
            } else if let onOpenWork {
                let hiddenGroups = max(0, digest.clusterCount - visibleAlerts.count)
                if visibleAlerts.isEmpty, digest.missingFactCount > 0 {
                    workQueueLink(
                        title:
                            "Review \(ValueFormat.count(digest.missingFactCount)) optional \(digest.missingFactCount == 1 ? "question" : "questions") in Work",
                        action: onOpenWork)
                } else if hiddenGroups > 0 {
                    workQueueLink(
                        title:
                            "\(ValueFormat.count(hiddenGroups)) more \(hiddenGroups == 1 ? "group" : "groups") in Work",
                        action: onOpenWork)
                }
            } else if !optional.isEmpty {
                DisclosureGroup(isExpanded: $showsMissingFacts) {
                    optionalRows(optional)
                } label: {
                    missingFactsLabel(count: digest.missingFactCount)
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .padding(.horizontal, style == .inline ? CubbyTokens.Space.xs : 0)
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

    @ViewBuilder private func priorityRows(_ groups: [NeedsYouListResponseGroupsItem]) -> some View {
        if style == .inline {
            if let firstKey = groups.first?.clusterKey {
                SheetCard(padding: 0, spacing: 0) {
                    ForEach(groups, id: \.clusterKey) { group in
                        if group.clusterKey != firstKey { Separator(inset: CubbyTokens.Space.md) }
                        priorityRow(group)
                    }
                }
            }
        } else {
            ForEach(groups, id: \.clusterKey) { group in
                priorityRow(group)
            }
        }
    }

    private func priorityRow(_ group: NeedsYouListResponseGroupsItem) -> some View {
        NeedsYouClusterRow(
            group: group, isAlert: true, style: style, domain: model.domain, refresh: model.refresh)
    }

    @ViewBuilder private func workQueueLink(title: String, action: @escaping () -> Void) -> some View {
        let button = Button(action: action) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Label(title, icon: .work)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Spacer(minLength: CubbyTokens.Space.sm)
                Image(.chevronRight)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, style == .inline ? CubbyTokens.Space.md : 0)
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("today.needsYou.openWork")

        if style == .inline {
            SheetCard(padding: 0, spacing: 0) { button }
        } else {
            button
        }
    }

    @ViewBuilder private func optionalRows(_ groups: [NeedsYouListResponseGroupsItem]) -> some View {
        if style == .inline {
            if let firstKey = groups.first?.clusterKey {
                SheetCard(padding: 0, spacing: 0) {
                    ForEach(groups, id: \.clusterKey) { group in
                        if group.clusterKey != firstKey { Separator(inset: CubbyTokens.Space.md) }
                        NeedsYouClusterRow(
                            group: group, isAlert: false, style: style, domain: model.domain,
                            refresh: model.refresh)
                    }
                }
            }
        } else {
            ForEach(groups, id: \.clusterKey) { group in
                NeedsYouClusterRow(
                    group: group, isAlert: false, style: style, domain: model.domain,
                    refresh: model.refresh)
            }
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
    let style: NeedsYouRows.Style
    let domain: NeedsYouDomainFilter?
    let refresh: () async -> Void

    @Environment(AppModel.self) private var appModel
    @State private var showingReview = false

    var body: some View {
        Button {
            showingReview = true
        } label: {
            Group {
                if style == .inline && isAlert {
                    inlineLabel
                } else {
                    queueLabel
                }
            }
            .padding(.horizontal, style == .inline ? CubbyTokens.Space.md : 0)
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("today.needsYou.\(group.clusterKey)")
        .sheet(isPresented: $showingReview, onDismiss: { Task { await refresh() } }) {
            NeedsYouClusterTriageSheet(
                clusterKey: group.clusterKey, domain: domain, client: appModel.client)
        }
    }

    private var inlineLabel: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            leadingMark
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(group.sample.prompt ?? "Needs your answer")
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.foreground)
                context
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                if let anomaly = group.sample.anomaly {
                    Text(anomaly.codeLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CubbyTokens.warningInk)
                }
                if let suggestion = group.sample.aiSuggestion {
                    NeedsYouAIBadge(confidence: suggestion.confidence)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if group.count > 1 {
                Text(ValueFormat.count(group.count))
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .accessibilityLabel("\(ValueFormat.count(group.count)) questions")
                    .fixedSize()
            }
            Image(.chevronRight)
                .font(.caption.weight(.semibold))
                .foregroundStyle(CubbyTokens.interaction)
                .accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens review")
    }

    private var queueLabel: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: CubbyTokens.Space.sm) {
                queueLead
                    .frame(maxWidth: .infinity, alignment: .leading)
                queueTrailing
                    .fixedSize()
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                queueLead
                    .frame(maxWidth: .infinity, alignment: .leading)
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    queueTrailingItems
                }
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityHint("Opens review")
    }

    private var queueLead: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            leadingMark
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(group.sample.prompt ?? "Needs your answer")
                    .font(.subheadline.weight(isAlert ? .semibold : .regular))
                    .foregroundStyle(isAlert ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary)
                context
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    private var queueTrailing: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            queueTrailingItems
        }
    }

    @ViewBuilder private var queueTrailingItems: some View {
        if let anomaly = group.sample.anomaly {
            StatusPill(text: anomaly.codeLabel, tone: .warning)
        } else if let suggestion = group.sample.aiSuggestion {
            NeedsYouAIBadge(confidence: suggestion.confidence)
        }
        if isAlert {
            LiveCountBadge(count: group.count, attention: true)
        } else {
            Text(ValueFormat.count(group.count))
                .font(.caption.weight(.semibold).monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        Text("Review")
            .font(.caption.weight(.semibold))
            .foregroundStyle(CubbyTokens.interaction)
    }

    @ViewBuilder private var leadingMark: some View {
        if isAlert {
            Image(.warning).symbolVariant(.fill)
                .foregroundStyle(CubbyTokens.warning)
                .cubbyIconSlot()
                .accessibilityLabel("Alert")
        } else if let primary = group.sample.primaryRef,
            let entity = EntityKey(rawValue: primary.entity.rawValue)
        {
            DomainMark(entity, style: .symbol, size: 15, hued: true)
                .cubbyIconSlot()
        }
    }

    @ViewBuilder private var context: some View {
        let sample = group.sample
        let inline = style == .inline && isAlert
        let detail = [sample.anomaly?.summary, sample.missingFact?.fact, inline ? sample.reason : nil]
            .compactMap { $0 }.first { !$0.isEmpty }
        if let detail {
            Text(detail)
                .font(inline ? .caption.monospacedDigit() : .caption)
                .lineLimit(inline ? nil : 2)
        }
        let candidates = sample.candidateRefs
        if let primary = sample.primaryRef, detail == nil || (inline && !candidates.isEmpty) {
            Text(refsLine(primary: primary, candidates: candidates))
                .font(.caption.monospacedDigit())
                .lineLimit(inline ? nil : 1)
                .accessibilityIdentifier("today.needsYou.refs.\(group.clusterKey)")
                .task(id: sample.id) {
                    for ref in [primary] + candidates.prefix(1) {
                        ref.recordReference?.requestTitle(in: appModel)
                    }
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

#if DEBUG && os(iOS)
    #Preview("Needs you · Wednesday") {
        TodayNeedsYouPreview(rows: [.refund, .trial])
    }

    #Preview("Needs you · Thursday") {
        TodayNeedsYouPreview(rows: [.trial])
    }

    #Preview("Needs you · Quiet") {
        TodayNeedsYouPreview(rows: [])
    }

    private struct TodayNeedsYouPreview: View {
        enum Row: String {
            case refund, trial

            var group: [String: Any] {
                let isRefund = self == .refund
                return [
                    "clusterKey": rawValue,
                    "kind": "world_anomaly",
                    "urgency": "alert",
                    "count": 1,
                    "sample": [
                        "id": isRefund
                            ? "00000000-0000-4000-8000-000000000001"
                            : "00000000-0000-4000-8000-000000000002",
                        "clusterKey": rawValue,
                        "clusterCount": 1,
                        "kind": "world_anomaly",
                        "urgency": "alert",
                        "prompt": isRefund ? "$38 refund overdue" : "Free trial ends Friday",
                        "reason": isRefund ? "Alder Supply · Due Tuesday" : "Field Notes Plus · $9/mo",
                        "createdAt": "2026-11-11T08:00:00Z",
                        "primaryRef": [
                            "entity": "purchase", "id": isRefund ? "ORD-preview1" : "ORD-preview2",
                        ],
                        "secondaryRef": NSNull(),
                        "actions": [
                            [
                                "id": "acknowledge", "kind": "acknowledge_alert", "label": "Acknowledge",
                                "standing": false,
                            ]
                        ],
                    ],
                ]
            }
        }

        let rows: [Row]

        var body: some View {
            let appModel = AppModel.preview(signedIn: true)
            let model = TodayNeedsYouModel(client: appModel.client)
            model.apply(
                Result {
                    let data = try JSONSerialization.data(withJSONObject: [
                        "totalCount": rows.count,
                        "alertCount": rows.count,
                        "missingFactCount": 0,
                        "clusterCount": rows.count,
                        "items": [],
                        "groups": rows.map(\.group),
                    ])
                    let decoder = JSONDecoder()
                    decoder.dateDecodingStrategy = .iso8601
                    return try decoder.decode(NeedsYouListResponse.self, from: data)
                })
            return ScrollView {
                TodayNeedsYouSection(model: model, maxPriorityGroups: 3, onOpenWork: {})
                    .padding(CubbyTokens.Space.lg)
            }
            .background(CubbyTokens.canvas)
            .environment(appModel)
        }
    }
#endif
