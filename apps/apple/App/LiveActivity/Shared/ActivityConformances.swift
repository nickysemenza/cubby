#if os(iOS)
    import ActivityKit

    nonisolated protocol DeviceWorkActivityAttributes: ActivityAttributes {
        func presentation(for state: ContentState) -> DeviceWorkPresentation
    }

    extension DeliveryActivityAttributes: ActivityAttributes {}
    extension PhotoRunActivityAttributes: DeviceWorkActivityAttributes {}
    extension CookActivityAttributes: DeviceWorkActivityAttributes {}
    extension CountActivityAttributes: DeviceWorkActivityAttributes {}
#endif
