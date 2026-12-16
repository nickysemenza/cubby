/// The calendar's periods and their windows, mirroring
/// `packages/schemas/src/values/calendar-layout/period.ts` (pinned by `calendar-period.json`).
import CubbyKitCore

public enum CalendarViewPeriod: String, CaseIterable, Codable, Hashable, Sendable {
    case week
    case fortnight
    case fourWeeks = "4-weeks"
    case month
    case quarter
    case halfYear = "half-year"
    case year
    case schedule

    /// The longest window one calendar range read accepts: a leap year.
    public static let maxRangeDays = 366

    /// Weeks a period covers when it is week-aligned.
    public var weeks: Int? {
        switch self {
        case .week: 1
        case .fortnight: 2
        case .fourWeeks: 4
        default: nil
        }
    }

    /// Months a look-back period covers. Quarter and half-year end at the anchor month.
    public var months: Int? {
        switch self {
        case .quarter: 3
        case .halfYear: 6
        case .year: 12
        default: nil
        }
    }

    /// The segmented control's short label.
    public var shortLabel: String {
        switch self {
        case .week: "Week"
        case .fortnight: "2W"
        case .fourWeeks: "4W"
        case .month: "Month"
        case .quarter: "Quarter"
        case .halfYear: "6M"
        case .year: "Year"
        case .schedule: "Schedule"
        }
    }

    public var title: String {
        switch self {
        case .week: "Week"
        case .fortnight: "2 weeks"
        case .fourWeeks: "4 weeks"
        case .month: "Month"
        case .quarter: "Quarter"
        case .halfYear: "6 months"
        case .year: "Year"
        case .schedule: "Schedule"
        }
    }
}

/// `active` is the period itself. `visible` is the window to read: the active range, widened only
/// for Month, whose grid paints the whole weeks the month touches. Every end is exclusive.
public struct CalendarPeriodRange: Hashable, Sendable {
    public let activeStart: EpochDay
    public let activeEnd: EpochDay
    public let visibleStart: EpochDay
    public let visibleEnd: EpochDay

    public var active: DayRange { DayRange(start: activeStart, end: activeEnd) }
    public var visible: DayRange { DayRange(start: visibleStart, end: visibleEnd) }
}

public enum CalendarPeriodMath {
    /// - Week, fortnight and 4 weeks start on the anchor's Sunday and plan ahead.
    /// - Month and Schedule are the anchor's calendar month.
    /// - Quarter and half-year look back: they END with the anchor's month.
    /// - Year is the anchor's calendar year.
    public static func range(anchor: EpochDay, period: CalendarViewPeriod) -> CalendarPeriodRange {
        func same(_ start: EpochDay, _ end: EpochDay) -> CalendarPeriodRange {
            CalendarPeriodRange(activeStart: start, activeEnd: end, visibleStart: start, visibleEnd: end)
        }
        let monthStart = CalendarDays.startOfMonth(anchor)
        if period == .year {
            let year = CalendarDays.civil(anchor).year
            return same(
                CalendarDays.epochDay(year: year, month: 1, day: 1),
                CalendarDays.epochDay(year: year + 1, month: 1, day: 1))
        }
        if let months = period.months {
            return same(
                CalendarDays.addMonths(monthStart, 1 - months), CalendarDays.addMonths(monthStart, 1))
        }
        if let weeks = period.weeks {
            let start = CalendarDays.startOfWeek(anchor)
            return same(start, start + weeks * 7)
        }
        let monthEnd = CalendarDays.addMonths(monthStart, 1)
        if period == .schedule { return same(monthStart, monthEnd) }
        // Only the weeks the month touches: four to six rows, never a padding week.
        return CalendarPeriodRange(
            activeStart: monthStart, activeEnd: monthEnd,
            visibleStart: CalendarDays.startOfWeek(monthStart),
            visibleEnd: CalendarDays.startOfWeek(monthEnd - 1) + 7)
    }

    /// The anchor one period earlier (`-1`) or later (`1`). Week-aligned periods and months keep
    /// the anchor's weekday or day of month; look-back periods and Year land on the first of the
    /// month, a whole span away.
    public static func shift(anchor: EpochDay, period: CalendarViewPeriod, by direction: Int) -> EpochDay {
        if let months = period.months {
            let base =
                period == .year
                ? range(anchor: anchor, period: period).activeStart : CalendarDays.startOfMonth(anchor)
            return CalendarDays.addMonths(base, direction * months)
        }
        if let weeks = period.weeks { return anchor + direction * weeks * 7 }
        return CalendarDays.addMonths(anchor, direction)
    }
}
