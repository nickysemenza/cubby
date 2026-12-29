import CubbyAPISupport
import CubbyKitCore
import Foundation

/// Calendar days as integers: whole days since 1970-01-01, mirroring
/// `packages/schemas/src/values/calendar-layout/days.ts`. The layout engine and period maths work on
/// these so they never touch a time zone or a `Date` instant. Pinned with the web by
/// `packages/schemas/golden-vectors/calendar-period.json` and `calendar-layout.json`.
public typealias EpochDay = Int

/// A half-open run of days: `start` is the first day, `end` the day after the last.
public struct DayRange: Hashable, Sendable {
    public var start: EpochDay
    public var end: EpochDay

    public init(start: EpochDay, end: EpochDay) {
        self.start = start
        self.end = end
    }

    public var count: Int { max(0, end - start) }

    public func contains(_ day: EpochDay) -> Bool { day >= start && day < end }
}

public struct CivilDate: Hashable, Sendable {
    public let year: Int
    public let month: Int
    public let day: Int
}

public enum CalendarDays {
    /// `month` is 1-12. Out-of-range months and days carry, as `Date.UTC` does.
    public static func epochDay(year: Int, month: Int, day: Int) -> EpochDay {
        let monthIndex = month - 1
        let carry = Int((Double(monthIndex) / 12).rounded(.down))
        let normalizedYear = year + carry
        let normalizedMonth = monthIndex - carry * 12 + 1
        return daysFromCivil(normalizedYear, normalizedMonth, 1) + day - 1
    }

    public static func civil(_ day: EpochDay) -> CivilDate {
        // Howard Hinnant's civil_from_days.
        let z = day + 719_468
        let era = (z >= 0 ? z : z - 146_096) / 146_097
        let doe = z - era * 146_097
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100)
        let mp = (5 * doy + 2) / 153
        let dayOfMonth = doy - (153 * mp + 2) / 5 + 1
        let month = mp < 10 ? mp + 3 : mp - 9
        let year = yoe + era * 400 + (month <= 2 ? 1 : 0)
        return CivilDate(year: year, month: month, day: dayOfMonth)
    }

    private static func daysFromCivil(_ year: Int, _ month: Int, _ day: Int) -> EpochDay {
        let y = month <= 2 ? year - 1 : year
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let doy = (153 * (month > 2 ? month - 3 : month + 9) + 2) / 5 + day - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146_097 + doe - 719_468
    }

    /// Parses `YYYY-MM-DD`; nil when it is not one.
    public static func epochDay(_ plainDate: String) -> EpochDay? {
        guard plainDate.utf8.count == 10,
            plainDate.utf8.enumerated().allSatisfy({ index, byte in
                index == 4 || index == 7 ? byte == 45 : (48...57).contains(byte)
            })
        else { return nil }
        let parts = plainDate.split(separator: "-")
        guard parts.count == 3, parts[0].count == 4, let year = Int(parts[0]), let month = Int(parts[1]),
            let day = Int(parts[2])
        else { return nil }
        let result = epochDay(year: year, month: month, day: day)
        return self.plainDate(result) == plainDate ? result : nil
    }

    public static func epochDay(_ plainDate: PlainDate) -> EpochDay? { epochDay(plainDate.rawValue) }

    public static func plainDate(_ day: EpochDay) -> String {
        let civil = civil(day)
        let year = String(civil.year)
        let padded = String(repeating: "0", count: max(0, 4 - year.count)) + year
        return
            "\(padded)-\(civil.month < 10 ? "0" : "")\(civil.month)-\(civil.day < 10 ? "0" : "")\(civil.day)"
    }

    /// 0 is Sunday. 1970-01-01 was a Thursday.
    public static func weekday(_ day: EpochDay) -> Int {
        (((day + 4) % 7) + 7) % 7
    }

    /// The Sunday on or before `day`. Cubby weeks start on Sunday.
    public static func startOfWeek(_ day: EpochDay) -> EpochDay { day - weekday(day) }

    public static func startOfMonth(_ day: EpochDay) -> EpochDay {
        let civil = civil(day)
        return epochDay(year: civil.year, month: civil.month, day: 1)
    }

    /// Moves by whole months and keeps the day of month, clamped to the target month's length.
    public static func addMonths(_ day: EpochDay, _ months: Int) -> EpochDay {
        let civil = civil(day)
        let first = epochDay(year: civil.year, month: civil.month + months, day: 1)
        let target = self.civil(first)
        let length = epochDay(year: target.year, month: target.month + 1, day: 1) - first
        return first + min(civil.day, length) - 1
    }

    /// The household's today (`HouseholdDay`), as a day integer.
    public static func householdToday(_ now: Date = .now) -> EpochDay {
        epochDay(HouseholdDay.string(for: now)) ?? 0
    }

    /// The instant a day starts in the household zone, for date formatting only.
    public static func date(_ day: EpochDay) -> Date {
        HouseholdDay.date(from: plainDate(day)) ?? .now
    }
}
