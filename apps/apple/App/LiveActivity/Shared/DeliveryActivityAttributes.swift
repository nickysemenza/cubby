#if os(iOS)
    import ActivityKit
    import Foundation

    /// One consolidated Live Activity for all shipments the carrier has out for delivery.
    ///
    /// Keeping every out-for-delivery parcel inside one Activity avoids filling iOS's per-app
    /// Activity limit and lets the Lock Screen show product thumbnails and item details side by
    /// side. Thumbnail JPEG bytes live in `HouseholdPulseThumbnailStore` (shared Keychain group)
    /// rather than here, keeping the ActivityKit payload well below its 4 KB ceiling.
    nonisolated struct DeliveryActivityAttributes: ActivityAttributes {
        nonisolated struct Item: Codable, Hashable, Sendable, Identifiable {
            let shipmentShortcode: String
            /// Leading item summary when known, otherwise vendor or shipment name.
            let title: String
            /// Secondary context before the status word: vendor, delivery window, or carrier.
            let subtitle: String?
            /// Short status phrase ("Out for delivery", "In transit", "Label created", "Due Jan 16").
            /// Optional so an Activity started by an earlier build still decodes (its status sits in `subtitle`).
            var statusText: String? = nil
            let delivered: Bool
            /// The carrier has this package out for delivery today. Optional for earlier Activities.
            var outForDelivery: Bool? = nil
            /// The carrier reported a delay. Optional so an Activity started by an earlier build
            /// still decodes.
            var delayed: Bool? = nil
            /// The box's own items when its Shipment names several ("In this box: …").
            var contents: String? = nil
            /// Key in `HouseholdPulseThumbnailStore` combining shipment shortcode and cover URL
            /// revision; changes on cover add/replace/remove so ActivityKit always redraws.
            let thumbnailKey: String?
            /// True when `thumbnailKey` points to a carrier logo rather than a product photo so
            /// the widget draws it `scaledToFit` on a light plate with padding.
            var isLogoThumbnail: Bool? = nil
            /// A `cubby://` link built by the app, which owns the URL scheme.
            let destination: String

            var id: String { shipmentShortcode }
            var hasThumbnail: Bool { thumbnailKey != nil }
        }

        nonisolated struct ContentState: Codable, Hashable, Sendable {
            /// Up to three visible packages arriving today, ordered by urgency.
            let items: [Item]
            /// Total packages arriving today (or delivered today) across the household.
            let totalCount: Int
            /// Count currently out for delivery today. Optional so earlier Activities still decode.
            var outForDeliveryCount: Int? = nil
            let allDelivered: Bool

            var overflowCount: Int { max(0, totalCount - items.count) }

            var primaryDestination: URL? {
                if items.count == 1, overflowCount == 0 {
                    return URL(string: items[0].destination)
                }
                return URL(string: "cubby://today")
            }

            /// Ending removes the Dynamic Island immediately; keep "Delivered" briefly on the Lock Screen.
            func dismissalDate(at now: Date) -> Date { now.addingTimeInterval(15 * 60) }
        }

        let sessionID: String
    }
#endif
