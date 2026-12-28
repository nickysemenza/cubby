import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import SwiftUI

struct DeliverySpecimen: View {
    let worstCase: Bool
    private typealias Item = DeliveryActivityAttributes.Item
    private typealias State = DeliveryActivityAttributes.ContentState

    var body: some View {
        let name =
            worstCase ? "Extra long cotton percale sheet set with matching pillowcases" : "Linen sheets"
        let active = Item(
            shipmentShortcode: "a", title: name, subtitle: "By 4 PM", statusText: "Out for delivery",
            delivered: false,
            outForDelivery: true, thumbnailKey: "photo", destination: "")
        let delayed = Item(
            shipmentShortcode: "b", title: "Coffee filters", subtitle: "UPS", statusText: "Delayed",
            delivered: false, outForDelivery: false, delayed: true, thumbnailKey: "logo",
            isLogoThumbnail: true, destination: "")
        let arrived = Item(
            shipmentShortcode: "c", title: "Tea towels", subtitle: "USPS", statusText: "Delivered",
            delivered: true, outForDelivery: false, thumbnailKey: nil, destination: "")
        let due = Item(
            shipmentShortcode: "d", title: "Soap", subtitle: nil, statusText: "In transit",
            delivered: false, outForDelivery: false, thumbnailKey: nil, destination: "")
        let pair = ["4821", "7360"].map {
            Item(
                shipmentShortcode: $0, title: "USPS package", trackingSuffix: $0, subtitle: nil,
                delivered: true, thumbnailKey: nil, destination: "")
        }
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            sample("Same carrier", pair)
            sample(
                "No tracking details",
                pair.map { row in
                    var copy = row
                    copy.trackingSuffix = nil
                    return copy
                })
            sample("Delivered", [arrived])
            sample(
                "Named packages",
                [
                    arrived,
                    Item(
                        shipmentShortcode: "e", title: name, subtitle: nil,
                        delivered: true, thumbnailKey: nil, destination: ""),
                ])
            sample("Out for delivery", [active])
            sample("Delayed", [delayed])
            sample("Mixed", [active, delayed, arrived])
            sample("Overflow", [active, delayed, due], total: 6)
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

    private func sample(_ title: String, _ items: [Item], total: Int? = nil) -> some View {
        let state = State(
            items: items, totalCount: total ?? items.count,
            outForDeliveryCount: items.filter { $0.outForDelivery == true }.count,
            allDelivered: items.allSatisfy(\.delivered))
        let thumbnails = Self.thumbnails
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(title).font(.caption.bold())
            ActivitySpecimenFrame {
                DeliveryLockScreenView(state: state, thumbnails: thumbnails)
            } expanded: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    HStack {
                        DeliveryHeading(state: state)
                        Spacer()
                        DeliveryOverflow(state: state)
                    }
                    DeliveryDetails(state: state, thumbnails: thumbnails)
                }
            } mark: {
                DeliveryMark(state: state, thumbnails: thumbnails)
            } trailing: {
                DeliveryCount(state: state)
            }
        }
    }
}
