import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// The phone and readable-width Today reading order: Needs you, tasks, the day's schedule, the
/// last 30 days' trends, meals, nutrition, views, then Work (All work and Problems). The audit feed
/// stays in Work › All changes there; only the Mac dashboard shows recent changes inline.
enum TodaySection: String, CaseIterable, Identifiable {
    case needsYou = "Needs you"
    case tasks = "Next up"
    case events = "Today’s schedule"
    case trends = "Last 30 days"
    case meals = "Tonight’s meals"
    case nutrition = "Nutrition today"
    case browse = "Browse records"
    case changes = "Recent changes"
    case views = "Your views"
    case work = "Work"

    var id: Self { self }
}

/// Any creatable entity launched from Today's + menu, Browse records rows, or empty sections.
struct TodayCreation: Identifiable, Hashable {
    let key: EntityKey
    var id: String { key.rawValue }
    var rawValue: String { key.rawValue }

    static let task = Self(key: .task)
    static let meal = Self(key: .meal)

    /// Every native-creatable entity in manifest order, excluding Task and Meal which lead the menu.
    static var additionalCreatable: [EntityDescriptor] {
        EntityCatalog.all.filter {
            $0.key != .task && $0.key != .meal && $0.key.nativeActions.contains(.create)
        }
    }
}

/// Screen state for Today. Each section owns its request, activity, and error so completed data
/// appears immediately and a refresh failure never blanks the last useful value.
@MainActor
@Observable
final class TodayModel {
    let tasks = RetainedLoad<EntityReportOut>(context: "today.tasks")
    let events = RetainedLoad<[CalendarEntry]>(context: "today.events")
    let meals = RetainedLoad<[EntityRow]>(context: "today.meals")

    /// Runs the briefing rows' commands (a task's Done) on the shared report-command path; a
    /// finished command reloads the briefing.
    let taskCommands: ReportSlotModel

    private let client: CubbyClient
    private var eventsDay: EpochDay?

    init(client: CubbyClient) {
        self.client = client
        taskCommands = ReportSlotModel(slot: .taskBriefing, id: "", service: client)
        taskCommands.reload = { [weak self] in await self?.refreshTasks() }
    }

    /// Starts all sections together, while each publishes at its own completion point.
    func refresh() async {
        async let tasks: Void = refreshTasks()
        async let meals: Void = refreshMeals()
        async let events: Void = refreshEvents()
        _ = await (tasks, meals, events)
    }

    /// Applies task-briefing and calendar-event outcomes fetched together in a launch `batch~`.
    func applyBatched(
        tasks tasksResult: Result<EntityReportOut, any Error>,
        events eventsResult: Result<[CalendarEntry], any Error>,
        calendarDay: EpochDay
    ) {
        if eventsDay != calendarDay {
            events.reset()
            eventsDay = calendarDay
        }
        tasks.apply(tasksResult)
        events.apply(eventsResult)
    }

    func refreshTasks() async {
        await tasks.refresh { [client] in try await client.todayBriefing() }
    }

    func refreshMeals() async {
        await meals.refresh { [client] in try await client.meals(on: .now) }
    }

    func refreshEvents(now: Date = .now) async {
        let day = CalendarDays.householdToday(now)
        if eventsDay != day {
            events.reset()
            eventsDay = day
        }
        await events.refresh { [client] in
            let range = DayRange(start: day, end: day + 1)
            let response = try await client.calendarRange(range, kinds: [.event], includeTimed: true)
            return CalendarWindow(range: range, response: response).entries(on: day)
        }
    }

    /// A total outage has one recovery path. Deduplicate identical transport diagnostics while
    /// retaining every distinct raw response; a loaded or pending section keeps the dashboard.
    static func failureMessage(
        tasks: TodaySectionState<EntityReportOut>, meals: TodaySectionState<[EntityRow]>,
        nutrition: TodaySectionState<MealNutritionOut>, changesError: String?,
        events: TodaySectionState<[CalendarEntry]> = .loaded([])
    ) -> String? {
        guard case .failed(let tasksError) = tasks, case .failed(let mealsError) = meals,
            case .failed(let nutritionError) = nutrition, let changesError
        else { return nil }
        let eventError: String?
        switch events {
        case .loading: return nil
        case .loaded(let rows):
            guard rows.isEmpty else { return nil }
            eventError = nil
        case .failed(let message): eventError = message
        }
        return [tasksError, mealsError, nutritionError, changesError, eventError].compactMap { $0 }
            .reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
            .joined(separator: "\n\n")
    }
}

struct TodaySchedule {
    let ongoing: [CalendarEntry]
    let upcoming: [CalendarEntry]
    let allDay: [CalendarEntry]

    init(entries: [CalendarEntry], now: Date) {
        let timed = entries.filter { !$0.isAllDay }.sorted {
            ($0.startAt ?? .distantFuture, $0.title, $0.key) < (
                $1.startAt ?? .distantFuture, $1.title, $1.key
            )
        }
        ongoing = timed.filter { ($0.startAt ?? .distantFuture) <= now && ($0.endAt ?? .distantPast) > now }
        upcoming = timed.filter { ($0.startAt ?? .distantFuture) > now }
        allDay = entries.filter(\.isAllDay)
    }

    var isEmpty: Bool { ongoing.isEmpty && upcoming.isEmpty && allDay.isEmpty }
}

/// Today's layout of the server-owned briefing. Keep row commands and evidence on the generic
/// report renderer; only reorder presentation, bound the stats, and make its footer navigable.
struct TodayBriefingPresentation {
    let tasks: EntityReportOut
    let stats: EntityReportOut
    let moreReady: [String]

    /// No records block has a row: the server's empty text shows and Today offers New task.
    var hasNoTasks: Bool {
        tasks.blocks.allSatisfy { block in
            if case .records(let records) = block { return records.rows.isEmpty }
            return true
        }
    }

    /// The bounded stats (Overdue, Due this week) in the server's own labels and text.
    var statFigures: [ReportPresentation.Figure] {
        ReportPresentation(stats).blocks.flatMap { block -> [ReportPresentation.Figure] in
            if case .stats(_, let figures) = block { return figures }
            return []
        }
    }

    init(_ report: EntityReportOut) {
        var tasks = report
        var stats = report
        var footers: [String] = []
        tasks.blocks = report.blocks.compactMap { block in
            switch block {
            case .stats: return nil
            case .records(var records):
                if let footer = records.footer { footers.append(footer) }
                records.footer = nil
                records.title = nil
                records.rows = records.rows.map { row in
                    var row = row
                    if let due = row.trailing, let date = DatePresentation.plainDate(due, compact: true) {
                        row.trailing = date.absolute
                    }
                    return row
                }
                return .records(records)
            default: return block
            }
        }
        stats.blocks = report.blocks.compactMap { block in
            guard case .stats(var stats) = block else { return nil }
            stats.figures = stats.figures.filter { ["Overdue", "Due this week"].contains($0.label) }
            return stats.figures.isEmpty ? nil : .stats(stats)
        }
        self.tasks = tasks
        self.stats = stats
        moreReady = footers
    }
}
