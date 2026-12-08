import CubbyDesignSystem
import CubbyKit
import CubbyRecords
import SwiftUI

struct TodayNeedsYouRows: View {
    /// `rows` sit in a grouped section (Mac Today); `cards` draw each cluster as its own flat sheet
    /// on the canvas (iPhone and iPad Today), where a decision cluster's sheet wears the quiet
    /// proposal edge and tint.
    enum Style { case rows, cards }

    let model: TodayNeedsYouModel
    var style: Style = .rows
    @State private var destination: ReviewDestination?

    var body: some View {
        if let digest = model.digest {
            ForEach(digest.groups ?? [], id: \.key) { group in
                // One grouped action card per cluster. A decision gap is an unconfirmed machinery
                // proposal, the only thing that wears the proposal border.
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
                                Text(
                                    isProposal
                                        ? "\(EntityCatalog[entity].plural) · Suggested"
                                        : EntityCatalog[entity].plural
                                )
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                        }
                        Spacer(minLength: CubbyTokens.Space.sm)
                        // Cards sit under a heading that already carries the citron total, so each
                        // cluster states its own count plainly rather than repeating the badge.
                        if style == .cards {
                            Text(group.count, format: .number)
                                .font(.caption.weight(.semibold).monospacedDigit())
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        } else {
                            LiveCountBadge(count: group.count, attention: true)
                        }
                        Text(isProposal ? "Review" : "Open")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                    .modifier(ClusterFrame(style: style, isProposal: isProposal))
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("today.needsYou.\(group.key)")
            }
            if digest.count == 0 {
                Text("Nothing needs you.").foregroundStyle(.secondary)
                    .modifier(ClusterFrame(style: style, isProposal: false))
            }
            Button(digest.count == 0 ? "Open Work" : "Open Work · \(digest.count.formatted())") {
                destination = ReviewDestination(cluster: nil)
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

    private struct ReviewDestination: Identifiable {
        let cluster: String?
        var id: String { cluster ?? "work" }
    }
}
