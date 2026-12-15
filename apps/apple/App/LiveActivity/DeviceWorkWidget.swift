import ActivityKit
import SwiftUI
import WidgetKit

struct DeviceWorkWidget<Attributes: DeviceWorkActivityAttributes>: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: Attributes.self) { context in
            let state = context.attributes.presentation(for: context.state)
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label(state.title, systemImage: state.systemName).font(.headline)
                    Spacer()
                    if let start = state.timerStart {
                        Text(start, style: .timer).font(.headline).monospacedDigit()
                            .multilineTextAlignment(.trailing)
                    }
                }
                HStack {
                    Text(state.detail)
                    Spacer()
                    if let progress = state.progress {
                        Text(progress, format: .percent.precision(.fractionLength(0)))
                            .monospacedDigit()
                    }
                }
                .font(.caption)
                .foregroundStyle(.secondary)
                if let progress = state.progress { ProgressView(value: progress) }
            }
            .padding()
            .widgetURL(state.url)
        } dynamicIsland: { context in
            let state = context.attributes.presentation(for: context.state)
            return
                DynamicIsland {
                    DynamicIslandExpandedRegion(.leading) {
                        Label(state.title, systemImage: state.systemName).font(.headline)
                    }
                    DynamicIslandExpandedRegion(.trailing) {
                        if let start = state.timerStart {
                            Text(start, style: .timer).monospacedDigit()
                        } else if let progress = state.progress {
                            Text(progress, format: .percent.precision(.fractionLength(0)))
                        }
                    }
                    DynamicIslandExpandedRegion(.bottom) {
                        VStack(alignment: .leading) {
                            Text(state.detail).font(.caption)
                            if let progress = state.progress { ProgressView(value: progress) }
                        }
                    }
                } compactLeading: {
                    Image(systemName: state.systemName)
                        .accessibilityLabel(state.title)
                } compactTrailing: {
                    if let start = state.timerStart {
                        Text(start, style: .timer).monospacedDigit().frame(maxWidth: 52)
                    } else if let progress = state.progress {
                        Text(progress, format: .percent.precision(.fractionLength(0)))
                    } else if state.isRunning {
                        ProgressView()
                    }
                } minimal: {
                    Image(systemName: state.systemName)
                        .accessibilityLabel(state.title)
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
