import CubbyDesignSystem
import CubbyKit
import CubbyRecords
import SwiftUI

struct TodayNeedsYouRows: View {
    let model: TodayNeedsYouModel
    @State private var destination: ReviewDestination?

    var body: some View {
        if let digest = model.digest {
            ForEach(digest.groups ?? [], id: \.key) { group in
                // One grouped action card per cluster. A decision gap is an unconfirmed machinery
                // proposal, the only thing that wears the iridescent border.
                let isProposal = group.gapKind == .decision
                Button {
                    destination = ReviewDestination(cluster: group.key)
                } label: {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        if let entity = EntityKey(rawValue: group.entity) {
                            DomainMark(entity, style: .symbol, size: 15, hued: true)
                                .cubbyIconSlot()
                        }
                        VStack(alignment: .leading, spacing: 1) {
                            // Several clusters share a gap ("Needs a photo"); the entity tells them apart.
                            Text(Self.sentenceCase(group.firstGap))
                                .font(.subheadline.weight(.medium))
                                .foregroundStyle(CubbyTokens.foreground)
                            if let entity = EntityKey(rawValue: group.entity) {
                                HStack(spacing: 3) {
                                    if isProposal {
                                        Image(systemName: "sparkle")
                                            .imageScale(.small)
                                            .accessibilityHidden(true)
                                    }
                                    Text(
                                        isProposal
                                            ? "\(EntityCatalog[entity].plural) · proposal"
                                            : EntityCatalog[entity].plural
                                    )
                                }
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                        Spacer(minLength: CubbyTokens.Space.sm)
                        LiveCountBadge(count: group.count, attention: true)
                        Text(isProposal ? "Review" : "Open")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                    .padding(.vertical, CubbyTokens.Space.xs)
                    .padding(.horizontal, isProposal ? CubbyTokens.Space.xs : 0)
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .iridescentProposal(isProposal, cornerRadius: CubbyTokens.Radius.well)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("today.needsYou.\(group.key)")
            }
            if digest.count == 0 {
                Text("Nothing needs you.").foregroundStyle(.secondary)
            }
            Button(digest.count == 0 ? "Open Work" : "Open Work · \(digest.count.formatted())") {
                destination = ReviewDestination(cluster: nil)
            }
            .buttonStyle(.plain)
            .foregroundStyle(CubbyTokens.interaction)
            // Every control that sets `destination` exists only while the digest does, and the
            // digest is never cleared once loaded, so this row is a stable presenter. A separate
            // zero-height presenter drew a phantom 44pt List cell.
            .sheet(item: $destination, onDismiss: { Task { await model.refresh() } }) { target in
                NavigationStack {
                    HostedWorkspaceView(surface: .work(cluster: target.cluster), title: "Work")
                }
            }
        } else if model.error == nil {
            LoadingIndicator(label: "Loading Needs you")
        }
        if let error = model.error {
            InlineLoadFailure(message: error) { await model.refresh() }
        }
    }

    /// Gap labels arrive as written by each reconciler; rows read in sentence case.
    static func sentenceCase(_ text: String) -> String {
        guard let first = text.first else { return text }
        return first.uppercased() + text.dropFirst()
    }

    private struct ReviewDestination: Identifiable {
        let cluster: String?
        var id: String { cluster ?? "work" }
    }
}
