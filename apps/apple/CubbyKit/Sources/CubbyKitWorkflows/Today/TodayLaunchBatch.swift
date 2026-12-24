import CubbyAPI
import CubbyAPISupport
import CubbyKitCore
import Foundation

/// The settled outcomes of Today's batched launch/refresh read (`batch~`).
/// Each section settles independently so one failing query never blocks or blanks its siblings.
public struct TodayBatchResult: Sendable {
    public let tasks: Result<EntityReportOut, any Error>
    public let events: Result<[CalendarEntry], any Error>
    public let nutrition: Result<MealNutritionOut, any Error>
    public let needsYou: Result<NeedsYouListResponse, any Error>
    public let highlights: Result<AuditLogListOut, any Error>
    public let counts: Result<EntityCounts, any Error>?
    public let plotCatalog: Result<PlotCatalogOutput, any Error>?

    public init(
        tasks: Result<EntityReportOut, any Error>,
        events: Result<[CalendarEntry], any Error>,
        nutrition: Result<MealNutritionOut, any Error>,
        needsYou: Result<NeedsYouListResponse, any Error>,
        highlights: Result<AuditLogListOut, any Error>,
        counts: Result<EntityCounts, any Error>?,
        plotCatalog: Result<PlotCatalogOutput, any Error>?
    ) {
        self.tasks = tasks
        self.events = events
        self.nutrition = nutrition
        self.needsYou = needsYou
        self.highlights = highlights
        self.counts = counts
        self.plotCatalog = plotCatalog
    }
}

extension CubbyClient {
    /// Fetches Today's independent launch queries in a single `batch~` HTTP POST instead of
    /// 5–7 separate authenticated requests. When `includePlotCatalog` is true and succeeds, the
    /// result is also seeded into `plotCatalogCache` so `TodayTrendsModel` proceeds straight to
    /// `plot.query`. `orders` is whose recorded changes the highlights show.
    public func fetchTodayBatch(
        day: String,
        calendarDay: EpochDay,
        includeCounts: Bool,
        includePlotCatalog: Bool,
        orders: OrderScope,
        highlightsLimit: Int = 6
    ) async throws -> TodayBatchResult {
        let range = DayRange(start: calendarDay, end: calendarDay + 1)
        var items: [OperationBatchItem] = [
            try Self.batchItem(
                "entityReport.get",
                body: EntityReportInput(
                    slot: .taskBriefing,
                    scope: .list(.init(entity: .task, filters: [:])),
                    cursor: nil)),
            try Self.batchItem(
                "calendar.range",
                body: CalendarWindowInput(
                    startDate: PlainDate(rawValue: CalendarDays.plainDate(range.start)),
                    endDateExclusive: PlainDate(rawValue: CalendarDays.plainDate(range.end)),
                    kinds: [.event],
                    calendarsExclude: nil,
                    includeTimed: true,
                    includeRecurring: nil,
                    rollForwardTo: nil)),
            try Self.batchItem(
                "meal.getNutrition",
                body: MealNutritionInput.value2(.init(date: day))),
            try Self.batchItem(
                "machinery.needsYou",
                body: MachineryNeedsYouInput(urgency: nil, summary: true)),
            try Self.batchItem(
                "auditLog.list",
                body: AuditLogListInput(
                    orders: .init(rawValue: orders.rawValue), limit: Double(highlightsLimit),
                    cursor: nil)),
        ]
        var countsIndex: Int?
        if includeCounts {
            countsIndex = items.count
            items.append(OperationBatchItem(operationID: "dashboard.counts"))
        }
        var catalogIndex: Int?
        if includePlotCatalog {
            catalogIndex = items.count
            items.append(try Self.batchItem("plot.catalog", body: HealthScope()))
        }

        let outcomes = try await sendBatch(items)
        try Task.checkCancellation()

        let tasks: Result<EntityReportOut, any Error> = Self.decodeBatchOutcome(outcomes[0])
        let events: Result<[CalendarEntry], any Error> = Self.decodeBatchOutcome(
            outcomes[1], as: CalendarRangeOut.self
        ).map { response in
            CalendarWindow(range: range, response: response).entries(on: calendarDay)
        }
        let nutrition: Result<MealNutritionOut, any Error> = Self.decodeBatchOutcome(outcomes[2])
        let needsYou: Result<NeedsYouListResponse, any Error> = Self.decodeBatchOutcome(outcomes[3])
        let highlights: Result<AuditLogListOut, any Error> = Self.decodeBatchOutcome(outcomes[4])
        let counts: Result<EntityCounts, any Error>? = countsIndex.map { index in
            Self.decodeBatchOutcome(outcomes[index], as: Dictionary<String, JSONValue>.self)
                .map(EntityCounts.init(fields:))
        }
        let plotCatalog: Result<PlotCatalogOutput, any Error>? = catalogIndex.map { index in
            Self.decodeBatchOutcome(outcomes[index])
        }
        if case .success(let catalog)? = plotCatalog {
            await seedPlotCatalog(catalog, for: HealthScope())
        }
        return TodayBatchResult(
            tasks: tasks,
            events: events,
            nutrition: nutrition,
            needsYou: needsYou,
            highlights: highlights,
            counts: counts,
            plotCatalog: plotCatalog)
    }
}
