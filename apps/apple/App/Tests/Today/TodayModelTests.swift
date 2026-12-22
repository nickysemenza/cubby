import CubbyKit
import Foundation
import Synchronization
import Testing

@testable import Cubby
@testable import CubbyAppCore

private typealias TodayModelStub = StubURLProtocol<TodayModelTests>

@MainActor
@Suite("TodayModel", .serialized)
struct TodayModelTests {
    @Test(.timeLimit(.minutes(1)))
    func eachSectionPublishesWhenItsOwnRequestCompletes() async throws {
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        let meals = Gate()
        defer { meals.open() }
        TodayModelStub.handler.withLock { handler in
            handler = { request in
                switch request.url!.path() {
                case "/api/operations/entityReport.get":
                    return (200, Self.tasksPayload)
                case "/api/operations/calendar.range":
                    return (503, Self.failurePayload)
                default:
                    meals.holdBlocking()
                    return (500, Self.failurePayload)
                }
            }
        }
        let model = TodayModel(client: try makeClient())
        let refresh = Task { await model.refresh() }
        await meals.arrivals()

        await observe { Self.loadedTaskName(model.tasks.state) == "Water seedlings" }
        #expect(model.meals.isLoading)
        #expect(Self.loadedTaskName(model.tasks.state) == "Water seedlings")
        if case .loaded(let briefing) = model.tasks.state {
            let figures = ReportPresentation(briefing).blocks.flatMap {
                block -> [ReportPresentation.Figure] in
                if case .stats(_, let figures) = block { return figures }
                return []
            }
            #expect(figures.first { $0.label == "Due this week" }?.value == 1)
            #expect(figures.first { $0.label == "Later" }?.value == 2)
        }
        meals.open()
        await refresh.value
        if case .failed(let message) = model.events.state {
            #expect(message == "TEST: Still offline")
        } else {
            Issue.record("Expected a failed calendar section")
        }
    }

    @Test(.timeLimit(.minutes(1)))
    func refreshFailureRetainsThePreviouslyLoadedSection() async throws {
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        let shouldFail = Mutex(false)
        TodayModelStub.handler.withLock { handler in
            handler = { request in
                guard request.url!.path() == "/api/operations/entityReport.get" else {
                    return (500, Self.failurePayload)
                }
                if shouldFail.withLock({ $0 }) {
                    return (503, Self.failurePayload)
                } else {
                    return (200, Self.tasksPayload)
                }
            }
        }
        let model = TodayModel(client: try makeClient())

        await model.refreshTasks()
        shouldFail.withLock { $0 = true }
        await model.refreshTasks()

        #expect(Self.loadedTaskName(model.tasks.state) == "Water seedlings")
        #expect(model.tasks.refreshError == "TEST: Still offline")
        #expect(model.tasks.isLoading == false)
    }

    @Test
    func todayReadingOrderLeadsWithNeedsYou() {
        #expect(
            TodaySection.allCases == [
                .needsYou, .tasks, .events, .trends, .meals, .nutrition, .browse, .changes, .views, .work,
            ])
    }

    @Test
    func eventsLoadFromHouseholdDayAndRetainDataOnRefreshFailure() async throws {
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        let shouldFail = Mutex(false)
        TodayModelStub.handler.withLock { handler in
            handler = { request in
                #expect(request.url?.path() == "/api/operations/calendar.range")
                if shouldFail.withLock({ $0 }) {
                    return (503, Self.failurePayload)
                } else {
                    return (200, Self.eventsPayload)
                }
            }
        }
        let now = try #require(ISO8601DateFormatter().date(from: "2026-12-15T01:30:00Z"))
        let model = TodayModel(client: try makeClient())
        await model.refreshEvents(now: now)
        shouldFail.withLock { $0 = true }
        await model.refreshEvents(now: now)

        guard case .loaded(let entries) = model.events.state else {
            Issue.record("Expected retained calendar events")
            return
        }
        let entry = try #require(entries.first)
        #expect(entry.key == "event:fixture")
        #expect(entry.record == nil)
        #expect(entry.eventCalendars.first?.hexColor == "#336699")
        #expect(entry.location == "Town library")
        #expect(entry.isRecurring)
        #expect(entry.htmlLink?.host == "calendar.google.com")
        #expect(entry.card.detail == "Community · Recurring")
        #expect(TodaySchedule(entries: entries, now: now).ongoing.map(\.id) == [entry.id])
        #expect(model.events.refreshError == "TEST: Still offline")
        #expect(!model.events.isLoading)
    }

    @Test
    func scheduleGroupsOngoingUpcomingAndAllDay() {
        let now = Date(timeIntervalSince1970: 1000)
        func timed(_ key: String, _ start: Double, _ end: Double) -> CalendarEntry {
            CalendarEntry(
                key: key, kind: .event, title: key, start: 0, end: 1, isAllDay: false,
                startAt: now.addingTimeInterval(start), endAt: now.addingTimeInterval(end))
        }
        let schedule = TodaySchedule(
            entries: [
                timed("later", 300, 400), timed("finished", -100, 0), timed("ongoing", -50, 50),
                .init(key: "all day", kind: .event, title: "All day", start: 0, end: 1),
                timed("next", 50, 200),
            ], now: now)
        #expect(schedule.ongoing.map(\.id) == ["ongoing"])
        #expect(schedule.upcoming.map(\.id) == ["next", "later"])
        #expect(schedule.allDay.map(\.id) == ["all day"])
    }

    @Test
    func taskRowsLeadAndOnlyUsefulStatsRemain() throws {
        let report = try JSONDecoder().decode(EntityReportOut.self, from: Self.tasksPayload)
        let presentation = TodayBriefingPresentation(report)
        #expect(presentation.moreReady == ["2 more ready"])
        guard case .records(let records) = try #require(presentation.tasks.blocks.first) else {
            Issue.record("Expected task rows first")
            return
        }
        #expect(records.footer == nil)
        #expect(records.rows.first?.trailing != "2026-10-25")
        #expect(Self.loadedTaskName(.loaded(presentation.tasks)) == "Water seedlings")
        let stats = ReportPresentation(presentation.stats).blocks
        guard case .stats(_, let figures) = try #require(stats.first) else {
            Issue.record("Expected summary figures")
            return
        }
        #expect(figures.map(\.label) == ["Due this week"])
        #expect(!presentation.tasks.blocks.contains { if case .stats = $0 { true } else { false } })
    }

    @Test
    func allFailedKeepsOneRawDiagnosticAndPartialSuccessStaysVisible() async throws {
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        TodayModelStub.handler.withLock { handler in
            handler = { _ in (503, Self.failurePayload) }
        }
        let model = TodayModel(client: try makeClient())
        await model.refresh()
        #expect(
            TodayModel.failureMessage(
                tasks: model.tasks.state, meals: model.meals.state,
                nutrition: .failed("TEST: Still offline"), changesError: "TEST: Still offline"
            ) == "TEST: Still offline")
        #expect(
            TodayModel.failureMessage(
                tasks: model.tasks.state, meals: model.meals.state,
                nutrition: .failed("NUTRITION: Upstream response"), changesError: "TEST: Still offline"
            ) == "TEST: Still offline\n\nNUTRITION: Upstream response")
        #expect(
            TodayModel.failureMessage(
                tasks: model.tasks.state, meals: .loaded([]),
                nutrition: .failed("TEST: Still offline"), changesError: "TEST: Still offline"
            ) == nil)
        #expect(
            TodayModel.failureMessage(
                tasks: model.tasks.state, meals: model.meals.state,
                nutrition: .loading, changesError: "TEST: Still offline"
            ) == nil)
    }

    @Test func workPagesPastFiftyAndRefillsThePrefixAfterAnAnswer() async throws {
        let responses = [
            Self.workPage(0..<50, total: 52, hasPriority: true),
            Self.workPage(50..<52, total: 52, hasPriority: true),
            Self.workPage(1..<51, total: 51, hasPriority: false),
            Self.workPage(51..<52, total: 51, hasPriority: false),
        ]
        let requestIndex = Mutex(0)
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        TodayModelStub.handler.withLock { handler in
            handler = { request in
                let index = requestIndex.withLock { index in
                    defer { index += 1 }
                    return index
                }
                guard request.url?.path == "/api/operations/machinery.needsYou",
                    responses.indices.contains(index),
                    let input = StubNetworking.operationInput(of: request),
                    input["limit"] == .number(50),
                    input["offset"] == .number(index.isMultiple(of: 2) ? 0 : 50)
                else {
                    return (500, Self.failurePayload)
                }
                return (200, responses[index])
            }
        }
        let model = TodayNeedsYouModel(client: try makeClient(), scope: .work)
        await model.refresh()
        #expect(model.groups.count == 50)
        #expect(model.groups.first?.isAlert == true)
        #expect(model.badgeCount == 1)
        #expect(model.hasMore)
        #expect(model.nextOffset == 50)

        await model.loadMore()
        #expect(model.groups.last?.clusterKey == "group-51")
        #expect(!model.hasMore)

        await model.refresh()
        #expect(model.groups.map(\.clusterKey) == (1..<52).map { "group-\($0)" })
        #expect(model.hasMissingFacts)
        #expect(model.badgeCount == 0)
        #expect(!model.hasMore)
        #expect(requestIndex.withLock { $0 } == 4)
    }

    private static func workPage(_ indices: Range<Int>, total: Int, hasPriority: Bool) -> Data {
        let groups = indices.map { index in
            let urgency = hasPriority && index == 0 ? "alert" : "missing_fact"
            return """
                {"clusterKey":"group-\(index)","kind":"triage_decision","urgency":"\(urgency)","count":1,
                 "sample":{"kind":"triage_decision","id":"question-\(index)","prompt":"Check note?",
                   "clusterKey":"group-\(index)","clusterCount":1,"urgency":"\(urgency)",
                   "createdAt":"2027-01-15T08:00:00.000Z","secondaryRef":null,
                   "primaryRef":{"entity":"sourceTransactionRecord","id":"STR-0001"},"actions":[]}}
                """
        }.joined(separator: ",")
        let alerts = hasPriority ? 1 : 0
        return Data(
            """
            {"totalCount":\(total),"clusterCount":\(total),"alertCount":\(alerts),
             "missingFactCount":\(total - alerts),"items":[],"groups":[\(groups)]}
            """.utf8)
    }

    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: TodayModelStub.session(parking: true)
        )
    }

    nonisolated private static let tasksPayload = Data(
        #"{"blocks":[{"kind":"stats","figures":[{"label":"Due this week","value":1,"format":"count"},{"label":"Later","value":2,"format":"count"}]},{"kind":"records","empty":"No tasks","rows":[{"entity":"task","id":"TSK-2345","title":"Water seedlings","trailing":"2026-10-25"}],"footer":"2 more ready"}]}"#
            .utf8
    )
    nonisolated private static let eventsPayload = Data(
        #"""
        {
          "items": [{
            "kind": "event", "id": "fixture", "title": "Reading group",
            "startDate": "2026-12-14", "endDateExclusive": "2026-12-15",
            "card": {
              "statusLabel": "Recurring", "money": null, "context": "5:00 PM – 6:00 PM · Town library",
              "contextFull": null, "detail": "Community · Recurring", "gap": null, "tentative": null
            },
            "interaction": "read-only", "allDay": false, "recurring": true,
            "startAt": "2026-12-15T01:00:00.000Z", "endAt": "2026-12-15T02:00:00.000Z",
            "timeZone": "America/Los_Angeles", "location": "Town library",
            "htmlLink": "https://calendar.google.com/calendar/event",
            "calendars": [{"id": "community", "name": "Community", "color": "#336699", "memberId": null}],
            "memberIds": [], "shared": false
          }],
          "days": {"2026-12-14": {
            "actualSpend": 0, "plannedSpend": 0, "mealKcal": {"status": "unavailable", "reason": "no_data"}, "taskCount": 0, "openTaskCount": 0,
            "mealCount": 0, "dinnerCount": 0, "unslottedMealCount": 0, "itemIds": ["event:fixture"]
          }}
        }
        """#.utf8)
    nonisolated private static let failurePayload = Data(
        #"{"code":"TEST","message":"Still offline"}"#.utf8)

    private static func loadedTaskName(_ state: TodaySectionState<EntityReportOut>) -> String? {
        guard case .loaded(let tasks) = state else { return nil }
        for block in ReportPresentation(tasks).blocks {
            if case .records(let records) = block { return records.rows.first?.title }
        }
        return nil
    }
}
