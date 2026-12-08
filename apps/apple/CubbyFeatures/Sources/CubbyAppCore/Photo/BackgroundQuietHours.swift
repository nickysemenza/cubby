#if os(iOS)
    import CubbyKit
    import Foundation

    /// A background launch may arrive hours after its requested earliest date.
    package enum BackgroundQuietHours {
        package static func end(at date: Date = .now) -> Date? {
            var calendar = Calendar(identifier: .gregorian)
            calendar.timeZone = TimeZone(identifier: SharedConstants.householdTimeZoneIdentifier)!
            let hour = calendar.component(.hour, from: date)
            guard hour < SharedConstants.quietHoursEnd || hour >= SharedConstants.quietHoursStart else {
                return nil
            }
            return calendar.nextDate(
                after: date, matching: DateComponents(hour: SharedConstants.quietHoursEnd, minute: 0),
                matchingPolicy: .nextTime)
        }
    }
#endif
