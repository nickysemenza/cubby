import SwiftUI
import WidgetKit

#if !CUBBY_CONTROL_EXTENSION
    import CubbyKit
#endif

let householdPulseTimeZone = TimeZone(
    identifier: SharedConstants.householdTimeZoneIdentifier)!

struct HouseholdPulseContent: View {
    enum Size {
        case small
        case medium
    }

    let size: Size
    let date: Date
    let snapshot: HouseholdPulseSnapshot?
    let thumbnails: [String: Data]
    var linksEnabled = true

    var body: some View {
        Group {
            if let snapshot {
                switch size {
                case .small: small(snapshot)
                case .medium: medium(snapshot)
                }
            } else {
                VStack(alignment: .leading, spacing: 6) {
                    Image(systemName: CubbyIcon.house.systemName)
                        .font(.title3)
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    Spacer(minLength: 0)
                    Text("Open Cubby to see your household pulse.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            }
        }
    }

    private func small(_ snapshot: HouseholdPulseSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            needsYou(snapshot.needsYouCount)
            Spacer(minLength: 0)
            Text(snapshot.headline(at: date))
                .font(.footnote.weight(.medium))
                .lineLimit(3)
                .minimumScaleFactor(0.85)
            arriving(snapshot.arrivingCount)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
    }

    private func medium(_ snapshot: HouseholdPulseSnapshot) -> some View {
        HStack(alignment: .top, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                needsYou(snapshot.needsYouCount)
                Spacer(minLength: 0)
                arriving(snapshot.arrivingCount)
            }
            .frame(maxHeight: .infinity, alignment: .leading)
            VStack(alignment: .leading, spacing: 6) {
                Text(snapshot.headline(at: date))
                    .font(.subheadline.weight(.medium))
                    .lineLimit(3)
                ForEach(snapshot.today(on: Self.day(date)).ordered.prefix(2)) { item in
                    if !linksEnabled {
                        delivery(item)
                    } else if let url = URL(string: "cubby://entity/\(item.shipmentShortcode)") {
                        Link(destination: url) { delivery(item) }
                    }
                }
                Spacer(minLength: 0)
                // display-format-ok: widget clock in device zone
                Text("Updated \(snapshot.updatedAt, format: .dateTime.hour().minute())")
                    .font(.caption2)
                    .monospacedDigit()
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }

    /// Calm when nothing needs a member; persimmon Signal attention colour once something does.
    private func needsYou(_ count: Int) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(count, format: .number)
                .font(.system(.largeTitle, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(count > 0 ? Color("Signal") : Color.secondary)
                .widgetAccentable(count > 0)
            Text("Needs you")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            count == 0 ? "Nothing needs you" : (count == 1 ? "1 item needs you" : "\(count) need you"))
    }

    @ViewBuilder
    private func arriving(_ count: Int) -> some View {
        if count > 0 {
            Label("\(count) arriving", systemImage: CubbyIcon.shipment.systemName)
                .font(.caption)
                .foregroundStyle(.secondary)
                .labelStyle(.titleAndIcon)
                .accessibilityLabel(count == 1 ? "1 package arriving" : "\(count) packages arriving")
        }
    }

    /// Delivery snapshots use the household's ISO day even while the device is travelling.
    private static func day(_ date: Date) -> String {
        date.formatted(Date.ISO8601FormatStyle(timeZone: householdPulseTimeZone).year().month().day())
    }

    private func delivery(_ item: HouseholdPulseSnapshot.Delivery) -> some View {
        let subtitle = [item.displayVendorContext, item.statusDisplayLabel]
            .compactMap { $0 }.joined(separator: " · ")
        return HStack(alignment: .center, spacing: 6) {
            DeliveryThumbnailView(
                data: item.thumbnailKey.flatMap { thumbnails[$0] }, delivered: item.delivered,
                isLogo: item.thumbnailIsLogo, size: 24)
            VStack(alignment: .leading, spacing: 0) {
                Text(item.displayTitle)
                    .font(.caption.weight(.medium))
                    .lineLimit(1)
                if !subtitle.isEmpty {
                    Text(subtitle)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

func captureControlLabel() -> Label<Text, Image> {
    Label("Camera", systemImage: CubbyIcon.scan.systemName)
}
