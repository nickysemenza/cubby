import CubbyKitCore
import Foundation

/// How well a photo's clock time fits a recorded meal slot, from the shared meal slots
/// (`MEAL_SLOTS`, generated as `MealSlotPresentation`). The suggestion scorer and the meal
/// planner both read it, so they never disagree about what counts as dinner.
public enum PhotoMealTiming {
    /// A photo this close to a slot's hours still belongs to it when nothing fits better: a late
    /// lunch, dinner that ran on.
    public static let nearMinutes = 90
    /// Photos before this hour belong to the evening before.
    public static let dayStartHour = 4

    private static let dayEndMinute = (24 + dayStartHour) * 60

    /// Minutes since midnight in `calendar`'s time zone.
    public static func minute(of date: Date, calendar: Calendar) -> Int {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
    }

    /// 0 inside the slot's hours, the minutes outside them up to `nearMinutes`, else `nil`. A
    /// meal with no slot could be any time that day, so it is always near and never exact.
    /// Past-midnight photos pass minutes over 24 hours, measured from the evening's day.
    public static func gap(fromMinute minute: Int, toSlot slot: String?) -> Int? {
        guard let slot else { return nearMinutes }
        let gaps = hours(of: slot).map { hours in
            if minute < hours.lowerBound { return hours.lowerBound - minute }
            return max(0, minute - hours.upperBound + 1)
        }
        guard let gap = gaps.min(), gap <= nearMinutes else { return nil }
        return gap
    }

    /// The hours a slot covers: from the previous slot's logging cutoff to its own. The slot
    /// used for late logging also covers the end of the day.
    static func hours(of slot: String) -> [Range<Int>] {
        let slots = MealSlotPresentation.all
        guard let index = slots.firstIndex(where: { $0.id == slot }) else { return [] }
        let start = index == 0 ? dayStartHour : slots[index - 1].logBeforeHour ?? 24
        var hours = [start * 60..<(slots[index].logBeforeHour.map { $0 * 60 } ?? dayEndMinute)]
        if slot == MealSlotPresentation.defaultForLogging(hour: 23),
            let evening = slots.last(where: { $0.logBeforeHour != nil })?.logBeforeHour
        {
            hours.append(evening * 60..<dayEndMinute)
        }
        return hours
    }
}
