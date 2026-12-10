import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecords
import SwiftUI

struct TodayNeedsYouRows: View {
    /// `rows` sit in a grouped section (Mac Today); `cards` draw each cluster as its own flat sheet
    /// on the canvas (iPhone and iPad Today).
    enum Style { case rows, cards }

    let model: TodayNeedsYouModel
    var style: Style = .rows
    @State private var destination: ReviewDestination?
    @Environment(AppModel.self) private var appModel

    var body: some View {
        if let digest = model.digest {
            ForEach(digest.groups, id: \.clusterKey) { group in
                // One grouped action card per cluster. A duplicate or conflict names the compared
                // records; Review opens the native cluster triage sheet.
                let primary = group.sample.primaryRef
                Button {
                    destination = .cluster(group.clusterKey)
                } label: {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        if let entity = primary.flatMap({ EntityKey(rawValue: $0.entity.rawValue) }) {
                            DomainMark(entity, style: .symbol, size: 15, hued: true)
                                .cubbyIconSlot()
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            Text(group.sample.prompt ?? "Needs your answer")
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(CubbyTokens.foreground)
                            if let primary {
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
                        Spacer(minLength: CubbyTokens.Space.sm)
                        if let suggestion = group.sample.aiSuggestion {
                            NeedsYouAIBadge(confidence: suggestion.confidence)
                        }
                        // Cards sit under a heading that already carries the citron total, so each
                        // cluster states its own count plainly rather than repeating the badge.
                        if style == .cards {
                            Text(group.count, format: .number)
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        } else {
                            LiveCountBadge(count: group.count, attention: true)
                        }
                        Text("Review")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                    .modifier(ClusterFrame(style: style, isProposal: false))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("today.needsYou.\(group.clusterKey)")
            }
            if digest.totalCount == 0 {
                Text("Nothing needs you.").foregroundStyle(.secondary)
                    .modifier(ClusterFrame(style: style, isProposal: false))
            }
            Button(digest.totalCount == 0 ? "Open Work" : "Open Work · \(digest.totalCount.formatted())") {
                destination = .work
            }
            .buttonStyle(.plain)
            .foregroundStyle(CubbyTokens.interaction)
            .font(style == .cards ? .subheadline.weight(.medium) : nil)
            .frame(minHeight: style == .cards ? CubbyTokens.hitTarget : nil)
            .padding(.horizontal, style == .cards ? CubbyTokens.Space.xs : 0)
            // Every control that sets `destination` exists only while the digest does, and the
            // digest is never cleared once loaded, so this row is a stable presenter. A separate
            // zero-height presenter drew a phantom 44pt List cell.
            .sheet(item: $destination, onDismiss: { Task { await model.refresh() } }) { target in
                switch target {
                case .cluster(let clusterKey):
                    NeedsYouClusterTriageSheet(clusterKey: clusterKey, client: appModel.client)
                case .work:
                    NavigationStack {
                        HostedWorkspaceView(surface: .work(cluster: nil), title: "Work")
                    }
                }
            }
        } else if model.error == nil {
            LoadingIndicator(label: "Loading Needs you")
        }
        if let error = model.error {
            InlineLoadFailure(message: error) { await model.refresh() }
        }
    }

    /// A cluster's frame. Rows draw the proposal edge on a well-radius inset inside the section's
    /// row; cards make each cluster a sheet and put the proposal edge on the sheet itself, so a
    /// decision never reads as a box nested in a box.
    private struct ClusterFrame: ViewModifier {
        let style: Style
        let isProposal: Bool

        func body(content: Content) -> some View {
            switch style {
            case .rows:
                content
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .padding(.horizontal, isProposal ? CubbyTokens.Space.xs : 0)
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .iridescentProposal(isProposal, cornerRadius: CubbyTokens.Radius.well)
                    .contentShape(Rectangle())
            case .cards:
                content
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
                    .sunroomSurface(
                        .sheet, fill: isProposal ? CubbyTokens.proposalSurface : CubbyTokens.surface
                    )
                    .iridescentProposal(isProposal)
                    .contentShape(Rectangle())
            }
        }
    }

    /// "primary vs secondary", or "primary vs N candidates" for a multi-candidate duplicate.
    private func refsLine(primary: NeedsYouEntityRef, candidates: [NeedsYouEntityRef]) -> String {
        switch candidates.count {
        case 0: refText(primary)
        case 1: "\(refText(primary)) vs \(refText(candidates[0]))"
        default: "\(refText(primary)) vs \(candidates.count.formatted()) candidates"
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

    private enum ReviewDestination: Identifiable {
        case cluster(String)
        case work

        var id: String {
            switch self {
            case .cluster(let key): "cluster/\(key)"
            case .work: "work"
            }
        }
    }
}
