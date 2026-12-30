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

    var body: some View {
        let snapshot = model.backgroundActivity.visibleSlice
        let count = snapshot.activities.count
        let progress = snapshot.aggregateProgress
        if let primary = snapshot.primary {
            Button {
                model.navigator.openActivity(count == 1 ? primary.link : nil)
            } label: {
                switch placement {
                case .inline: inlineLabel(primary)
                default: expandedLabel(primary, count: count, progress: progress)
                }
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityLabel(accessibilityLabel(primary, count: count, progress: progress))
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

    @ViewBuilder private func expandedLabel(
        _ primary: BackgroundActivity, count: Int, progress: Double?
    ) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            progressIndicator(progress)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(primary.title).font(.subheadline.weight(.medium)).lineLimit(1)
                if count > 1 {
                    Text("\(count) tasks")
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

    @ViewBuilder private func progressIndicator(_ aggregateProgress: Double?) -> some View {
        if let aggregateProgress {
            ProgressView(value: aggregateProgress)
                .cubbyIconSlot(width: 28)
                .animation(reduceMotion ? nil : .default, value: aggregateProgress)
        } else {
            LoadingIndicator.spinner(label: "Activity in progress", controlSize: .regular)
                .cubbyIconSlot(width: 28)
        }
    }

    private func accessibilityLabel(_ primary: BackgroundActivity, count: Int, progress: Double?) -> String {
        var parts = [count == 1 ? "1 background task" : "\(count) background tasks"]
        parts.append(primary.title.lowercased())
        if let progress {
            parts.append("\(Int((progress * 100).rounded())) percent")
        }
        return parts.joined(separator: ", ")
    }
}
