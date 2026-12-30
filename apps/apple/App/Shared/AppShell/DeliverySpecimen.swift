import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import SwiftUI

struct DeliverySpecimen: View {
    let worstCase: Bool
    private typealias Item = DeliveryActivityAttributes.Item
    private typealias State = DeliveryActivityAttributes.ContentState

    var body: some View {
        let now = Date.now
        let windowStart = now.addingTimeInterval(-90 * 60).timeIntervalSince1970
        let windowEnd = now.addingTimeInterval(30 * 60).timeIntervalSince1970
        let name =
            worstCase ? "Extra long cotton percale sheet set with matching pillowcases" : "Linen sheets"
        let active = Item(
            shipmentShortcode: "a", title: name, subtitle: "USPS · Out for delivery · San Francisco",
            statusText: "Out for delivery", statusPill: "by 7:50 PM", statusTone: "active",
            carrierCode: "usps", delivered: false, outForDelivery: true,
            windowStartEpoch: windowStart, windowEndEpoch: windowEnd,
            thumbnailKey: "photo", destination: "cubby://entity/shipment/SHIP-DEMO1")
        let household = Item(
            shipmentShortcode: "household-1", title: "Package for Alex",
            subtitle: "Delivered · UPS", statusText: "Delivered", statusPill: "12:12 PM",
            statusTone: "delivered", carrierCode: "ups", delivered: true, outForDelivery: false,
            delayed: false, anonymized: true, thumbnailKey: nil, destination: "cubby://today")
        let delayed = Item(
            shipmentShortcode: "b", title: "Coffee filters", subtitle: "Roaster · Weather delay",
            statusText: "Delayed", statusPill: "Mon, Jan 4", statusTone: "delayed",
            carrierCode: "ups", delivered: false, outForDelivery: false, delayed: true,
            thumbnailKey: "logo", isLogoThumbnail: true, destination: "cubby://entity/shipment/SHIP-DEMO2")
        let arrived = Item(
            shipmentShortcode: "c", title: "Tea towels", subtitle: "Delivered 12:18 PM",
            statusText: "Delivered", statusPill: "Receive 2", statusTone: "delivered",
            carrierCode: "usps", delivered: true, outForDelivery: false,
            thumbnailKey: nil, destination: "")
        let due = Item(
            shipmentShortcode: "d", title: "Soap", subtitle: "FedEx · In transit",
            statusText: "In transit", statusPill: "In transit", statusTone: "muted",
            carrierCode: "fedex", delivered: false, outForDelivery: false,
            thumbnailKey: nil, destination: "")
        let pair = ["4821", "7360"].map {
            Item(
                shipmentShortcode: $0, title: "USPS package", trackingSuffix: $0,
                subtitle: "Delivered", statusText: "Delivered", statusPill: "Delivered",
                statusTone: "delivered", carrierCode: "usps", delivered: true,
                thumbnailKey: nil, destination: "")
        }
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            sample("Crisp Ledger · Mixed today", [active, household, delayed], now: now)
            sample("Single with live window", [active], now: now)
            sample("Delivered + household", [arrived, household], now: now)
            sample("Same carrier", pair, now: now)
            sample("Delayed", [delayed], now: now)
            sample("Overflow", [active, delayed, due], total: 6, now: now)
        }
        .allowsHitTesting(false)
    }

    private static let thumbnails = [
        "photo": KitchenSinkFixtures.samplePhotoOlive, "logo": KitchenSinkFixtures.logoMarkImage,
    ].compactMapValues { image in
        #if os(macOS)
            NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:])
        #else
            UIImage(cgImage: image).pngData()
        #endif
    }

    private func sample(_ title: String, _ items: [Item], total: Int? = nil, now: Date) -> some View {
        let state = State(
            items: items,
            totalCount: total ?? items.count,
            outForDeliveryCount: items.filter { $0.outForDelivery == true }.count,
            deliveredCount: items.filter(\.delivered).count,
            delayedCount: items.filter { $0.delayed == true }.count,
            allDelivered: items.allSatisfy(\.delivered),
            updatedAtEpoch: floor(now.timeIntervalSince1970))
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(title).font(.caption.bold())
            ActivitySpecimenFrame {
                DeliveryLockScreenView(state: state, thumbnails: Self.thumbnails)
            } expanded: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    HStack {
                        DeliveryHeading(state: state)
                        Spacer()
                        DeliveryOverflow(state: state)
                    }
                    DeliveryDetails(state: state, thumbnails: Self.thumbnails)
                }
            } mark: {
                DeliveryMark(state: state, thumbnails: Self.thumbnails)
            } trailing: {
                DeliveryCount(state: state)
            }
        }
    }
}
