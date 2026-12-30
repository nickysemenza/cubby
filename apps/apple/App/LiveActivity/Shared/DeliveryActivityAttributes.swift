import Foundation

/// One consolidated Live Activity for all shipments the carrier has out for delivery.
///
/// Keeping every out-for-delivery parcel inside one Activity avoids filling iOS's per-app
/// Activity limit and lets the Lock Screen show product thumbnails and item details side by
/// side. Thumbnail JPEG bytes live in `HouseholdPulseThumbnailStore` (shared Keychain group)
/// rather than here, keeping the ActivityKit payload well below its 4 KB ceiling.
nonisolated struct DeliveryActivityAttributes: Codable {
    nonisolated struct Item: Codable, Hashable, Sendable, Identifiable {
        let shipmentShortcode: String
        /// Leading item summary when known, otherwise vendor or shipment name.
        let title: String
        var trackingSuffix: String? = nil
        /// Secondary context: vendor, status, scan city, or delay reason.
        let subtitle: String?
        /// Short status phrase ("Out for delivery", "In transit", "Label created", "Due Jan 16").
        /// Optional so an Activity started by an earlier build still decodes (its status sits in `subtitle`).
        var statusText: String? = nil
        /// Compact right-hand pill ("by 7:50 PM", "12:12 PM", "Mon, Jan 4", "Receive 1").
        var statusPill: String? = nil
        /// Semantic pill tone: "active", "delivered", "delayed", or "muted".
        var statusTone: String? = nil
        /// Normalized carrier slug ("ups", "usps", "fedex", "amazon", "dhl", etc.) for bundled marks & corner pips.
        var carrierCode: String? = nil
        let delivered: Bool
        /// The carrier has this package out for delivery today. Optional for earlier Activities.
        var outForDelivery: Bool? = nil
        /// The carrier reported a delay. Optional so an Activity started by an earlier build
        /// still decodes.
        var delayed: Bool? = nil
        /// True when this row is an anonymized delivery for another household member.
        var anonymized: Bool? = nil
        /// The box's own items when its Shipment names several ("In this box: …").
        var contents: String? = nil
        /// Unix epoch seconds for the start of a same-day delivery window (ActivityKit default JSONDecoder safe).
        var windowStartEpoch: Double? = nil
        /// Unix epoch seconds for the end of a same-day delivery window (strictly after `windowStartEpoch`).
        var windowEndEpoch: Double? = nil
        /// Key in `HouseholdPulseThumbnailStore` combining shipment shortcode and cover URL
        /// revision; changes on cover add/replace/remove so ActivityKit always redraws.
        let thumbnailKey: String?
        /// True when `thumbnailKey` points to a vendor/carrier logo rather than a product photo so
        /// the widget draws it `scaledToFit` on a light plate with padding.
        var isLogoThumbnail: Bool? = nil
        /// A `cubby://` link built by the app, which owns the URL scheme.
        let destination: String

        var id: String { shipmentShortcode }

        var liveWindowInterval: ClosedRange<Date>? {
            guard !delivered, delayed != true,
                let startEpoch = windowStartEpoch,
                let endEpoch = windowEndEpoch,
                startEpoch < endEpoch
            else { return nil }
            return Date(timeIntervalSince1970: startEpoch)...Date(timeIntervalSince1970: endEpoch)
        }
    }

    nonisolated struct ContentState: Codable, Hashable, Sendable {
        /// Up to three visible packages arriving today, ordered by urgency.
        let items: [Item]
        /// The member's packages arriving today (or delivered today), including those not listed.
        let totalCount: Int
        /// Count currently out for delivery today. Optional so earlier Activities still decode.
        var outForDeliveryCount: Int? = nil
        /// Count delivered today (including anonymized household deliveries).
        var deliveredCount: Int? = nil
        /// Count delayed today.
        var delayedCount: Int? = nil
        let allDelivered: Bool
        /// Unix epoch seconds of the latest sync for the header freshness stamp.
        var updatedAtEpoch: Double? = nil

        var overflowCount: Int { max(0, totalCount - items.count) }

        var primaryDestination: URL? {
            if items.count == 1, overflowCount == 0, !items[0].destination.isEmpty {
                return URL(string: items[0].destination)
            }
            return URL(string: "cubby://today")
        }

        /// Ending removes the Dynamic Island immediately; keep "Delivered" briefly on the Lock Screen.
        func dismissalDate(at now: Date) -> Date { now.addingTimeInterval(15 * 60) }
    }

    let sessionID: String
}
