import ActivityKit
import SwiftUI
import WidgetKit

struct DeviceWorkWidget<Attributes: DeviceWorkActivityAttributes>: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: Attributes.self) { context in
            let state = context.attributes.presentation(for: context.state)
            state.lockScreen
                .padding().widgetURL(state.url)
        } dynamicIsland: { context in
            let state = context.attributes.presentation(for: context.state)
            return
                DynamicIsland {
                    DynamicIslandExpandedRegion(.leading) {
                        state.heading
                    }
                    DynamicIslandExpandedRegion(.trailing) {
                        state.trailing
                    }
                    DynamicIslandExpandedRegion(.bottom) {
                        state.details
                    }
                } compactLeading: {
                    state.mark
                } compactTrailing: {
                    state.compact
                } minimal: {
                    state.mark
                }
                .widgetURL(state.url)
        }
    }
}

@main
struct CubbyLiveActivityBundle: WidgetBundle {
    var body: some Widget {
        DeviceWorkWidget<PhotoRunActivityAttributes>()
        DeviceWorkWidget<CookActivityAttributes>()
        DeviceWorkWidget<CountActivityAttributes>()
        DeliveryLiveActivityWidget()
        HouseholdPulseWidget()
        CaptureControl()
    }
}
