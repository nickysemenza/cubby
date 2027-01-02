import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The leading indent and disclosure of a nested list line: one step per depth, then a chevron
/// for a node with children (a spacer keeps leaves, root leaves included, aligned).
struct TreeDisclosure: View {
    let depth: Int
    let expandable: Bool
    let expanded: Bool
    let title: String
    let toggle: () -> Void
    static let indentStep: CGFloat = 16
    static var lane: CGFloat { CubbyTokens.hitTarget }
    @ScaledMetric(relativeTo: .subheadline) private var step: CGFloat = TreeDisclosure.indentStep

    var body: some View {
        HStack(spacing: 0) {
            Color.clear.frame(width: CGFloat(depth) * step, height: 1)
            // One fixed lane for chevron and leaf alike, reserved at the root too: a borderless
            // button's own insets otherwise widened parent rows past their leaf siblings, so root
            // titles in Item and Spending categories started at two different x positions.
            Group {
                if expandable {
                    Button(action: toggle) {
                        Image(.chevronRight)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .rotationEffect(.degrees(expanded ? 90 : 0))
                            .frame(width: Self.lane, height: Self.lane)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("\(expanded ? "Collapse" : "Expand") \(title)")
                } else {
                    Color.clear.accessibilityHidden(true)
                }
            }
            .frame(width: Self.lane, height: Self.lane)
        }
    }
}

/// Automatic siblings folded into one row (`list.tree.batch`): "16 Email imports" with its
/// members by state, the most urgent member state, member progress and the newest activity.
/// Expanding it pages the members.
struct BatchRow: View {
    let descriptor: EntityDescriptor
    let batch: ListBatch
    var depth = 0
    var expanded = false
    let toggle: () -> Void

    @ScaledMetric(relativeTo: .subheadline) private var step: CGFloat = TreeDisclosure.indentStep

    var body: some View {
        let title = batch.summary?.title ?? ""
        let progress = descriptor.progress(of: batch)
        let lead = descriptor.leadState(of: batch)
        let kind = descriptor.presentation.listTree?.batchBy.flatMap(descriptor.field)?.optionRoster?
            .first { $0.value == batch.value }
        let leadText = lead.map {
            ([$0.label] + [$0.trailing].compactMap { $0 }).joined(separator: ", ")
        }
        let latestText = batch.latestActivity.map { DatePresentation.timestamp($0).text }
        Button(action: toggle) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.xs) {
                HStack(spacing: 0) {
                    Color.clear.frame(width: CGFloat(depth) * step, height: 1)
                    Image(.chevronRight)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .rotationEffect(.degrees(expanded ? 90 : 0))
                        .frame(width: TreeDisclosure.lane, height: TreeDisclosure.lane)
                }
                .accessibilityHidden(true)
                CompactEntityRow(
                    title: title, symbol: kind?.glyph ?? .stack,
                    showsFallbackImage: true
                ) {
                    if let states = batch.summary?.states { Text(states) }
                } rail: {
                    if let latest = batch.latestActivity { DateDisplay(date: latest) }
                } supplement: {
                    WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                        if let lead {
                            StatusPill(state: lead, trailing: .some(nil))
                        }
                        ProgressMeter(value: progress, variant: .row)
                    }
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(
            [batch.summary?.title, leadText, batch.summary?.states, progress.label, latestText]
                .compactMap { $0 }
                .joined(separator: ", ")
        )
        .accessibilityAddTraits(.isButton)
        .accessibilityHint(expanded ? "Collapses the batch" : "Lists its members")
    }
}

/// A nested branch's paging and load state, under its parent.
struct TreeStatusRow: View {
    let node: EntityTreeNode
    let model: GenericEntityListModel
    @ScaledMetric(relativeTo: .subheadline) private var step: CGFloat = TreeDisclosure.indentStep

    var body: some View {
        HStack {
            Color.clear.frame(width: CGFloat(node.depth) * step + TreeDisclosure.lane, height: 1)
            switch node.content {
            case .loading: LoadingIndicator(label: "Loading")
            case .failed(let parentID, let message):
                InlineLoadFailure(message: message) { await model.loadMoreChildren(of: parentID) }
            case .more(let parentID):
                Button {
                    Task { await model.loadMoreChildren(of: parentID) }
                } label: {
                    Text("Show more")
                        .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
            case .record, .batch: EmptyView()
            }
            Spacer(minLength: 0)
        }
        .font(.callout)
    }
}
