import CubbyKit
import Foundation
import Observation
import Synchronization
import Testing

@testable import Cubby
@testable import CubbyAppCore

nonisolated private final class TodayModelStub: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest, TodayModelStub) -> Void
    static let handler = Mutex<Handler?>(nil)
    // URLProtocol is Foundation-owned and remains alive until the test completes the response.
    // Each token is removed under the mutex before its one response, and this fixture never
    // cancels a deferred request. No protocol reference crosses the AsyncStream boundary.
    private struct PendingResponse: @unchecked Sendable {
        let stub: TodayModelStub
    }
    private static let pending = Mutex<[UUID: PendingResponse]>([:])

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        guard let handler = Self.handler.withLock({ $0 }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        handler(request, self)
    }
    override func stopLoading() {}

    func respond(status: Int, data: Data) {
        var responseData = data
        if request.url?.path.hasPrefix("/api/operations/") == true,
            (200..<300).contains(status)
        {
            let payload =
                (try? JSONSerialization.jsonObject(
                    with: data, options: [.fragmentsAllowed])) ?? NSNull()
            responseData =
                (try? JSONSerialization.data(
                    withJSONObject: ["ok": true, "data": payload], options: [.fragmentsAllowed])) ?? data
        }
        let response = HTTPURLResponse(
            url: request.url!, statusCode: status, httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: responseData)
        client?.urlProtocolDidFinishLoading(self)
    }

    static func deferResponse(for stub: TodayModelStub) -> UUID {
        let token = UUID()
        pending.withLock { $0[token] = PendingResponse(stub: stub) }
        return token
    }

    static func respond(to token: UUID, status: Int, data: Data) {
        let stub = pending.withLock { $0.removeValue(forKey: token) }
        stub?.stub.respond(status: status, data: data)
    }

    static func clearPendingResponses() {
        pending.withLock { $0.removeAll() }
    }

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [self]
        return URLSession(configuration: configuration)
    }

    static func operationInput(_ request: URLRequest) -> JSONValue? {
        var body = request.httpBody ?? Data()
        if request.httpBody == nil, let stream = request.httpBodyStream {
            stream.open()
            defer { stream.close() }
            var bytes = [UInt8](repeating: 0, count: 1024)
            var length = stream.read(&bytes, maxLength: bytes.count)
            while length > 0 {
                body.append(contentsOf: bytes.prefix(length))
                length = stream.read(&bytes, maxLength: bytes.count)
            }
        }
        return (try? JSONDecoder().decode(JSONValue.self, from: body))?["input"]
    }
}

@MainActor
@Suite("TodayModel", .serialized)
struct TodayModelTests {
    @Test(.timeLimit(.minutes(1)))
    func eachSectionPublishesWhenItsOwnRequestCompletes() async throws {
        defer {
            TodayModelStub.handler.withLock { $0 = nil }
            TodayModelStub.clearPendingResponses()
        }
        let (pendingRequests, pendingContinuation) = AsyncStream<UUID>.makeStream()
        TodayModelStub.handler.withLock { handler in
            handler = { request, stub in
                switch request.url!.path() {
                case "/api/operations/entityReport.get":
                    stub.respond(status: 200, data: Self.tasksPayload)
                case "/api/operations/calendar.range":
                    stub.respond(status: 503, data: Self.failurePayload)
                default:
                    pendingContinuation.yield(TodayModelStub.deferResponse(for: stub))
                }
            }
        }
        let model = TodayModel(client: try makeClient())
        let refresh = Task { await model.refresh() }
        var pendingIterator = pendingRequests.makeAsyncIterator()
        let firstPendingValue = await pendingIterator.next()
        let firstPending = try #require(firstPendingValue)

        await waitUntil { Self.loadedTaskName(model.tasks.state) == "Water seedlings" }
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
        TodayModelStub.respond(to: firstPending, status: 500, data: Self.failurePayload)
        pendingContinuation.finish()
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
            handler = { request, stub in
                guard request.url!.path() == "/api/operations/entityReport.get" else {
                    stub.respond(status: 500, data: Self.failurePayload)
                    return
                }
                if shouldFail.withLock({ $0 }) {
                    stub.respond(status: 503, data: Self.failurePayload)
                } else {
                    stub.respond(status: 200, data: Self.tasksPayload)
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
            handler = { request, stub in
                #expect(request.url?.path() == "/api/operations/calendar.range")
                if shouldFail.withLock({ $0 }) {
                    stub.respond(status: 503, data: Self.failurePayload)
                } else {
                    stub.respond(status: 200, data: Self.eventsPayload)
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
            handler = { _, stub in stub.respond(status: 503, data: Self.failurePayload) }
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
            handler = { request, stub in
                let index = requestIndex.withLock { index in
                    defer { index += 1 }
                    return index
                }
                guard request.url?.path == "/api/operations/machinery.needsYou",
                    responses.indices.contains(index),
                    let input = TodayModelStub.operationInput(request),
                    input["limit"] == .number(50),
                    input["offset"] == .number(index.isMultiple(of: 2) ? 0 : 50)
                else {
                    stub.respond(status: 500, data: Self.failurePayload)
                    return
                }
                stub.respond(status: 200, data: responses[index])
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
            session: TodayModelStub.session()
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

    private func waitUntil(_ condition: @MainActor () -> Bool) async {
        while !condition() {
            let (changes, continuation) = AsyncStream<Void>.makeStream()
            withObservationTracking {
                _ = condition()
            } onChange: {
                continuation.yield()
                continuation.finish()
            }
            if condition() {
                continuation.finish()
                return
            }
            for await _ in changes {
                break
            }
        }
    }
}
