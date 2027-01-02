import CubbyAPI
import CubbyAPISupport
import CubbyKitCore
import Foundation
import Synchronization

/// One visible section as it settles during the Today launch read.
public enum TodayBatchUpdate: Sendable {
    case tasks(Result<EntityReportOut, any Error>)
    case events(Result<[CalendarEntry], any Error>)
    case nutrition(Result<MealNutritionOut, any Error>)
    case needsYou(Result<NeedsYouListResponse, any Error>)
    case counts(Result<EntityCounts, any Error>)
}

private enum TodayBatchQuery: String {
    case tasks = "entityReport.get"
    case events = "calendar.range"
    case nutrition = "meal.getNutrition"
    case needsYou = "machinery.needsYou"
    case counts = "dashboard.counts"
    case plotCatalog = "plot.catalog"

    static func queries(includeCounts: Bool, includePlotCatalog: Bool) -> [Self] {
        var queries: [Self] = [.tasks, .events, .nutrition, .needsYou]
        if includeCounts { queries.append(.counts) }
        if includePlotCatalog { queries.append(.plotCatalog) }
        return queries
    }

    func item(day: String, calendarDay: EpochDay) throws -> OperationBatchItem {
        switch self {
        case .tasks:
            try CubbyClient.batchItem(
                rawValue,
                body: EntityReportInput(
                    slot: .taskBriefing,
                    scope: .list(.init(entity: .task, filters: [:])),
                    cursor: nil))
        case .events:
            try CubbyClient.batchItem(
                rawValue,
                body: CalendarWindowInput(
                    startDate: PlainDate(rawValue: CalendarDays.plainDate(calendarDay)),
                    endDateExclusive: PlainDate(rawValue: CalendarDays.plainDate(calendarDay + 1)),
                    kinds: [.event],
                    calendarsExclude: nil,
                    includeTimed: true,
                    includeRecurring: nil,
                    rollForwardTo: nil))
        case .nutrition:
            try CubbyClient.batchItem(rawValue, body: MealNutritionInput.value2(.init(date: day)))
        case .needsYou:
            try CubbyClient.batchItem(rawValue, body: MachineryNeedsYouInput(urgency: nil, summary: true))
        case .counts:
            OperationBatchItem(operationID: rawValue)
        case .plotCatalog:
            try CubbyClient.batchItem(rawValue, body: PlotCatalogInput())
        }
    }
}

extension CubbyClient {
    /// Publishes each visible outcome as its NDJSON line completes. On a dropped response, only
    /// the unfinished sections receive the transport error. The catalog still seeds the shared
    /// cache before the caller starts trend queries.
    public nonisolated func loadTodayBatch(
        day: String,
        calendarDay: EpochDay,
        includeCounts: Bool,
        includePlotCatalog: Bool,
        onUpdate: @escaping @Sendable (TodayBatchUpdate) async -> Void
    ) async throws {
        let queries = TodayBatchQuery.queries(
            includeCounts: includeCounts, includePlotCatalog: includePlotCatalog)
        let catalogRevision = includePlotCatalog ? await plotCatalogRevision() : nil
        let completed = Mutex<Set<Int>>([])
        let publish: @Sendable (Int, Result<OperationBatchOutcome, any Error>) async -> Void = {
            index, result in
            guard !Task.isCancelled else { return }
            let update: TodayBatchUpdate
            switch queries[index] {
            case .tasks:
                update = .tasks(result.flatMap { Self.decodeBatchOutcome($0) })
            case .events:
                update = .events(result.flatMap { Self.todayEvents($0, day: calendarDay) })
            case .nutrition:
                update = .nutrition(result.flatMap { Self.decodeBatchOutcome($0) })
            case .needsYou:
                update = .needsYou(result.flatMap { Self.decodeBatchOutcome($0) })
            case .counts:
                update = .counts(result.flatMap { Self.todayCounts($0) })
            case .plotCatalog:
                if let catalogRevision,
                    case .success(let catalog) = result.flatMap({
                        Self.decodeBatchOutcome($0, as: PlotCatalogOutput.self)
                    })
                {
                    await self.seedPlotCatalog(catalog, ifRevision: catalogRevision)
                }
                return
            }
            await onUpdate(update)
        }
        let outcomes: [OperationBatchOutcome]
        do {
            let items = try queries.map { try $0.item(day: day, calendarDay: calendarDay) }
            outcomes = try await sendBatch(items) { index, outcome in
                completed.withLock { _ = $0.insert(index) }
                await publish(index, .success(outcome))
            }
        } catch {
            try Task.checkCancellation()
            if error.isCancellation { throw error }
            let settled = completed.withLock { $0 }
            for index in queries.indices where !settled.contains(index) {
                await publish(index, .failure(error))
            }
            try Task.checkCancellation()
            return
        }
        let settled = completed.withLock { $0 }
        for index in queries.indices where !settled.contains(index) {
            await publish(index, .success(outcomes[index]))
        }
        try Task.checkCancellation()
    }

    private nonisolated static func todayEvents(
        _ outcome: OperationBatchOutcome, day: EpochDay
    ) -> Result<[CalendarEntry], any Error> {
        decodeBatchOutcome(outcome, as: CalendarRangeOut.self).map {
            CalendarWindow(range: DayRange(start: day, end: day + 1), response: $0).entries(on: day)
        }
    }

    private nonisolated static func todayCounts(
        _ outcome: OperationBatchOutcome
    ) -> Result<EntityCounts, any Error> {
        decodeBatchOutcome(outcome, as: Dictionary<String, JSONValue>.self).map(EntityCounts.init(fields:))
    }
}
