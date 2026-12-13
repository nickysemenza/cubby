import SwiftUI
import WidgetKit

private let householdTimeZone = TimeZone(
    identifier: SharedConstants.householdTimeZoneIdentifier)!

/// The Home Screen "Household Pulse": Needs you, packages arriving and the caught-up sentence.
///
/// The extension has no session and never calls the server. It draws the snapshot the app last
/// stored (`HouseholdPulseSnapshotStore`), which survives quiet-hours refusals and cold night
/// snapshots, so the widget keeps its last pulse overnight instead of showing an error.
struct HouseholdPulseWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(
            kind: HouseholdPulseSnapshot.widgetKind,
            provider: HouseholdPulseProvider(timeZone: householdTimeZone)
        ) {
            entry in
            HouseholdPulseWidgetView(entry: entry)
                .containerBackground(for: .widget) { Color(uiColor: .systemBackground) }
        }
        .configurationDisplayName("Household Pulse")
        .description("What needs you, packages arriving, and whether the household is caught up.")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}

nonisolated struct HouseholdPulseEntry: TimelineEntry {
    let date: Date
    let snapshot: HouseholdPulseSnapshot?
    let thumbnails: [String: Data]
}

nonisolated struct HouseholdPulseProvider: TimelineProvider {
    let timeZone: TimeZone
    var store: HouseholdPulseSnapshotStore = .shared
    var thumbnailStore: HouseholdPulseThumbnailStore = .shared

    func placeholder(in context: Context) -> HouseholdPulseEntry {
        HouseholdPulseEntry(date: .now, snapshot: .sample, thumbnails: [:])
    }

    func getSnapshot(in context: Context, completion: @escaping @Sendable (HouseholdPulseEntry) -> Void) {
        let stored = store.load()
        completion(
            HouseholdPulseEntry(
                date: .now, snapshot: stored ?? (context.isPreview ? .sample : nil),
                thumbnails: thumbnailStore.load()))
    }

    /// Re-reads the stored snapshot only. The app reloads this timeline whenever it stores a new
    /// pulse. Scheduled entries roll deliveries forward at household midnight and update the
    /// quiet-hours sentence at its resume time.
    func getTimeline(
        in context: Context, completion: @escaping @Sendable (Timeline<HouseholdPulseEntry>) -> Void
    ) {
        let now = Date.now
        let snapshot = store.load()
        let thumbnails = thumbnailStore.load()
        var entries = [HouseholdPulseEntry(date: now, snapshot: snapshot, thumbnails: thumbnails)]
        guard let snapshot else {
            // Nothing stored yet, or the Keychain is still locked after a restart.
            completion(Timeline(entries: entries, policy: .after(now.addingTimeInterval(60 * 60))))
            return
        }
        let next = snapshot.nextReload(after: now)
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        if let midnight = calendar.dateInterval(of: .day, for: now)?.end, midnight < next {
            entries.append(HouseholdPulseEntry(date: midnight, snapshot: snapshot, thumbnails: thumbnails))
        }
        if snapshot.isQuiet(at: now) {
            entries.append(HouseholdPulseEntry(date: next, snapshot: snapshot, thumbnails: thumbnails))
        }
        completion(Timeline(entries: entries, policy: .after(next)))
    }
}

struct HouseholdPulseWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: HouseholdPulseEntry

    var body: some View {
        Group {
            if let snapshot = entry.snapshot {
                switch family {
                case .systemMedium: medium(snapshot)
                default: small(snapshot)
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
        .widgetURL(URL(string: "cubby://today"))
    }

    private func small(_ snapshot: HouseholdPulseSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            needsYou(snapshot.needsYouCount)
            Spacer(minLength: 0)
            Text(snapshot.headline(at: entry.date))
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
                Text(snapshot.headline(at: entry.date))
                    .font(.subheadline.weight(.medium))
                    .lineLimit(3)
                ForEach(snapshot.today(on: Self.day(entry.date)).ordered.prefix(2)) { item in
                    if let url = URL(string: "cubby://entity/\(item.shipmentShortcode)") {
                        Link(destination: url) { delivery(item) }
                    }
                }
                Spacer(minLength: 0)
                // display-format-ok: widget clock in device zone
                Text("Updated \(snapshot.updatedAt, format: .dateTime.hour().minute())")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        }
    }

    /// Calm when nothing needs a member; the interaction blue once something does.
    private func needsYou(_ count: Int) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(count, format: .number)
                .font(.system(.largeTitle, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(count > 0 ? Color("Interaction") : Color.secondary)
                .widgetAccentable(count > 0)
            Text("Needs you")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(count == 0 ? "Nothing needs you" : "\(count) need you")
    }

    @ViewBuilder
    private func arriving(_ count: Int) -> some View {
        if count > 0 {
            Label(count == 1 ? "1 arriving" : "\(count) arriving", systemImage: CubbyIcon.shipment.systemName)
                .font(.caption)
                .foregroundStyle(.secondary)
                .labelStyle(.titleAndIcon)
                .accessibilityLabel(count == 1 ? "1 package arriving" : "\(count) packages arriving")
        }
    }

    /// Delivery snapshots use the household's ISO day even while the device is travelling.
    private static func day(_ date: Date) -> String {
        date.formatted(Date.ISO8601FormatStyle(timeZone: householdTimeZone).year().month().day())
    }

    private func delivery(_ item: HouseholdPulseSnapshot.Delivery) -> some View {
        let subtitle = [item.displayVendorContext, item.statusDisplayLabel]
            .compactMap { $0 }.joined(separator: " · ")
        return HStack(alignment: .center, spacing: 6) {
            DeliveryThumbnailView(
                data: item.thumbnailKey.flatMap { entry.thumbnails[$0] }, delivered: item.delivered,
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

extension HouseholdPulseSnapshot {
    /// Synthetic gallery and placeholder content; never household data.
    nonisolated static let sample = HouseholdPulseSnapshot(
        caughtUpSentence: "Caught up · 2 packages arriving",
        statusTone: .ok,
        needsYouCount: 0,
        arrivingCount: 2,
        deliveries: [
            .init(
                shipmentShortcode: "SHIP-0000", purchaseShortcode: "PUR-0000",
                vendorName: "Example Store", carrier: "Carrier", etaDate: nil,
                itemSummary: "Air Filter Pack + 1 more", itemCount: 2,
                delivered: false)
        ],
        quietHoursActive: false,
        quietHoursUntil: nil,
        updatedAt: .now)
}

#Preview(as: .systemSmall) {
    HouseholdPulseWidget()
} timeline: {
    HouseholdPulseEntry(date: .now, snapshot: .sample, thumbnails: [:])
    HouseholdPulseEntry(date: .now, snapshot: nil, thumbnails: [:])
}

#Preview(as: .systemMedium) {
    HouseholdPulseWidget()
} timeline: {
    HouseholdPulseEntry(date: .now, snapshot: .sample, thumbnails: [:])
}
