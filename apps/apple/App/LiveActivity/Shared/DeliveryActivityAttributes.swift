#if os(iOS)
    import ActivityKit
    import Foundation

    /// One shipment the carrier has out for delivery, from the household pulse. The app starts it
    /// when the pulse reports `outForDelivery` and ends it once the shipment is delivered or no
    /// longer out; it is never used for background work, and it never writes.
    nonisolated struct DeliveryActivityAttributes: ActivityAttributes {
        nonisolated struct ContentState: Codable, Hashable {
            let statusLabel: String
            let etaLabel: String?
            let hasEmail: Bool
            let hasShop: Bool
            let hasCharge: Bool
            let delivered: Bool

            /// `Email ✓ · Shop ✓ · Charge ✓`, naming only the records that confirm the order.
            var convergenceLine: String? {
                let ticks = [(hasEmail, "Email"), (hasShop, "Shop"), (hasCharge, "Charge")]
                    .filter(\.0).map { "\($0.1) ✓" }
                return ticks.isEmpty ? nil : ticks.joined(separator: " · ")
            }

            /// Ending removes the Dynamic Island immediately; keep "Delivered" briefly on the Lock Screen.
            func dismissalDate(at now: Date) -> Date { now.addingTimeInterval(15 * 60) }
        }

        let shipmentShortcode: String
        let purchaseShortcode: String?
        let vendorName: String
        let carrier: String?
        /// A `cubby://` link built by the app, which owns the URL scheme.
        let destination: String
    }

    extension DeliveryActivityAttributes: DeviceWorkActivityAttributes {
        nonisolated func presentation(for state: ContentState) -> DeviceWorkPresentation {
            .init(
                title: vendorName,
                detail: [state.statusLabel, carrier, state.etaLabel, state.convergenceLine]
                    .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · "),
                symbol: state.delivered ? "checkmark.circle" : "shippingbox",
                progress: nil,
                isRunning: !state.delivered,
                url: URL(string: destination))
        }
    }
#endif
