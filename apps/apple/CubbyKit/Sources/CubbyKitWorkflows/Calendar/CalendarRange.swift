import CubbyAPI
import CubbyAPISupport
import CubbyKitCore
import Foundation

// MARK: - Client

extension CubbyClient {
    /// One window of the household calendar. `rollForwardTo` is the household's today when the
    /// window contains it: late open Tasks and unpaid planned Expenses then bucket on that day,
    /// keeping their true dates (`calendar.range`). Day buckets and totals come only from here.
    /// `orders` narrows purchases, expenses and shipments; the server decides whose each one is.
    public func calendarRange(
        _ window: DayRange, kinds: [CalendarSourceKind]? = nil, rollForwardTo: EpochDay? = nil,
        calendarsExclude: [String]? = nil, includeTimed: Bool? = nil, includeRecurring: Bool? = nil,
        orders: OrderScope = .everyone
    ) async throws -> CalendarRangeOut {
        var input = CalendarWindowInput(
            startDate: PlainDate(rawValue: CalendarDays.plainDate(window.start)),
            endDateExclusive: PlainDate(rawValue: CalendarDays.plainDate(window.end)),
            kinds: kinds, calendarsExclude: calendarsExclude, includeTimed: includeTimed,
            includeRecurring: includeRecurring,
            rollForwardTo: rollForwardTo.map { PlainDate(rawValue: CalendarDays.plainDate($0)) })
        input.orders = .init(rawValue: orders.rawValue)
        return try await native_calendar_range(body: input)
    }

    public func listGoogleCalendars() async throws -> GoogleCalendarList {
        let result = try await native_calendar_listGoogleCalendars()
        var seen: Set<String> = []
        let sources = result.connections
            .flatMap(\.sources)
            .filter { seen.insert($0.id).inserted }
        let own = result.connections.filter(\.canManage).flatMap(\.sources).map(\.id)
        return GoogleCalendarList(sources: sources, ownSourceIDs: Set(own))
    }

    /// Explicit refresh bypasses the age check but still uses Google's incremental sync.
    public func syncGoogle(force: Bool = false, staleAfterMinutes: Int = 5) async throws
        -> (changed: Bool, error: String?)
    {
        let calendars = try await listGoogleCalendars()
        return try await syncGoogle(calendars, force: force, staleAfterMinutes: staleAfterMinutes)
    }

    /// Syncs only calendars on the viewer's own Google connections: the server refuses to sync
    /// another member's account, so their calendars refresh on their own schedule.
    func syncGoogle(
        _ calendars: GoogleCalendarList, force: Bool, staleAfterMinutes: Int
    ) async throws -> (changed: Bool, error: String?) {
        let cutoff = Date.now.addingTimeInterval(-Double(staleAfterMinutes) * 60)
        let sources = calendars.sources.filter { calendar in
            guard calendars.ownSourceIDs.contains(calendar.id), calendar.enabled,
                !calendar.isCubbySubscription,
                calendar.unavailableAt == nil, calendar.sync?.syncing != true
            else { return false }
            let latest = max(
                calendar.sync?.lastSuccessAt ?? .distantPast, calendar.sync?.lastAttemptAt ?? .distantPast)
            return force || latest <= cutoff
        }
        guard !sources.isEmpty else { return (false, nil) }
        let result = try await native_calendar_syncGoogle(body: .init(sourceIds: sources.map(\.id)))
        let changed = result.results.contains { $0.eventsUpserted > 0 || $0.eventsDeleted > 0 }
        let failed = result.results.first { $0.status != .ok }
        return (changed, failed.map { $0.errorMessage ?? "A Google Calendar could not be refreshed." })
    }
}

/// Every Google calendar the viewer can see, and which of them are on the viewer's own
/// connections (the only ones the viewer may sync or edit).
public struct GoogleCalendarList: Hashable, Sendable {
    public let sources: [GoogleCalendarSource]
    public let ownSourceIDs: Set<String>

    /// What a calendar read depends on: which sources show, their metadata, and when each last imported.
    var readSignature: [String: String] {
        Dictionary(
            uniqueKeysWithValues: sources.map { source in
                (
                    source.id,
                    [
                        source.enabled ? "1" : "0",
                        source.name,
                        source.color,
                        source.memberId ?? "",
                        source.unavailableAt.map { "\($0.timeIntervalSince1970)" } ?? "",
                        source.sync?.lastSuccessAt.map { "\($0.timeIntervalSince1970)" } ?? "",
                    ].joined(separator: "|")
                )
            })
    }
}

// MARK: - Items

/// The calendar's item kinds, spelled as `CalendarItem.kind` (the `CalendarKindSpec` keys).
public enum CalendarEntryKind: String, CaseIterable, Codable, Hashable, Sendable {
    case project, task, planting, meal, shipment, outing, expense, purchase, event

    public var entity: EntityKey? {
        switch self {
        case .project: .project
        case .task: .task
        case .planting: .planting
        case .meal: .meal
        case .shipment: .shipment
        case .outing: .outing
        case .expense: .expense
        case .purchase: .purchase
        case .event: nil
        }
    }

    /// The `kinds` filter value that reads this kind. Expenses and purchases are one source.
    public var source: CalendarSourceKind {
        switch self {
        case .project: .project
        case .task: .task
        case .planting: .planting
        case .meal: .meal
        case .shipment: .shipment
        case .outing: .outing
        case .expense, .purchase: .spending
        case .event: .event
        }
    }

    public var spec: CalendarKindSpec? { CalendarKindSpec.byKind[rawValue] }
}

/// A meal's slot in the day, from its declared meal type.
public enum CalendarMealSlot: Hashable, Sendable {
    case breakfast, brunch, lunch, dinner, snack, dessert, other
    /// No meal type: it may or may not be the day's dinner.
    case unslotted
}

public struct CalendarEventSourceBadge: Identifiable, Hashable, Sendable {
    public let id: String
    public let name: String
    public let hexColor: String
    public let memberId: String?

    public init(id: String, name: String, hexColor: String, memberId: String? = nil) {
        self.id = id
        self.name = name
        self.hexColor = hexColor
        self.memberId = memberId
    }
}

/// One calendar item, flattened for drawing. `key` is the occurrence identity the server uses in
/// `days[day].itemIds` (`calendarItemKey`); `recordID` is the record it opens.
public struct CalendarEntry: Identifiable, Hashable, Sendable {
    public let key: String
    public let kind: CalendarEntryKind
    public let recordID: String?
    public let title: String
    /// A synthetic entry's one meta line; a wire item's words are on its `card`.
    private let detail: String?
    public let start: EpochDay
    public let end: EpochDay
    /// Signed money for expenses and purchases; refunds are negative.
    public let amount: Double?
    public let mealSlot: CalendarMealSlot?
    /// A done Task, a finished milestone.
    public let isDone: Bool
    /// A planned (not yet paid) Expense.
    public let isPlanned: Bool
    public let isETA: Bool
    public let isAllDay: Bool
    public let isRecurring: Bool
    public let startAt: Date?
    public let endAt: Date?
    public let timeZone: String?
    public let location: String?
    public let htmlLink: URL?
    public let eventCalendars: [CalendarEventSourceBadge]
    /// The last day a Task or planned Expense is still on time; nil for anything never late.
    private let dueDay: EpochDay?
    /// The wire item this entry was read from; nil for a synthetic entry.
    private let source: CalendarRangeOutItemsItem?

    public var id: String { key }
    public var record: (key: EntityKey, id: String)? {
        guard let entity = kind.entity, let recordID else { return nil }
        return (entity, recordID)
    }
    public var isMultiDay: Bool { end - start > 1 }

    /// Days past due on `today`, or nil when not late (`calendarItemLateDays`).
    public func lateDays(today: EpochDay) -> Int? {
        guard let dueDay else { return nil }
        let late = today - dueDay
        return late > 0 ? late : nil
    }

    public func facts(today: EpochDay) -> CalendarKindSpec.Facts {
        CalendarKindSpec.Facts(
            planned: isPlanned ? (start < today ? .overdue : .planned) : nil, eta: isETA,
            cost: kind == .expense || kind == .purchase ? amount : nil)
    }

    public func event(today: EpochDay) -> CalendarKindSpec.Event? {
        kind.spec?.event(facts(today: today))
    }

    /// The record as a three-line card in the server's words. A synthetic entry reads its own
    /// detail and amount.
    public var card: CalendarCard {
        if let source { return CalendarCard.make(source) }
        if kind == .event {
            return CalendarCard.event(
                allDay: isAllDay, recurring: isRecurring, startAt: startAt, endAt: endAt,
                location: location, calendars: eventCalendars.map(\.name))
        }
        var card = CalendarCard()
        card.context = detail
        if let amount { card.money = .init(text: ValueFormat.currency(amount), tone: .standard, symbol: nil) }
        return card
    }

    /// Nil for a variant this build does not know.
    public init?(_ item: CalendarRangeOutItemsItem) {
        func day(_ date: PlainDate) -> EpochDay { CalendarDays.epochDay(date) ?? 0 }
        switch item {
        case .meal(let meal):
            let type = FieldEnvelope(meal.source.fields.mealType)?.effectiveValue?.stringValue
            let slot: CalendarMealSlot =
                switch type {
                case "breakfast": .breakfast
                case "brunch": .brunch
                case "lunch": .lunch
                case "dinner": .dinner
                case "snack": .snack
                case "dessert": .dessert
                case nil: .unslotted
                default: .other
                }
            self.init(
                source: item, key: "meal:\(meal.id)", kind: .meal, recordID: meal.id, title: meal.title,
                start: day(meal.startDate), end: day(meal.endDateExclusive),
                mealSlot: slot)
        case .task(let task):
            let done = task.status == .done
            let end = day(task.endDateExclusive)
            self.init(
                source: item, key: "task:\(task.id)", kind: .task, recordID: task.id, title: task.title,
                start: day(task.startDate), end: end,
                isDone: done, dueDay: done ? nil : end - 1)
        case .expense(let expense):
            let start = day(expense.startDate)
            self.init(
                source: item, key: "expense:\(expense.id)", kind: .expense, recordID: expense.id,
                title: expense.title, start: start,
                end: day(expense.endDateExclusive), amount: expense.cost, isPlanned: expense.future,
                dueDay: expense.future ? start : nil)
        case .purchase(let purchase):
            self.init(
                source: item,
                key: "purchase:\(purchase.id):\(purchase.occurrence.rawValue):\(purchase.startDate.rawValue)",
                kind: .purchase, recordID: purchase.id, title: purchase.title,
                start: day(purchase.startDate), end: day(purchase.endDateExclusive),
                amount: purchase.ledgerAmount)
        case .project(let project):
            self.init(
                source: item, key: "project:\(project.id)", kind: .project, recordID: project.id,
                title: project.title, start: day(project.startDate),
                end: day(project.endDateExclusive), isDone: project.status == .done)
        case .planting(let planting):
            self.init(
                source: item, key: "planting:\(planting.id):\(planting.milestone.rawValue)", kind: .planting,
                recordID: planting.id, title: planting.title,
                start: day(planting.startDate), end: day(planting.endDateExclusive),
                isDone: planting.milestone == .finished)
        case .shipment(let shipment):
            self.init(
                source: item, key: "shipment:\(shipment.id)", kind: .shipment, recordID: shipment.id,
                title: shipment.title,
                start: day(shipment.startDate), end: day(shipment.endDateExclusive),
                isETA: shipment.stage == .eta)
        case .outing(let outing):
            self.init(
                source: item, key: "outing:\(outing.id)", kind: .outing, recordID: outing.id,
                title: outing.title,
                start: day(outing.startDate), end: day(outing.endDateExclusive))
        case .event(let event):
            self.init(
                source: item, key: "event:\(event.id)", kind: .event, title: event.title,
                start: day(event.startDate), end: day(event.endDateExclusive),
                isAllDay: event.allDay, isRecurring: event.recurring, startAt: event.startAt,
                endAt: event.endAt, timeZone: event.timeZone, location: event.location,
                htmlLink: event.htmlLink.flatMap(URL.init(string:)),
                eventCalendars: event.calendars.map {
                    CalendarEventSourceBadge(
                        id: $0.id, name: $0.name, hexColor: $0.color, memberId: $0.memberId)
                })
        case .unrecognized:
            return nil
        }
    }

    /// A synthetic or adapted item; the parsing initializer above is the production path.
    public init(
        source: CalendarRangeOutItemsItem? = nil,
        key: String, kind: CalendarEntryKind, recordID: String? = nil, title: String, detail: String? = nil,
        start: EpochDay, end: EpochDay, amount: Double? = nil, mealSlot: CalendarMealSlot? = nil,
        isDone: Bool = false, isPlanned: Bool = false, isETA: Bool = false, dueDay: EpochDay? = nil,
        isAllDay: Bool = true, isRecurring: Bool = false, startAt: Date? = nil, endAt: Date? = nil,
        timeZone: String? = nil, location: String? = nil, htmlLink: URL? = nil,
        eventCalendars: [CalendarEventSourceBadge] = []
    ) {
        self.key = key
        self.kind = kind
        self.recordID = recordID
        self.title = title
        self.detail = detail.flatMap { $0.isEmpty ? nil : $0 }
        self.start = start
        self.end = max(end, start + 1)
        self.amount = amount
        self.mealSlot = mealSlot
        self.isDone = isDone
        self.isPlanned = isPlanned
        self.isETA = isETA
        self.isAllDay = isAllDay
        self.isRecurring = isRecurring
        self.startAt = startAt
        self.endAt = endAt
        self.timeZone = timeZone
        self.location = location.flatMap { $0.isEmpty ? nil : $0 }
        self.htmlLink = htmlLink?.scheme == "https" ? htmlLink : nil
        self.eventCalendars = eventCalendars
        self.dueDay = dueDay
        self.source = source
    }
}

// MARK: - Day summaries and totals

/// One day's server summary (`CalendarDaySummary`), keyed by day integer.
public struct CalendarDay: Hashable, Sendable {
    public let actualSpend: Double
    public let plannedSpend: Double
    public let mealKcal: MeasureEstimate?
    public let taskCount: Int
    public let openTaskCount: Int
    public let mealCount: Int
    public let dinnerCount: Int
    public let unslottedMealCount: Int
    /// Occurrence keys of every item on the day, in the server's order.
    public let itemKeys: [String]

    public init(
        actualSpend: Double = 0, plannedSpend: Double = 0, mealKcal: MeasureEstimate? = nil,
        taskCount: Int = 0,
        openTaskCount: Int = 0, mealCount: Int = 0, dinnerCount: Int = 0, unslottedMealCount: Int = 0,
        itemKeys: [String] = []
    ) {
        self.actualSpend = actualSpend
        self.plannedSpend = plannedSpend
        self.mealKcal = mealKcal
        self.taskCount = taskCount
        self.openTaskCount = openTaskCount
        self.mealCount = mealCount
        self.dinnerCount = dinnerCount
        self.unslottedMealCount = unslottedMealCount
        self.itemKeys = itemKeys
    }

    init(_ summary: CalendarDaySummary) {
        self.init(
            actualSpend: summary.actualSpend, plannedSpend: summary.plannedSpend, mealKcal: summary.mealKcal,
            taskCount: summary.taskCount, openTaskCount: summary.openTaskCount, mealCount: summary.mealCount,
            dinnerCount: summary.dinnerCount, unslottedMealCount: summary.unslottedMealCount,
            itemKeys: summary.itemIds)
    }

    public static let empty = CalendarDay()
}

/// Totals over any run of days (a week's gutter, a dragged range, a month), mirroring
/// `sumCalendarDays`: the server sends no week summary; clients sum the day summaries they hold.
public struct CalendarTotals: Hashable, Sendable {
    public var dayCount = 0
    public var taskCount = 0
    public var openTaskCount = 0
    public var mealCount = 0
    /// Days with at least one dinner: the x in "Dinners x/7".
    public var dinnerDays = 0
    public var unslottedMealCount = 0
    public var actualSpend: Double = 0
    public var plannedSpend: Double = 0

    public init() {}

    /// Sums in whole cents, as the web does, so a run of days never drifts by a fraction of a cent.
    public static func sum(_ days: [CalendarDay]) -> CalendarTotals {
        var total = CalendarTotals()
        var actualCents = 0
        var plannedCents = 0
        for day in days {
            actualCents += Int((day.actualSpend * 100).rounded())
            plannedCents += Int((day.plannedSpend * 100).rounded())
            total.taskCount += day.taskCount
            total.openTaskCount += day.openTaskCount
            total.mealCount += day.mealCount
            total.dinnerDays += day.dinnerCount > 0 ? 1 : 0
            total.unslottedMealCount += day.unslottedMealCount
        }
        total.dayCount = days.count
        total.actualSpend = Double(actualCents) / 100
        total.plannedSpend = Double(plannedCents) / 100
        return total
    }
}

/// What a selected run of days says about itself, mirroring web `calendarRangeTotals`:
/// `golden-vectors/calendar-range-totals.json` holds both to the same figures and words.
///
/// Meals count on days up to today, since a planned meal is not logged yet. A multi-day task
/// contributes to every day it covers, so summing completed tasks would count it more than once;
/// days that show one are counted instead.
public struct CalendarRangeTotals: Hashable, Sendable {
    public let dayCount: Int
    public let actualSpend: Double
    public let plannedSpend: Double
    public let loggedMealCount: Int
    public let completedTaskDays: Int

    public init(_ days: [CalendarDay], from start: EpochDay, today: EpochDay) {
        let all = CalendarTotals.sum(days)
        dayCount = days.count
        actualSpend = all.actualSpend
        plannedSpend = all.plannedSpend
        loggedMealCount = CalendarTotals.sum(Array(days.prefix(max(0, today - start + 1)))).mealCount
        completedTaskDays = days.count { $0.taskCount > $0.openTaskCount }
    }

    /// The totals in words, without the day count: "$20 spent", "1 meal logged".
    public var facts: [String] {
        typealias Copy = SharedCopy.CalendarRange
        var facts: [String] = []
        if actualSpend != 0 { facts.append(Copy.spent(amount: ValueFormat.currency(actualSpend))) }
        if plannedSpend != 0 { facts.append(Copy.planned(amount: ValueFormat.currency(plannedSpend))) }
        facts.append(Copy.mealsLogged(meals: Self.counted(loggedMealCount, "meal")))
        facts.append(
            completedTaskDays > 0
                ? Copy.completedTasks(days: Self.counted(completedTaskDays, "day"))
                : Copy.noCompletedTasks)
        return facts
    }

    public var summary: String {
        ([Self.counted(dayCount, "day")] + facts).joined(separator: " · ")
    }

    private static func counted(_ count: Int, _ noun: String) -> String {
        "\(ValueFormat.count(count)) \(noun)\(count == 1 ? "" : "s")"
    }
}

/// A planting's time in the ground, drawn as a season bar where no milestone falls.
public struct CalendarSeason: Identifiable, Hashable, Sendable {
    public let id: String
    public let title: String
    public let locationName: String?
    public let start: EpochDay
    public let end: EpochDay
    public let openEnded: Bool
}

/// One read window, decoded: items by occurrence key, summaries by day.
public struct CalendarWindow: Hashable, Sendable {
    public let range: DayRange
    public let entries: [String: CalendarEntry]
    public let days: [EpochDay: CalendarDay]
    public let seasons: [CalendarSeason]
    /// The day late items were rolled onto, their keys, and how many were left out.
    public let rolledDay: EpochDay?
    public let rolledKeys: Set<String>
    public let rolledOverflow: Int

    public init(
        range: DayRange, entries: [CalendarEntry], days: [EpochDay: CalendarDay],
        seasons: [CalendarSeason] = [],
        rolledDay: EpochDay? = nil, rolledKeys: Set<String> = [], rolledOverflow: Int = 0
    ) {
        self.range = range
        self.entries = Dictionary(entries.map { ($0.key, $0) }, uniquingKeysWith: { first, _ in first })
        self.days = days
        self.seasons = seasons
        self.rolledDay = rolledDay
        self.rolledKeys = rolledKeys
        self.rolledOverflow = rolledOverflow
    }

    public init(range: DayRange, response: CalendarRangeOut) {
        var days: [EpochDay: CalendarDay] = [:]
        for (date, summary) in response.days {
            if let day = CalendarDays.epochDay(date) { days[day] = CalendarDay(summary) }
        }
        self.init(
            range: range, entries: response.items.compactMap(CalendarEntry.init), days: days,
            seasons: (response.plantingSeasons ?? []).compactMap { season in
                guard let start = CalendarDays.epochDay(season.startDate),
                    let end = CalendarDays.epochDay(season.endDateExclusive)
                else { return nil }
                return CalendarSeason(
                    id: season.id, title: season.title, locationName: season.locationName, start: start,
                    end: end, openEnded: season.openEnded)
            },
            rolledDay: response.rollForward.flatMap { CalendarDays.epochDay($0.date) },
            rolledKeys: Set(response.rollForward?.itemIds ?? []),
            rolledOverflow: response.rollForward?.overflowCount ?? 0)
    }

    public func day(_ day: EpochDay) -> CalendarDay { days[day] ?? .empty }

    /// The day's items in the server's order, keeping only `visible` ones.
    public func entries(on day: EpochDay, where visible: (CalendarEntry) -> Bool = { _ in true })
        -> [CalendarEntry]
    {
        self.day(day).itemKeys.compactMap { entries[$0] }.filter(visible)
    }

    /// Tasks done on a run of days, keeping only `visible` ones. One that covers several days counts
    /// once, where summing the days' own counts would repeat it.
    public func completedTaskCount(
        _ range: DayRange, where visible: (CalendarEntry) -> Bool = { _ in true }
    ) -> Int {
        Set(
            (range.start..<range.end).flatMap { day in
                entries(on: day) { $0.kind == .task && $0.isDone && visible($0) }.map(\.key)
            }
        ).count
    }

    public func totals(_ range: DayRange) -> CalendarTotals {
        CalendarTotals.sum((range.start..<range.end).map { day($0) })
    }

    public func rangeTotals(_ range: DayRange, today: EpochDay) -> CalendarRangeTotals {
        CalendarRangeTotals((range.start..<range.end).map { day($0) }, from: range.start, today: today)
    }

    /// Narrowed to records a list filter matched (`listAllIDs`); day counts stay the server's.
    public func keeping(recordIDs: Set<String>, of kind: CalendarEntryKind) -> CalendarWindow {
        CalendarWindow(
            range: range,
            entries: entries.values.filter { $0.kind != kind || $0.recordID.map(recordIDs.contains) == true },
            days: days.mapValues { day in
                CalendarDay(
                    actualSpend: day.actualSpend, plannedSpend: day.plannedSpend, mealKcal: day.mealKcal,
                    taskCount: day.taskCount, openTaskCount: day.openTaskCount, mealCount: day.mealCount,
                    dinnerCount: day.dinnerCount, unslottedMealCount: day.unslottedMealCount,
                    itemKeys: day.itemKeys.filter { key in
                        guard let entry = entries[key] else { return false }
                        return entry.kind != kind || entry.recordID.map(recordIDs.contains) == true
                    })
            },
            seasons: seasons, rolledDay: rolledDay, rolledKeys: rolledKeys, rolledOverflow: rolledOverflow)
    }
}
