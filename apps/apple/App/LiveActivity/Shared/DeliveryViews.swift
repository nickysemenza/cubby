import ImageIO
import SwiftUI

#if !CUBBY_CONTROL_EXTENSION
    import CubbyKit
#endif

struct CarrierBrandStyle {
    let monogram: String
    let pipLabel: String
    let background: Color
    let foreground: Color
    let border: Color

    static func style(for code: String) -> CarrierBrandStyle {
        switch code.lowercased() {
        case "ups":
            CarrierBrandStyle(
                monogram: "ups", pipLabel: "U",
                background: Color(red: 0.21, green: 0.11, blue: 0.08),
                foreground: Color(red: 1.0, green: 0.71, blue: 0.0),
                border: Color(red: 1.0, green: 0.71, blue: 0.0).opacity(0.45))
        case "usps":
            CarrierBrandStyle(
                monogram: "USPS", pipLabel: "US",
                background: Color(red: 0.11, green: 0.21, blue: 0.39),
                foreground: .white,
                border: .white.opacity(0.22))
        case "fedex":
            CarrierBrandStyle(
                monogram: "FedEx", pipLabel: "FX",
                background: Color(red: 0.30, green: 0.08, blue: 0.55),
                foreground: Color(red: 1.0, green: 0.40, blue: 0.0),
                border: Color(red: 1.0, green: 0.40, blue: 0.0).opacity(0.35))
        case "amazon":
            CarrierBrandStyle(
                monogram: "AMZ", pipLabel: "A",
                background: Color(red: 0.14, green: 0.18, blue: 0.24),
                foreground: Color(red: 1.0, green: 0.60, blue: 0.0),
                border: Color(red: 1.0, green: 0.60, blue: 0.0).opacity(0.35))
        case "dhl":
            CarrierBrandStyle(
                monogram: "DHL", pipLabel: "D",
                background: Color(red: 1.0, green: 0.80, blue: 0.0),
                foreground: Color(red: 0.83, green: 0.02, blue: 0.07),
                border: Color(red: 0.83, green: 0.02, blue: 0.07).opacity(0.3))
        case "ontrac", "lasership":
            CarrierBrandStyle(
                monogram: "OT", pipLabel: "OT",
                background: Color(red: 0.06, green: 0.24, blue: 0.44),
                foreground: Color(red: 0.40, green: 0.82, blue: 1.0),
                border: .white.opacity(0.2))
        case "gofo":
            CarrierBrandStyle(
                monogram: "GOFO", pipLabel: "G",
                background: Color(red: 0.12, green: 0.28, blue: 0.24),
                foreground: Color(red: 0.45, green: 0.94, blue: 0.72),
                border: .white.opacity(0.2))
        default:
            CarrierBrandStyle(
                monogram: String(code.prefix(3)).uppercased(),
                pipLabel: String(code.prefix(1)).uppercased(),
                background: Color.secondary.opacity(0.24),
                foreground: .primary,
                border: Color.primary.opacity(0.14))
        }
    }
}

private func deliveryMarkCornerRadius(for size: CGFloat) -> CGFloat {
    size <= 22 ? size / 2 : (size <= 28 ? 7 : 9)
}

struct CarrierBadgeView: View {
    let code: String
    let size: CGFloat

    private var cornerRadius: CGFloat {
        deliveryMarkCornerRadius(for: size)
    }

    var body: some View {
        let brand = CarrierBrandStyle.style(for: code)
        ZStack {
            brand.background
            Text(brand.monogram)
                .font(.system(size: max(7, size * (brand.monogram.count > 3 ? 0.26 : 0.34)), weight: .heavy))
                .minimumScaleFactor(0.6)
                .lineLimit(1)
                .foregroundStyle(brand.foreground)
                .padding(.horizontal, 2)
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(brand.border, lineWidth: 0.6)
        )
        .accessibilityHidden(true)
    }
}

struct CarrierPipView: View {
    let code: String
    let size: CGFloat

    private var pipStroke: Color {
        Color("Surface")
    }

    var body: some View {
        let brand = CarrierBrandStyle.style(for: code)
        Text(brand.pipLabel)
            .font(.system(size: max(6, size * 0.46), weight: .heavy))
            .minimumScaleFactor(0.6)
            .lineLimit(1)
            .foregroundStyle(brand.foreground)
            .frame(width: size, height: size)
            .background(brand.background)
            .clipShape(RoundedRectangle(cornerRadius: size * 0.3, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: size * 0.3, style: .continuous)
                    .strokeBorder(pipStroke, lineWidth: 1.2)
            )
            .accessibilityHidden(true)
    }
}

struct DeliveryThumbnailView: View {
    let data: Data?
    let delivered: Bool
    var isLogo: Bool = false
    let size: CGFloat

    private var cornerRadius: CGFloat {
        deliveryMarkCornerRadius(for: size)
    }

    var body: some View {
        ZStack {
            if let data, let source = CGImageSourceCreateWithData(data as CFData, nil),
                let image = CGImageSourceCreateImageAtIndex(source, 0, nil)
            {
                if isLogo {
                    Color(white: 0.93)
                    Image(decorative: image, scale: 1)
                        .resizable()
                        .scaledToFit()
                        .padding(max(2.5, size * 0.14))
                } else {
                    Color.secondary.opacity(0.14)
                    Image(decorative: image, scale: 1)
                        .resizable()
                        .scaledToFill()
                        .frame(width: size, height: size)
                        .clipped()
                }
            } else {
                Color.secondary.opacity(0.16)
                Image(systemName: delivered ? CubbyIcon.success.systemName : CubbyIcon.shipment.systemName)
                    .symbolVariant(delivered ? .none : .fill)
                    .font(.system(size: size * 0.44))
                    .foregroundStyle(delivered ? Color("Positive") : Color("Interaction"))
            }
        }
        .frame(width: size, height: size)
        .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                .strokeBorder(Color.primary.opacity(0.10), lineWidth: 0.5)
        )
        .accessibilityHidden(true)
    }
}

struct DeliveryRowMark: View {
    let item: DeliveryActivityAttributes.Item
    let thumbnails: [String: Data]
    let size: CGFloat

    private var cornerRadius: CGFloat {
        deliveryMarkCornerRadius(for: size)
    }

    private var cachedThumbnail: Data? {
        guard item.anonymized != true, let key = item.thumbnailKey else { return nil }
        return thumbnails[key]
    }

    /// Show a small carrier corner pip when the main mark is a product/vendor logo or household
    /// plate rather than already being a bare carrier mark.
    private var showsCarrierPip: Bool {
        guard let code = item.carrierCode, !code.isEmpty, size >= 26 else { return false }
        if item.anonymized == true { return true }
        guard cachedThumbnail != nil else { return false }
        if item.isLogoThumbnail == true {
            let lowerTitle = item.title.lowercased()
            if lowerTitle == code || lowerTitle.hasPrefix("\(code) package") {
                return false
            }
        }
        return true
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            if item.anonymized == true {
                ZStack {
                    Color("PositiveSurface")
                    Image(systemName: CubbyIcon.success.systemName)
                        .font(.system(size: size * 0.48, weight: .semibold))
                        .foregroundStyle(Color("Positive"))
                }
                .frame(width: size, height: size)
                .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                        .strokeBorder(Color("Positive").opacity(0.35), lineWidth: 0.6)
                )
            } else if let data = cachedThumbnail {
                DeliveryThumbnailView(
                    data: data, delivered: item.delivered, isLogo: item.isLogoThumbnail == true, size: size)
            } else if let code = item.carrierCode, !code.isEmpty {
                CarrierBadgeView(code: code, size: size)
            } else {
                DeliveryThumbnailView(data: nil, delivered: item.delivered, isLogo: false, size: size)
            }

            if showsCarrierPip, let code = item.carrierCode {
                CarrierPipView(code: code, size: size >= 38 ? 16 : 13)
                    .offset(x: 3, y: 3)
            }
        }
        .accessibilityHidden(true)
    }
}

struct DeliveryStatusPill: View {
    let text: String
    let tone: String?

    private var foreground: Color {
        switch tone {
        case "active": Color("Interaction")
        case "delivered": Color("Positive")
        case "delayed": Color("WarningInk")
        default: Color.secondary
        }
    }

    private var background: Color {
        switch tone {
        case "active": Color("Interaction").opacity(0.18)
        case "delivered": Color("PositiveSurface")
        case "delayed": Color("WarningSurface")
        default: Color.secondary.opacity(0.14)
        }
    }

    var body: some View {
        Text(text)
            .font(.caption2.weight(.semibold))
            .monospacedDigit()
            .foregroundStyle(foreground)
            .padding(.horizontal, 6)
            .padding(.vertical, 2)
            .background(background, in: Capsule())
            .fixedSize()
    }
}

extension DeliveryActivityAttributes.ContentState {
    private var effectiveOutForDeliveryCount: Int {
        outForDeliveryCount ?? items.filter { $0.outForDelivery == true }.count
    }

    var showingDelay: Bool {
        !allDelivered && effectiveOutForDeliveryCount == 0 && items.contains { $0.delayed == true }
    }

    var sharedPackageTitle: String? {
        guard allDelivered, let title = items.first?.title, title.hasSuffix(" package"),
            items.allSatisfy({ $0.title == title && $0.anonymized != true }),
            overflowCount == 0, totalCount > 1
        else { return nil }
        return title
    }

    var headline: String {
        if allDelivered {
            if let title = sharedPackageTitle {
                let carrier = title.dropLast(" package".count)
                return "\(totalCount) \(carrier) packages delivered"
            }
            return totalCount == 1 ? "Package delivered" : "\(totalCount) delivered today"
        }
        let out = effectiveOutForDeliveryCount
        let delivered = deliveredCount ?? items.filter(\.delivered).count
        let delayed = delayedCount ?? items.filter { $0.delayed == true }.count
        let activeBuckets = [
            out > 0 ? "\(out) out" : nil,
            delivered > 0 ? "\(delivered) delivered" : nil,
            delayed > 0 ? "\(delayed) delayed" : nil,
        ].compactMap { $0 }
        if activeBuckets.count > 1 {
            return activeBuckets.joined(separator: " · ")
        }
        if showingDelay { return "Delivery delayed" }
        return out == 1 && totalCount == 1 ? "Out for delivery" : "\(out) out for delivery"
    }

    var updatedDate: Date? {
        updatedAtEpoch.map { Date(timeIntervalSince1970: $0) }
    }

    var visibleCount: Int {
        min(items.count, 3)
    }

    var hiddenCount: Int {
        max(0, totalCount - visibleCount)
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
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(state.headline)
    }
}

struct DeliveryOverflow: View {
    let state: DeliveryActivityAttributes.ContentState
    var body: some View {
        let extra = state.hiddenCount
        if extra > 0 {
            Text("+\(extra) more").font(.caption2.weight(.medium)).monospacedDigit().foregroundStyle(
                .secondary)
        } else if let updated = state.updatedDate {
            // display-format-ok: live activity header freshness clock in device zone
            Text(updated, format: .dateTime.hour().minute())
                .font(.caption2)
                .monospacedDigit()
                .foregroundStyle(.secondary)
        } else {
            Text("Cubby").font(.caption2).foregroundStyle(.secondary)
        }
    }
}

struct DeliveryLockScreenView: View {
    let state: DeliveryActivityAttributes.ContentState
    let thumbnails: [String: Data]

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                DeliveryHeading(state: state)
                Spacer(minLength: 4)
                DeliveryOverflow(state: state).fixedSize()
            }
            DeliveryDetails(state: state, thumbnails: thumbnails)
        }
    }
}

struct DeliveryDetails: View {
    let state: DeliveryActivityAttributes.ContentState
    let thumbnails: [String: Data]

    var body: some View {
        let visible = state.items.prefix(state.visibleCount)
        VStack(alignment: .leading, spacing: 6) {
            ForEach(visible) { item in
                link(item) {
                    let isSingle = state.totalCount == 1
                    HStack(spacing: 9) {
                        DeliveryRowMark(item: item, thumbnails: thumbnails, size: isSingle ? 40 : 28)
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 6) {
                                Text(item.title)
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(.primary)
                                    .lineLimit(2)
                                Spacer(minLength: 0)
                                trailingBadge(for: item, isSingle: isSingle)
                            }
                            let secondaryLine = [
                                item.subtitle.flatMap { $0.isEmpty ? nil : $0 },
                                item.anonymized == true ? nil : item.trackingSuffix.map { "•• \($0)" },
                            ].compactMap { $0 }.joined(separator: " · ")
                            if !secondaryLine.isEmpty {
                                Text(secondaryLine)
                                    .font(.caption)
                                    .monospacedDigit()
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            if isSingle, let interval = item.liveWindowInterval {
                                DeliveryWindowProgressView(interval: interval)
                                    .padding(.top, 3)
                            } else if isSingle, let contents = item.contents {
                                Text(contents)
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                        }
                    }
                    .contentShape(Rectangle())
                    .accessibilityElement(children: .combine)
                }
            }
        }
        .font(.caption)
    }

    @ViewBuilder
    private func trailingBadge(for item: DeliveryActivityAttributes.Item, isSingle: Bool) -> some View {
        if let pill = item.statusPill, !pill.isEmpty {
            DeliveryStatusPill(text: pill, tone: item.statusTone ?? inferredTone(for: item))
                .layoutPriority(1)
        } else if !state.allDelivered, !isSingle, let status = item.statusText {
            DeliveryStatusPill(
                text: item.outForDelivery == true ? "Out today" : status,
                tone: inferredTone(for: item)
            )
            .layoutPriority(1)
        }
    }

    private func inferredTone(for item: DeliveryActivityAttributes.Item) -> String {
        if item.delivered { return "delivered" }
        if item.delayed == true { return "delayed" }
        if item.outForDelivery == true { return "active" }
        return "muted"
    }

    @ViewBuilder
    private func link(_ item: DeliveryActivityAttributes.Item, @ViewBuilder label: () -> some View)
        -> some View
    {
        if !item.destination.isEmpty, let url = URL(string: item.destination) {
            Link(destination: url, label: label)
                .buttonStyle(.plain)
                .foregroundStyle(.primary)
        } else {
            label()
        }
    }
}

struct DeliveryWindowProgressView: View {
    let interval: ClosedRange<Date>

    var body: some View {
        VStack(spacing: 2) {
            ProgressView(timerInterval: interval, countsDown: false) {
                EmptyView()
            } currentValueLabel: {
                EmptyView()
            }
            .progressViewStyle(.linear)
            .tint(Color("Interaction"))
            HStack {
                // display-format-ok: live delivery window clock in device zone
                Text(interval.lowerBound, format: .dateTime.hour().minute())
                Spacer(minLength: 4)
                // display-format-ok: live delivery window clock in device zone
                Text(interval.upperBound, format: .dateTime.hour().minute())
            }
            .font(.caption2)
            .monospacedDigit()
            .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            // display-format-ok: live delivery window clock in device zone
            "Delivery window \(interval.lowerBound.formatted(date: .omitted, time: .shortened)) to \(interval.upperBound.formatted(date: .omitted, time: .shortened))"
        )
    }
}

struct DeliveryCount: View {
    let state: DeliveryActivityAttributes.ContentState
    var body: some View {
        if state.allDelivered {
            Text("\(state.totalCount)")
                .font(.caption.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(Color("Positive"))
        } else if state.totalCount == 1, let interval = state.items.first?.liveWindowInterval {
            Text(timerInterval: interval, countsDown: true)
                .font(.caption2.weight(.semibold))
                .monospacedDigit()
                .foregroundStyle(Color("Interaction"))
                .frame(maxWidth: 46)
        } else {
            let out = state.outForDeliveryCount ?? state.totalCount
            Text(out > 0 ? "\(out) out" : "\(state.totalCount)")
                .font(.caption.weight(.semibold))
                .monospacedDigit()
        }
    }
}

struct DeliveryMark: View {
    let state: DeliveryActivityAttributes.ContentState
    let thumbnails: [String: Data]
    var body: some View {
        if !state.allDelivered, !state.showingDelay, state.totalCount == 1, let item = state.items.first {
            DeliveryRowMark(item: item, thumbnails: thumbnails, size: 20)
                .accessibilityHidden(false)
                .accessibilityLabel(state.headline)
        } else {
            let symbol: CubbyIcon = state.allDelivered ? .success : state.showingDelay ? .overdue : .shipment
            Image(systemName: symbol.systemName)
                .symbolVariant(state.allDelivered || state.showingDelay ? .none : .fill)
                .foregroundStyle(
                    state.allDelivered
                        ? Color("Positive")
                        : state.showingDelay ? Color("WarningInk") : Color("Interaction")
                )
                .accessibilityLabel(state.headline)
        }
    }
}
