import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import CubbyKit
import SwiftUI

enum PulseSpecimens {
    static let entries: [DesignSystemCatalogEntry] = [
        .rendered(
            "householdPulseSmall", layer: .widgets, title: "Household Pulse · Small",
            files: [
                "App/LiveActivity/Shared/PulseViews.swift", "App/LiveActivity/HouseholdPulseWidget.swift",
            ],
            summary: "Small Home Screen widget with loaded, empty, quiet, and needs attention states."
        ) { HouseholdPulseSpecimen(size: .small, worstCase: $0.worstCase) },
        .rendered(
            "householdPulseMedium", layer: .widgets, title: "Household Pulse · Medium",
            files: [
                "App/LiveActivity/Shared/PulseViews.swift", "App/LiveActivity/HouseholdPulseWidget.swift",
            ],
            summary: "Medium Home Screen widget with the delivery list and update time."
        ) { HouseholdPulseSpecimen(size: .medium, worstCase: $0.worstCase) },
        .rendered(
            "captureControl", layer: .widgets, title: "Capture Control",
            files: ["App/LiveActivity/Shared/PulseViews.swift", "App/LiveActivity/CaptureControl.swift"],
            summary: "Camera label for the Control Center shortcut."
        ) { _ in
            captureControlLabel()
                .labelStyle(.titleAndIcon)
        },
    ]
}

private struct HouseholdPulseSpecimen: View {
    let size: HouseholdPulseContent.Size
    let worstCase: Bool

    // A fixed display date keeps quiet hours and delivery status stable in the catalog.
    private let date = Date(timeIntervalSince1970: 1_767_259_800)

    var body: some View {
        let loaded = HouseholdPulseSnapshot(
            caughtUpSentence: "Caught up · 2 packages arriving", statusTone: .ok,
            needsYouCount: 0, arrivingCount: 2,
            deliveries: [
                .init(
                    shipmentShortcode: "SHIP-0001", purchaseShortcode: nil, vendorName: "Example Store",
                    carrier: "Example Carrier", etaDate: nil,
                    itemSummary: worstCase
                        ? "Extra long cotton percale sheet set with matching pillowcases" : "Linen sheets",
                    delivered: false),
                .init(
                    shipmentShortcode: "SHIP-0002", purchaseShortcode: nil, vendorName: "Sample Supply",
                    carrier: "Example Carrier", etaDate: nil, itemSummary: "Coffee filters", delivered: false),
            ],
            quietHoursActive: false, quietHoursUntil: nil, updatedAt: date)
        var quiet = loaded
        quiet.statusTone = .quiet
        quiet.quietHoursActive = true
        quiet.quietHoursUntil = date.addingTimeInterval(60 * 60)
        var needsAttention = loaded
        needsAttention.statusTone = .warn
        needsAttention.needsYouCount = 3
        needsAttention.caughtUpSentence = "3 items need you · 2 packages arriving"

        return VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
            sample("Loaded", loaded)
            sample("Empty", nil)
            sample("Quiet", quiet)
            sample("Needs attention", needsAttention)
        }
    }

    private var background: Color {
        #if os(macOS)
            Color(nsColor: .windowBackgroundColor)
        #else
            Color(uiColor: .systemBackground)
        #endif
    }

    private func sample(_ title: String, _ snapshot: HouseholdPulseSnapshot?) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text(title).font(.caption.bold())
            HouseholdPulseContent(
                size: size, date: date, snapshot: snapshot, thumbnails: [:], linksEnabled: false
            )
            .padding(CubbyTokens.Space.lg)
            .frame(maxWidth: size == .small ? 158 : 338)
            .frame(height: 158)
            // token-ok: matches system Widget container corner radius
            .background(background, in: RoundedRectangle(cornerRadius: 22))
        }
    }
}
