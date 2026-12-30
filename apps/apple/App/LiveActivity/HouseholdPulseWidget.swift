import SwiftUI
import WidgetKit

/// The Home Screen "Household Pulse": Needs you, packages arriving and the caught-up sentence.
///
/// The extension has no session and never calls the server. It draws the snapshot the app last
/// stored (`HouseholdPulseSnapshotStore`), which survives quiet-hours refusals and cold night
/// snapshots, so the widget keeps its last pulse overnight instead of showing an error.
struct HouseholdPulseWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(
            kind: HouseholdPulseSnapshot.widgetKind,
            provider: HouseholdPulseProvider(timeZone: householdPulseTimeZone)
        ) {
            entry in
            HouseholdPulseWidgetView(entry: entry)
                .containerBackground(for: .widget) { Color(uiColor: .systemBackground) }
        }
        .configurationDisplayName("Household Pulse")
        .description("What needs you, your packages arriving, and whether the household is caught up.")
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
        HouseholdPulseContent(
            size: family == .systemMedium ? .medium : .small,
            date: entry.date, snapshot: entry.snapshot, thumbnails: entry.thumbnails
        )
        .widgetURL(URL(string: "cubby://today"))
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
                delivered: false),
            .init(
                shipmentShortcode: "SHIP-0001", purchaseShortcode: "PUR-0001",
                vendorName: "Demo Market", carrier: "Carrier", etaDate: nil,
                itemSummary: "Garden gloves", itemCount: 1,
                delivered: false),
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
