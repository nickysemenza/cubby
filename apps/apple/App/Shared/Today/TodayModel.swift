import CubbyAppCore
import CubbyAppServices
import CubbyKit
import Foundation
import Observation

/// The phone and readable-width Today reading order: priority Needs you, calendar highlights,
/// tasks, arrivals, the single Cubby handled outcome digest, meals, nutrition, saved views,
/// trends, browse shortcuts, and Work. Full audit history lives in Work › Changes.
enum TodaySection: String, CaseIterable, Identifiable {
    case needsYou = "Needs you"
    case events = "Today’s schedule"
    case tasks = "Next up"
    case arriving = "Arriving"
    case handled = "Cubby handled"
    case meals = "Tonight’s meals"
    case nutrition = "Nutrition today"
    case views = "Your views"
    case trends = "Trends"
    case browse = "Browse records"
    case work = "Work"

    var id: Self { self }

    var title: String {
        self == .trends ? "Last \(TodayTrendsModel.days) days" : rawValue
    }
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

    func prepareEvents(for day: EpochDay) {
        guard eventsDay != day else { return }
        events.reset()
        eventsDay = day
    }

    func refreshTasks() async {
        await tasks.refresh { [client] in try await client.todayBriefing() }
    }

    func refreshMeals() async {
        await meals.refresh { [client] in try await client.meals(on: .now) }
    }

    func refreshEvents(now: Date = .now) async {
        let day = CalendarDays.householdToday(now)
        prepareEvents(for: day)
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
        nutrition: TodaySectionState<MealNutritionOut>, pulseError: String?,
        events: TodaySectionState<[CalendarEntry]> = .loaded([])
    ) -> String? {
        guard case .failed(let tasksError) = tasks, case .failed(let mealsError) = meals,
            case .failed(let nutritionError) = nutrition, let pulseError
        else { return nil }
        let eventError: String?
        switch events {
        case .loading: return nil
        case .loaded(let rows):
            guard rows.isEmpty else { return nil }
            eventError = nil
        case .failed(let message): eventError = message
        }
        return [tasksError, mealsError, nutritionError, pulseError, eventError].compactMap { $0 }
            .reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
            .joined(separator: "\n\n")
    }
}

/// Shared in-memory member activity watermark so marking caught up on Today or in Work › Changes
/// updates both views immediately without an extra pulse read.
@MainActor
@Observable
final class ActivityWatermarkState {
    static let shared = ActivityWatermarkState()

    private(set) var seenAtByHost: [String: Date] = [:]

    func seenAt(for host: String) -> Date? {
        seenAtByHost[host]
    }

    func record(seenAt: Date, host: String) {
        if let existing = seenAtByHost[host], existing >= seenAt { return }
        seenAtByHost[host] = seenAt
    }

    enum MarkCaughtUpOutcome: Sendable {
        case recorded(Date)
        case cancelled
        case failed(String)
    }

    func markCaughtUp(client: CubbyClient, host: String) async -> MarkCaughtUpOutcome {
        do {
            let seen = try await client.markActivitySeen()
            record(seenAt: seen.activitySeenAt, host: host)
            return .recorded(seen.activitySeenAt)
        } catch is CancellationError {
            return .cancelled
        } catch {
            Diagnostics.report(error, context: "observability.markActivitySeen")
            return .failed(error.userMessage)
        }
    }

    func reset(host: String) {
        seenAtByHost.removeValue(forKey: host)
    }
}

/// Single shared `observability.householdPulse` state for Today's status line, arrivals,
/// single outcome digest ("Cubby handled"), and "Where is my update?". Quiet-hours refusals
/// (HTTP 503) or cold night snapshots (`data == nil`) keep Today standing without an error.
@MainActor
@Observable
final class TodayPulseModel {
    private(set) var pulse: HouseholdPulse?
    private(set) var isLoading = false
    private(set) var error: String?
    private(set) var isMarkingCaughtUp = false
    private(set) var markCaughtUpError: String?

    private let client: CubbyClient
    private let host: String
    private let watermark: ActivityWatermarkState

    init(
        client: CubbyClient, host: String = "",
        watermark: ActivityWatermarkState = .shared
    ) {
        self.client = client
        self.host = host
        self.watermark = watermark
    }

    var data: HouseholdPulseData? { pulse?.data }
    var meta: HouseholdPulseMeta? { pulse?.meta }
    var isQuietNightWithoutData: Bool { meta?.nightMode == true && data == nil }
    var failureForOutage: String? { pulse == nil ? error : nil }

    func statusSummary(openQuestionCount: Int?) -> (text: String, tone: HouseholdPulseDataStatusTone)? {
        guard let data else { return nil }
        // The daytime sentence embeds the pulse's snapshot count across both urgency bands.
        // When the current queue disagrees, keep the source status from structured evidence.
        guard meta?.nightMode != true, data.pausedWorkCount != nil,
            let openQuestionCount, openQuestionCount != data.needsYouCount
        else { return (data.caughtUpSentence, data.statusTone) }

        let bank = data.sourceHeartbeats.first { $0.key == .bank }
        if let warning = (bank?.status == .quiet ? bank : nil)
            ?? data.sourceHeartbeats.first(where: { $0.status == .quiet })
        {
            return (warning.detail, .warn)
        }
        if let syncedAt = bank?.lastSeenAt {
            return ("Bank synced \(DatePresentation.relativeInstant(syncedAt, compact: true))", .ok)
        }
        return nil
    }

    /// "7:00 AM PT" from the server's quiet-hours instant, or "morning".
    var quietHoursWakeText: String {
        guard let until = meta?.quietHoursUntil else { return "morning" }
        return "\(DatePresentation.format(until, as: .clock)) PT"
    }

    /// Member watermark after folding any local Mark caught up written since this pulse loaded.
    var effectiveSinceAt: Date? {
        let server = data?.handledDigest.sinceAt
        let local = watermark.seenAt(for: host)
        switch (server, local) {
        case (let s?, let l?): return max(s, l)
        case (let s?, nil): return s
        case (nil, let l?): return l
        case (nil, nil): return nil
        }
    }

    /// True when the member marked caught up locally after the server computed this digest.
    var markedCaughtUpLocally: Bool {
        guard let local = watermark.seenAt(for: host) else { return false }
        guard let server = data?.handledDigest.sinceAt else { return true }
        return local > server
    }

    var handledItems: [HouseholdPulseDataHandledDigestItemsItem] {
        data?.handledDigest.items ?? []
    }

    func sinceLastSeenCount(for item: HouseholdPulseDataHandledDigestItemsItem) -> Int {
        markedCaughtUpLocally ? 0 : item.sinceLastSeenCount
    }

    var freshHandledCount: Int {
        handledItems.reduce(0) { $0 + sinceLastSeenCount(for: $1) }
    }

    /// Filters `data.arriving` locally by Mine/Everyone without re-reading the pulse.
    func arriving(for scope: OrderScope) -> [HouseholdPulseDataArrivingItem] {
        let all = data?.arriving ?? []
        return scope == .everyone ? all : all.filter(\.mine)
    }

    var hasArrivals: Bool { !(data?.arriving.isEmpty ?? true) }
    var hasOtherArrivals: Bool { (data?.arriving ?? []).contains { !$0.mine } }

    @discardableResult
    func refresh() async -> Result<HouseholdPulse, any Error> {
        isLoading = true
        defer { isLoading = false }
        do {
            let fetched = try await client.householdPulse(.init())
            if let since = fetched.data?.handledDigest.sinceAt {
                watermark.record(seenAt: since, host: host)
            }
            pulse = fetched
            error = nil
            return .success(fetched)
        } catch is CancellationError {
            return .failure(CancellationError())
        } catch {
            if !HouseholdPulseRefresh.isQuietHoursRefusal(error) {
                self.error = error.userMessage
                Diagnostics.report(error, context: "observability.householdPulse")
            }
            return .failure(error)
        }
    }

    func markCaughtUp() async {
        guard !isMarkingCaughtUp else { return }
        isMarkingCaughtUp = true
        markCaughtUpError = nil
        defer { isMarkingCaughtUp = false }
        if case .failed(let message) = await watermark.markCaughtUp(client: client, host: host) {
            markCaughtUpError = message
        }
    }

    /// "Filed orders" with 4 reads "Filed 4 orders"; one reads "Filed 1 order".
    static func receiptText(verbLabel: String, count: Int) -> String {
        let parts = verbLabel.split(separator: " ", maxSplits: 1)
        guard parts.count == 2 else { return "\(verbLabel) \(ValueFormat.count(count))" }
        let verb = parts[0]
        var noun = String(parts[1])
        if count == 1 {
            if noun.hasSuffix("ies") {
                noun = String(noun.dropLast(3)) + "y"
            } else if noun.hasSuffix("s") {
                noun = String(noun.dropLast())
            }
        }
        return "\(verb) \(ValueFormat.count(count)) \(noun)"
    }

    /// Maps an outcome digest row key to its native record list destination.
    static func digestDestination(for key: String) -> EntityKey? {
        switch key {
        case "orders": .purchase
        case "charges": .financialTransaction
        case "deliveries": .shipment
        case "products": .product
        default: nil
        }
    }

    /// Human-readable arrival status label matching web Today and the Home Screen widget.
    static func arrivalStatusLabel(for item: HouseholdPulseDataArrivingItem) -> String {
        let key =
            item.convergence.delivered
            ? "delivered"
            : item.delayed
                ? "delayed"
                : item.outForDelivery ? "out_for_delivery" : item.status
        return SharedConstants.shipmentStatusLabels[key]
            ?? SharedConstants.unknownShipmentStatusLabel
    }

    enum ArrivalTone: Equatable, Sendable {
        case live, warn, neutral, done
    }

    static func arrivalStatusTone(for item: HouseholdPulseDataArrivingItem) -> ArrivalTone {
        if item.convergence.delivered { return .done }
        if item.delayed || item.status == "delivery_attempt" { return .warn }
        if item.outForDelivery || item.status == "in_transit"
            || item.status == "carrier_possession"
        {
            return .live
        }
        return .neutral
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
