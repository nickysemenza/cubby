import ImageIO
import SwiftUI

#if !CUBBY_CONTROL_EXTENSION
    import CubbyKit
#endif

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
            if let data, let source = CGImageSourceCreateWithData(data as CFData, nil),
                let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
            {
                if isLogo {
                    Color.white
                    Image(decorative: image, scale: 1)
                        .resizable()
                        .scaledToFit()
                        .padding(max(2, size * 0.14))
                } else {
                    Color.secondary.opacity(0.14)
                    Image(decorative: image, scale: 1)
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

extension DeliveryActivityAttributes.ContentState {
    var showingDelay: Bool {
        !allDelivered && outForDeliveryCount == 0 && items.contains { $0.delayed == true }
    }
    var sharedPackageTitle: String? {
        guard allDelivered, let title = items.first?.title, title.hasSuffix(" package"),
            items.allSatisfy({ $0.title == title }), overflowCount == 0, totalCount > 1
        else { return nil }
        return title
    }
    var headline: String {
        if allDelivered {
            if let title = sharedPackageTitle {
                return "\(totalCount) \(title)s delivered"
            }
            return totalCount == 1 ? "Package delivered" : "\(totalCount) packages delivered"
        }
        if showingDelay { return "Delivery delayed" }
        let count = outForDeliveryCount ?? totalCount
        return count == 1 && totalCount == 1 ? "Out for delivery" : "\(count) out for delivery"
    }

    func visibleCount(_ size: DynamicTypeSize) -> Int {
        min(items.count, size.isAccessibilitySize ? 1 : size >= .xLarge ? 2 : 3)
    }
}

struct DeliveryHeading: View {
    let state: DeliveryActivityAttributes.ContentState
    var body: some View {
        HStack(spacing: 6) {
            DeliveryMark(state: state, thumbnails: [:])
            ViewThatFits(in: .horizontal) {
                Text(state.headline).fixedSize()
                Text(state.allDelivered ? "Delivered" : state.showingDelay ? "Delayed" : "Out for delivery")
                    .minimumScaleFactor(0.8)
            }.font(.subheadline.weight(.semibold)).lineLimit(1)
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(state.headline)
    }
}

struct DeliveryOverflow: View {
    @Environment(\.dynamicTypeSize) private var size
    let state: DeliveryActivityAttributes.ContentState
    var body: some View {
        let extra = state.totalCount - state.visibleCount(size)
        if extra > 0 {
            Text(size.isAccessibilitySize ? "+\(extra)" : "+\(extra) more").dynamicTypeSize(
                ...DynamicTypeSize.accessibility1
            ).font(.caption).monospacedDigit().foregroundStyle(.secondary)
        }
    }
}

struct DeliveryLockScreenView: View {
    @Environment(\.dynamicTypeSize) private var size
    let state: DeliveryActivityAttributes.ContentState
    let thumbnails: [String: Data]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                DeliveryHeading(state: state)
                Spacer(minLength: 4)
                if state.totalCount > state.visibleCount(size) {
                    DeliveryOverflow(state: state).fixedSize()
                } else if size <= .large {
                    Text("Cubby").font(.caption).foregroundStyle(.secondary)
                }
            }
            DeliveryDetails(state: state, thumbnails: thumbnails)
        }
    }
}

struct DeliveryDetails: View {
    @Environment(\.dynamicTypeSize) private var size
    let state: DeliveryActivityAttributes.ContentState
    let thumbnails: [String: Data]

    var body: some View {
        let visible = state.items.prefix(state.visibleCount(size))
        ViewThatFits(in: .horizontal) {
            if state.allDelivered && visible.count > 1
                && visible.allSatisfy({ $0.trackingSuffix == nil || state.sharedPackageTitle != nil })
            {
                HStack(spacing: 10) {
                    ForEach(visible) { item in
                        if item.id != visible.first?.id {
                            Divider().frame(height: 14)
                        }
                        link(item) {
                            HStack(spacing: 5) {
                                photo(item, size: 22)
                                if let suffix = item.trackingSuffix {
                                    Text("Tracking •• \(suffix)").monospacedDigit()
                                        .accessibilityLabel("\(item.title) ending in \(suffix)")
                                } else if state.sharedPackageTitle != nil,
                                    let index = visible.firstIndex(of: item)
                                {
                                    Text("Package \(index + 1)")
                                } else {
                                    Text(item.title)
                                }
                            }
                        }
                    }
                }
                .font(.footnote.weight(.medium)).fixedSize()
            }
            VStack(alignment: .leading, spacing: 5) {
                ForEach(visible) { item in
                    link(item) {
                        HStack(spacing: 8) {
                            photo(item, size: state.totalCount == 1 ? 40 : 26)
                            VStack(alignment: .leading, spacing: 1) {
                                HStack(spacing: 6) {
                                    Text(item.title).font(.footnote.weight(.semibold))
                                    Spacer(minLength: 0)
                                    if let suffix = item.trackingSuffix {
                                        Text("•• \(suffix)").monospacedDigit().foregroundStyle(.secondary)
                                            .fixedSize()
                                    }
                                    if !state.allDelivered, state.totalCount > 1,
                                        let status = item.statusText,
                                        item.outForDelivery != true
                                            || state.outForDeliveryCount != state.totalCount
                                    {
                                        Text(item.outForDelivery == true ? "Out today" : status)
                                            .foregroundStyle(item.delayed == true ? Color.orange : .secondary)
                                            .layoutPriority(1)
                                    }
                                }
                                if let subtitle = item.subtitle,
                                    !size.isAccessibilitySize || state.totalCount == 1
                                {
                                    Text(subtitle).foregroundStyle(.secondary)
                                }
                                if state.totalCount == 1, !size.isAccessibilitySize,
                                    let contents = item.contents
                                {
                                    Text(contents).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .contentShape(Rectangle())
                    }
                }
            }
            .font(.caption).lineLimit(1).dynamicTypeSize(...DynamicTypeSize.accessibility2)
        }
    }

    @ViewBuilder
    private func link(_ item: DeliveryActivityAttributes.Item, @ViewBuilder label: () -> some View)
        -> some View
    {
        if !item.destination.isEmpty, let url = URL(string: item.destination) {
            Link(destination: url, label: label)
        } else {
            label()
        }
    }

    @ViewBuilder
    private func photo(_ item: DeliveryActivityAttributes.Item, size: CGFloat) -> some View {
        if let key = item.thumbnailKey, let data = thumbnails[key] {
            DeliveryThumbnailView(
                data: data, delivered: item.delivered, isLogo: item.isLogoThumbnail == true, size: size)
        }
    }
}

struct DeliveryCount: View {
    let state: DeliveryActivityAttributes.ContentState
    var body: some View {
        Text("\(state.totalCount)").dynamicTypeSize(...DynamicTypeSize.xxxLarge).font(
            .caption.weight(.semibold)
        ).monospacedDigit()
    }
}

struct DeliveryMark: View {
    let state: DeliveryActivityAttributes.ContentState
    let thumbnails: [String: Data]
    var body: some View {
        if !state.allDelivered, !state.showingDelay, state.totalCount == 1, let item = state.items.first,
            let key = item.thumbnailKey, let data = thumbnails[key]
        {
            DeliveryThumbnailView(
                data: data, delivered: false, isLogo: item.isLogoThumbnail == true, size: 20
            )
            .accessibilityHidden(false).accessibilityLabel(state.headline)
        } else {
            let symbol: CubbyIcon = state.allDelivered ? .success : state.showingDelay ? .overdue : .shipment
            Image(systemName: symbol.systemName)
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .symbolVariant(state.allDelivered || state.showingDelay ? .none : .fill)
                .foregroundStyle(
                    state.allDelivered ? Color.green : state.showingDelay ? .orange : Color("Interaction")
                )
                .accessibilityLabel(state.headline)
        }
    }
}
