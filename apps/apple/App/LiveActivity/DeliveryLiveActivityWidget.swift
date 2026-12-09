import ActivityKit
import SwiftUI
import UIKit
import WidgetKit

/// One consolidated Lock Screen and Dynamic Island Live Activity for out-for-delivery shipments.
/// Reads small cached thumbnails synchronously from `HouseholdPulseThumbnailStore` so each row
/// shows the product or vendor cover without crossing ActivityKit's 4 KB payload limit.
struct DeliveryLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: DeliveryActivityAttributes.self) { context in
            let thumbnails = HouseholdPulseThumbnailStore.shared.load()
            DeliveryLockScreenView(state: context.state, thumbnails: thumbnails)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .widgetURL(context.state.primaryDestination)
        } dynamicIsland: { context in
            let state = context.state
            let thumbnails = HouseholdPulseThumbnailStore.shared.load()
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(
                        state.allDelivered ? "Delivered" : "Out for delivery",
                        systemImage: state.allDelivered ? "checkmark.circle.fill" : "shippingbox.fill"
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(state.allDelivered ? .green : Color("Interaction"))
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text("\(state.totalCount)")
                        .font(.caption.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(state.items) { item in
                            DeliveryRowLink(
                                item: item,
                                thumbnail: item.thumbnailKey.flatMap { thumbnails[$0] },
                                thumbSize: 28,
                                singleLine: true)
                        }
                        if state.overflowCount > 0 {
                            Text("+\(state.overflowCount) more arriving")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.top, 4)
                }
            } compactLeading: {
                Image(systemName: state.allDelivered ? "checkmark.circle.fill" : "shippingbox.fill")
                    .foregroundStyle(state.allDelivered ? .green : Color("Interaction"))
                    .accessibilityLabel(state.allDelivered ? "Delivered" : "Out for delivery")
            } compactTrailing: {
                Text("\(state.totalCount)")
                    .font(.caption.weight(.semibold))
                    .monospacedDigit()
            } minimal: {
                Image(systemName: state.allDelivered ? "checkmark.circle.fill" : "shippingbox.fill")
                    .foregroundStyle(state.allDelivered ? .green : Color("Interaction"))
                    .accessibilityLabel(state.allDelivered ? "Delivered" : "Out for delivery")
            }
            .widgetURL(state.primaryDestination)
        }
    }
}

private struct DeliveryLockScreenView: View {
    let state: DeliveryActivityAttributes.ContentState
    let thumbnails: [String: Data]

    var body: some View {
        if state.items.count == 1, state.overflowCount == 0, let item = state.items.first {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline) {
                    Label(item.statusLabel, systemImage: item.statusSymbol)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(item.statusColor)
                    Spacer(minLength: 8)
                    Text("Cubby")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.tertiary)
                }
                HStack(alignment: .center, spacing: 12) {
                    DeliveryThumbnailView(
                        data: item.thumbnailKey.flatMap { thumbnails[$0] },
                        delivered: item.delivered, size: 44)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                            .font(.subheadline.weight(.semibold))
                            .lineLimit(2)
                        if let subtitle = item.subtitle {
                            Text(subtitle)
                                .font(.caption)
                                .foregroundStyle(.secondary)
                                .lineLimit(2)
                        }
                        if let contents = item.contents {
                            Text(contents)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline) {
                    Label(
                        headerTitle,
                        systemImage: state.allDelivered ? "checkmark.circle.fill" : "shippingbox.fill"
                    )
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(state.allDelivered ? .green : .secondary)
                    Spacer(minLength: 8)
                    Text("Cubby")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.tertiary)
                }
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(state.items) { item in
                        DeliveryRowLink(
                            item: item,
                            thumbnail: item.thumbnailKey.flatMap { thumbnails[$0] },
                            thumbSize: 32,
                            singleLine: true)
                    }
                }
                if state.overflowCount > 0 {
                    Text("+\(state.overflowCount) more arriving")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
        }
    }

    private var headerTitle: String {
        if state.allDelivered {
            return state.totalCount == 1 ? "1 package delivered" : "\(state.totalCount) packages delivered"
        }
        return state.totalCount == 1
            ? "1 package out for delivery" : "\(state.totalCount) packages out for delivery"
    }
}

private struct DeliveryRowLink: View {
    let item: DeliveryActivityAttributes.Item
    let thumbnail: Data?
    let thumbSize: CGFloat
    let singleLine: Bool

    var body: some View {
        if let url = URL(string: item.destination) {
            Link(destination: url) { row }
        } else {
            row
        }
    }

    private var row: some View {
        HStack(alignment: .center, spacing: 10) {
            DeliveryThumbnailView(data: thumbnail, delivered: item.delivered, size: thumbSize)
            VStack(alignment: .leading, spacing: 1) {
                Text(item.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(singleLine ? 1 : 2)
                if let subtitle = item.subtitle {
                    Text(subtitle)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if item.delivered {
                Image(systemName: "checkmark.circle.fill")
                    .font(.caption)
                    .foregroundStyle(.green)
                    .accessibilityLabel("Delivered")
            } else if item.delayed == true {
                Text("Delayed")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.orange)
            }
        }
    }
}

extension DeliveryActivityAttributes.Item {
    /// The single-package header: delivered, delayed, or out for delivery.
    var statusLabel: String {
        delivered ? "Delivered" : delayed == true ? "Delayed" : "Out for delivery"
    }

    var statusSymbol: String {
        delivered
            ? "checkmark.circle.fill" : delayed == true ? "clock.badge.exclamationmark" : "shippingbox.fill"
    }

    var statusColor: Color {
        delivered ? .green : delayed == true ? .orange : Color("Interaction")
    }
}

struct DeliveryThumbnailView: View {
    let data: Data?
    let delivered: Bool
    let size: CGFloat

    var body: some View {
        ZStack {
            Color.secondary.opacity(0.14)
            if let data, let image = UIImage(data: data) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
            } else {
                Image(systemName: delivered ? "checkmark.circle.fill" : "shippingbox.fill")
                    .font(.system(size: size * 0.42))
                    .foregroundStyle(delivered ? Color.green : Color("Interaction"))
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
        )
        .accessibilityHidden(true)
    }
}
