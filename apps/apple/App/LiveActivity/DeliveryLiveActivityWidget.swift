import ActivityKit
import SwiftUI
import UIKit
import WidgetKit

/// One consolidated Lock Screen and Dynamic Island Live Activity for out-for-delivery shipments.
/// Reads small cached thumbnails synchronously from `HouseholdPulseThumbnailStore` so each row
/// shows the product or vendor cover without crossing ActivityKit's 4 KB payload limit.
struct DeliveryLiveActivityWidget: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: DeliveryActivityAttributes.self) { context in
            let thumbnails = HouseholdPulseThumbnailStore.shared.load()
            DeliveryLockScreenView(state: context.state, thumbnails: thumbnails)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .widgetURL(context.state.primaryDestination)
        } dynamicIsland: { context in
            let state = context.state
            let thumbnails = HouseholdPulseThumbnailStore.shared.load()
            return DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    DeliveryHeading(state: state)
                }
                DynamicIslandExpandedRegion(.trailing) {
                    DeliveryOverflow(state: state)
                }
                DynamicIslandExpandedRegion(.bottom) {
                    DeliveryDetails(state: state, thumbnails: thumbnails)
                }
            } compactLeading: {
                DeliveryMark(state: state, thumbnails: thumbnails)
            } compactTrailing: {
                DeliveryCount(state: state)
            } minimal: {
                DeliveryMark(state: state, thumbnails: thumbnails)
            }
            .widgetURL(state.primaryDestination)
        }
    }
}
