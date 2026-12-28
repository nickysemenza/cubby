import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The iOS `.tabViewBottomAccessory` content: one button surfacing whatever this device is doing
/// right now, adapting to `.inline` (alongside the minimized tab bar) and `.expanded` (its own
/// row above the tab bar) per `axiom-swiftui`'s Dynamic Bottom Accessory guidance. Tapping opens
/// the single running activity's own detail, or the Activity list when several are running at
/// once (`Navigator.openActivity(_:)` treats `nil` the same as "more than one").
struct BackgroundActivityBar: View {
    @Environment(AppModel.self) private var model
    @Environment(\.tabViewBottomAccessoryPlacement) private var placement
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var visible: [BackgroundActivity] { model.backgroundActivity.visibleActivities }
    private var primary: BackgroundActivity? { model.backgroundActivity.primary }
    private var aggregateProgress: Double? { model.backgroundActivity.aggregateProgress }

    private var targetLink: BackgroundActivity.Link? {
        visible.count == 1 ? visible.first?.link : nil
    }

    var body: some View {
        if let primary {
            Button {
                model.navigator.openActivity(targetLink)
            } label: {
                switch placement {
                case .inline: inlineLabel(primary)
                default: expandedLabel(primary)
                }
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(accessibilityLabel(primary))
            .accessibilityHint("Opens Activity")
            .accessibilityAddTraits(.updatesFrequently)
        }
    }

    @ViewBuilder private func inlineLabel(_ primary: BackgroundActivity) -> some View {
        Label(primary.title, icon: .history)
            .labelStyle(.titleAndIcon)
            .font(.caption.weight(.medium))
            .lineLimit(1)
    }

    @ViewBuilder private func expandedLabel(_ primary: BackgroundActivity) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            progressIndicator
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(primary.title).font(.subheadline.weight(.medium)).lineLimit(1)
                if visible.count > 1 {
                    Text("\(visible.count) tasks")
                        .font(.caption).foregroundStyle(.secondary)
                } else if let detail = primary.detail, !detail.isEmpty {
                    Text(detail)
                        .font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            Image(.chevronRight)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .padding(.horizontal, CubbyTokens.Space.xs)
    }

    @ViewBuilder private var progressIndicator: some View {
        if let aggregateProgress {
            ProgressView(value: aggregateProgress)
                .cubbyIconSlot(width: 28)
                .animation(reduceMotion ? nil : .default, value: aggregateProgress)
        } else {
            LoadingIndicator.spinner(label: "Activity in progress", controlSize: .regular)
                .cubbyIconSlot(width: 28)
        }
    }

    private func accessibilityLabel(_ primary: BackgroundActivity) -> String {
        var parts = [visible.count == 1 ? "1 background task" : "\(visible.count) background tasks"]
        parts.append(primary.title.lowercased())
        if let aggregateProgress {
            parts.append("\(Int((aggregateProgress * 100).rounded())) percent")
        }
        return parts.joined(separator: ", ")
    }
}
