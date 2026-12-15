import CubbyAPI
import CubbyAPISupport
import Foundation

/// Calendar-day and canonical mealtime helpers for the household's configured time zone.
/// Meal planning, logging, and automatic planned-to-eaten transitions use this boundary
/// even while the device is travelling elsewhere.
public enum HouseholdDay {
    /// Generated from `HOUSEHOLD_TIMEZONE` (`packages/shared/src/client-constants.ts`).
    public static let timeZone = TimeZone(identifier: SharedConstants.householdTimeZoneIdentifier)!

    /// Default household wall-clock start time (19:00) for an unslotted meal (`mealType == nil`).
    public static let defaultUnslottedMealStartMinutes = 19 * 60

    public static func string(for date: Date) -> String {
        PlainDate(date, in: timeZone).rawValue
    }

    public static func date(from value: String) -> Date? {
        PlainDate(rawValue: value).date(in: timeZone)
    }

    /// Canonical wall-clock start time (minutes from household midnight) for a meal slot,
    /// matching `MEAL_TYPE_START_MINUTES` (`packages/schemas/src/meal-classification.ts`).
    public static func mealStartMinutes(for mealType: String?) -> Int {
        switch mealType {
        case "breakfast": 9 * 60
        case "brunch": 11 * 60
        case "lunch": 12 * 60
        case "snack": 15 * 60
        case "dinner": 19 * 60
        case "dessert": 20 * 60
        default: defaultUnslottedMealStartMinutes
        }
    }

    /// The instant at which `minutesFromMidnight` occurs on `plainDate` in `HouseholdDay.timeZone`.
    public static func dateTime(on plainDate: String, minutesFromMidnight: Int = 0) -> Date? {
        let parts = plainDate.split(separator: "-")
        guard parts.count == 3,
            let year = Int(parts[0]),
            let month = Int(parts[1]),
            let day = Int(parts[2])
        else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        var components = DateComponents()
        components.calendar = calendar
        components.timeZone = timeZone
        components.year = year
        components.month = month
        components.day = day
        components.hour = minutesFromMidnight / 60
        components.minute = minutesFromMidnight % 60
        components.second = 0
        guard let resolved = calendar.date(from: components),
            string(for: resolved) == plainDate
        else { return nil }
        return resolved
    }

    /// Canonical household mealtime instant for a meal's `(date, mealType)`.
    public static func mealTargetTime(on plainDate: String, mealType: String?) -> Date? {
        dateTime(on: plainDate, minutesFromMidnight: mealStartMinutes(for: mealType))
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

extension MealIntakeState {
    public var countsAsActual: Bool {
        self == .logged || self == .assumedEaten
    }

    public var countsAsProjected: Bool {
        self != .skipped
    }

    public var label: String {
        switch self {
        case .logged: "Eaten"
        case .assumedEaten: "Assumed eaten"
        case .planned: "Planned"
        case .skipped: "Skipped"
        case .unrecognized(let raw): raw
        }
    }
}

extension MealNutritionFood {
    public var isImported: Bool {
        switch self {
        case .ingredient(let food): food.provenance != nil
        case .manual(let food): food.provenance != nil
        case .product(let food): food.provenance != nil
        case .recipe(let food): food.provenance != nil
        case .unrecognized: false
        }
    }

    public var intakeState: MealIntakeState {
        switch self {
        case .ingredient(let f): f.intakeState
        case .manual(let f): f.intakeState
        case .product(let f): f.intakeState
        case .recipe(let f): f.intakeState
        case .unrecognized: .unrecognized("unknown")
        }
    }

    public var intakeIntent: MealIntakeIntent? {
        switch self {
        case .ingredient(let f): f.intakeIntent
        case .manual(let f): f.intakeIntent
        case .product(let f): f.intakeIntent
        case .recipe(let f): f.intakeIntent
        case .unrecognized: nil
        }
    }

    public var intakeSource: MealIntakeSource {
        switch self {
        case .ingredient(let f): f.intakeSource
        case .manual(let f): f.intakeSource
        case .product(let f): f.intakeSource
        case .recipe(let f): f.intakeSource
        case .unrecognized: .unrecognized("unknown")
        }
    }

    public var nextTransitionAt: Date? {
        switch self {
        case .ingredient(let f): f.nextTransitionAt
        case .manual(let f): f.nextTransitionAt
        case .product(let f): f.nextTransitionAt
        case .recipe(let f): f.nextTransitionAt
        case .unrecognized: nil
        }
    }

    public var countsAsActual: Bool { intakeState.countsAsActual }
    public var countsAsProjected: Bool { intakeState.countsAsProjected }
}

extension MealNutritionPerson {
    public var hasPlannedEntries: Bool {
        foods.contains { $0.intakeState == .planned }
    }

    public var hasSkippedEntries: Bool {
        foods.contains { $0.intakeState == .skipped }
    }
}

extension MealNutritionOut {
    /// Seconds until the earliest pending planned-to-eaten transition, or `nil` when settled.
    public func timeUntilNextTransition(from now: Date = .now) -> TimeInterval? {
        guard let nextTransitionAt else { return nil }
        return max(0, nextTransitionAt.timeIntervalSince(now))
    }
}

extension CubbyClient {
    public func mealPreparations(mealID: String) async throws -> GetMealPreparationsOut {
        try await native_meal_getPreparations(body: .init(mealId: mealID))
    }

    /// Override the explicit intake intent (`logged`, `planned`, or `skipped`) of one direct food entry.
    public func setMealFoodIntakeIntent(
        mealID: String,
        foodEntryID: String,
        intent: MealIntakeIntent
    ) async throws -> SetMealIntakeIntentOut {
        try await native_meal_setIntakeIntent(
            body: .food(.init(mealId: mealID, id: foodEntryID, intakeIntent: intent))
        )
    }

    /// Override the explicit intake intent (`logged`, `planned`, or `skipped`) of one recipe portion.
    public func setMealRecipePortionIntakeIntent(
        mealRecipeID: String,
        mealID: String,
        ledgerPartyID: String,
        intent: MealIntakeIntent
    ) async throws -> SetMealIntakeIntentOut {
        try await native_meal_setIntakeIntent(
            body: .recipePortion(
                .init(
                    mealRecipeId: mealRecipeID,
                    mealId: mealID,
                    ledgerPartyId: ledgerPartyID,
                    intakeIntent: intent
                )
            )
        )
    }
}
