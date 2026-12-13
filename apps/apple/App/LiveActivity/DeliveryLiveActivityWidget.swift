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
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .widgetURL(context.state.primaryDestination)
        } dynamicIsland: { context in
            let state = context.state
            let thumbnails = HouseholdPulseThumbnailStore.shared.load()
            let outCount = state.outForDeliveryCount ?? state.totalCount
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    Label(
                        state.allDelivered
                            ? "Delivered" : (outCount > 0 ? "Out for delivery" : "Delayed"),
                        systemImage: (state.allDelivered
                            ? CubbyIcon.success : (outCount > 0 ? .shipment : .overdue)).systemName
                    )
                    .symbolVariant(!state.allDelivered && outCount > 0 ? .fill : .none)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(
                        state.allDelivered ? .green : (outCount > 0 ? Color("Interaction") : .orange))
                }
                DynamicIslandExpandedRegion(.trailing) {
                    Text(state.overflowCount > 0 ? "+\(state.overflowCount) more" : "\(state.totalCount)")
                        .font(.caption.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(.secondary)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    VStack(alignment: .leading, spacing: 5) {
                        ForEach(state.items.prefix(3)) { item in
                            DeliveryRowLink(
                                item: item,
                                thumbnail: item.thumbnailKey.flatMap { thumbnails[$0] },
                                thumbSize: 26,
                                singleLine: true)
                        }
                    }
                    .padding(.top, 4)
                }
            } compactLeading: {
                compactMark(state: state, thumbnails: thumbnails)
            } compactTrailing: {
                Text("\(state.totalCount)")
                    .font(.caption.weight(.semibold))
                    .monospacedDigit()
            } minimal: {
                compactMark(state: state, thumbnails: thumbnails)
            }
            .widgetURL(state.primaryDestination)
        }
    }

    @ViewBuilder
    private func compactMark(
        state: DeliveryActivityAttributes.ContentState, thumbnails: [String: Data]
    ) -> some View {
        if state.items.count == 1, state.overflowCount == 0, let item = state.items.first,
            let thumbData = item.thumbnailKey.flatMap({ thumbnails[$0] })
        {
            DeliveryThumbnailView(
                data: thumbData, delivered: item.delivered,
                isLogo: item.isLogoThumbnail == true, size: 20)
        } else {
            Image(
                systemName: state.allDelivered ? CubbyIcon.success.systemName : CubbyIcon.shipment.systemName
            ).symbolVariant(state.allDelivered ? .none : .fill)
                .foregroundStyle(state.allDelivered ? .green : Color("Interaction"))
                .accessibilityLabel(state.allDelivered ? "Delivered" : "Out for delivery")
        }
    }
}

private struct DeliveryLockScreenView: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let state: DeliveryActivityAttributes.ContentState
    let thumbnails: [String: Data]

    var body: some View {
        if state.items.count == 1, state.overflowCount == 0, let item = state.items.first {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .firstTextBaseline) {
                    Label(item.statusLabel, systemImage: item.statusSymbol.systemName)
                        .symbolVariant(item.delivered || item.delayed == true ? .none : .fill)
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
                        delivered: item.delivered,
                        isLogo: item.isLogoThumbnail == true,
                        size: 44)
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
            // iOS caps Lock Screen Live Activities at 160pt: 3 compact rows (2 at accessibility
            // text sizes) plus the header with overflow trailing stay comfortably under the limit.
            let visibleLimit = dynamicTypeSize.isAccessibilitySize ? 2 : 3
            let visibleItems = Array(state.items.prefix(visibleLimit))
            let hiddenCount = max(0, state.totalCount - visibleItems.count)
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline) {
                    Label(
                        headerTitle,
                        systemImage: state.allDelivered
                            ? CubbyIcon.success.systemName : CubbyIcon.shipment.systemName
                    ).symbolVariant(state.allDelivered ? .none : .fill)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(state.allDelivered ? .green : .secondary)
                        .lineLimit(1)
                    Spacer(minLength: 8)
                    Text(hiddenCount > 0 ? "+\(hiddenCount) more" : "Cubby")
                        .font(.caption2.weight(.medium))
                        .monospacedDigit()
                        .foregroundStyle(hiddenCount > 0 ? .secondary : .tertiary)
                        .lineLimit(1)
                }
                VStack(alignment: .leading, spacing: 5) {
                    ForEach(visibleItems) { item in
                        DeliveryRowLink(
                            item: item,
                            thumbnail: item.thumbnailKey.flatMap { thumbnails[$0] },
                            thumbSize: 28,
                            singleLine: true)
                    }
                }
            }
        }
    }

    private var headerTitle: String {
        if state.allDelivered {
            return state.totalCount == 1 ? "1 package delivered" : "All \(state.totalCount) delivered"
        }
        let outCount = state.outForDeliveryCount ?? state.totalCount
        if outCount > 0, outCount < state.totalCount {
            return "\(outCount) out for delivery · \(state.totalCount) today"
        }
        if outCount > 0 {
            return state.totalCount == 1
                ? "1 package out for delivery" : "\(state.totalCount) out for delivery"
        }
        return state.totalCount == 1 ? "1 package delayed" : "Delayed · \(state.totalCount) today"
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
        HStack(alignment: .center, spacing: 8) {
            DeliveryThumbnailView(
                data: thumbnail, delivered: item.delivered,
                isLogo: item.isLogoThumbnail == true, size: thumbSize)
            VStack(alignment: .leading, spacing: 0) {
                Text(item.title)
                    .font(.footnote.weight(.semibold))
                    .lineLimit(singleLine ? 1 : 2)
                if item.subtitle != nil || item.statusText != nil {
                    subtitleLine
                        .font(.caption2)
                        .lineLimit(1)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if item.delivered {
                Image(systemName: CubbyIcon.success.systemName)
                    .font(.caption)
                    .foregroundStyle(.green)
                    .accessibilityLabel("Delivered")
            } else if item.delayed == true {
                Image(systemName: CubbyIcon.overdue.systemName)
                    .font(.caption)
                    .foregroundStyle(.orange)
                    .accessibilityLabel("Delayed")
            }
        }
    }

    @ViewBuilder
    private var subtitleLine: some View {
        switch (item.subtitle, item.statusText) {
        case (let context?, let status?):
            Text(
                "\(Text("\(context) · ").foregroundStyle(.secondary))\(Text(status).foregroundStyle(item.rowStatusColor))"
            )
        case (nil, let status?):
            Text(status)
                .foregroundStyle(item.rowStatusColor)
        case (let context?, nil):
            Text(context)
                .foregroundStyle(.secondary)
        case (nil, nil):
            EmptyView()
        }
    }
}

extension DeliveryActivityAttributes.Item {
    /// The single-package header: delivered, delayed, or out for delivery.
    var statusLabel: String {
        delivered ? "Delivered" : delayed == true ? "Delayed" : "Out for delivery"
    }

    var statusSymbol: CubbyIcon {
        delivered ? .success : delayed == true ? .overdue : .shipment
    }

    var statusColor: Color {
        delivered ? .green : delayed == true ? .orange : Color("Interaction")
    }

    /// Subtle semantic emphasis for the status tail inside a multi-package row.
    var rowStatusColor: Color {
        if delivered { return .green }
        if delayed == true { return .orange }
        if outForDelivery == true { return Color("Interaction") }
        return .secondary
    }
}

struct DeliveryThumbnailView: View {
    let data: Data?
    let delivered: Bool
    var isLogo: Bool = false
    let size: CGFloat

    private var cornerRadius: CGFloat {
        size <= 22 ? size / 2 : (size <= 28 ? 6 : 8)
    }

    var body: some View {
        ZStack {
            if let data, let image = UIImage(data: data) {
                if isLogo {
                    Color.white
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFit()
                        .padding(max(2, size * 0.14))
                } else {
                    Color.secondary.opacity(0.14)
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: size, height: size)
                        .clipped()
                }
            } else {
                Color.secondary.opacity(0.14)
                Image(systemName: delivered ? CubbyIcon.success.systemName : CubbyIcon.shipment.systemName)
                    .symbolVariant(delivered ? .none : .fill)
                    .font(.system(size: size * 0.42))
                    .foregroundStyle(delivered ? Color.green : Color("Interaction"))
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.08), lineWidth: 0.5)
        )
        .accessibilityHidden(true)
    }
}
