import CubbyAPISupport
import Foundation

/// Calendar-day helpers for the household's configured time zone. Meal planning and logging use
/// this boundary even while the device is travelling elsewhere.
public enum HouseholdDay {
    /// Generated from `HOUSEHOLD_TIMEZONE` (`packages/shared/src/client-constants.ts`).
    public static let timeZone = TimeZone(identifier: SharedConstants.householdTimeZoneIdentifier)!

    public static func string(for date: Date) -> String {
        PlainDate(date, in: timeZone).rawValue
    }

    public static func date(from value: String) -> Date? {
        PlainDate(rawValue: value).date(in: timeZone)
    }

    public static func isFuture(_ value: String, relativeTo now: Date = .now) -> Bool {
        guard let candidate = Self.date(from: value),
            let today = Self.date(from: Self.string(for: now))
        else { return false }
        return candidate > today
    }
}

/// Reads a meal's effective civil day and supplies the default summary mode before an override.
public struct MealSummaryDay: Sendable {
    public let value: String?

    public init(raw: JSONValue) {
        let day = raw.recordValue("date")?.stringValue
        value = day.flatMap { HouseholdDay.date(from: $0) == nil ? nil : $0 }
    }

    public func isAhead(now: Date = .now) -> Bool {
        guard let value else { return true }
        return value >= HouseholdDay.string(for: now)
    }
}
