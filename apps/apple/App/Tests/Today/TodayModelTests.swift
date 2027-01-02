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
        guard case .loaded(let briefing) = model.tasks.state else {
            Issue.record("Expected a loaded tasks section")
            return
        }
        let figures = ReportPresentation(briefing).blocks.flatMap {
            block -> [ReportPresentation.Figure] in
            if case .stats(_, let figures) = block { return figures }
            return []
        }
        #expect(figures.first { $0.label == "Due this week" }?.value == 1)
        #expect(figures.first { $0.label == "Later" }?.value == 2)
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
                .needsYou, .events, .tasks, .arriving, .handled, .meals, .nutrition, .views, .trends,
                .browse, .work,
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
        let trailing = try #require(records.rows.first?.trailing)
        #expect(!trailing.isEmpty)
        #expect(trailing != "2026-10-25")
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
    func allFailedKeepsOneRawDiagnosticAndPartialSuccessStaysVisible() {
        let failedTasks: TodaySectionState<EntityReportOut> = .failed("TEST: Still offline")
        let failedMeals: TodaySectionState<[EntityRow]> = .failed("TEST: Still offline")
        let failedNutrition: TodaySectionState<MealNutritionOut> = .failed("TEST: Still offline")
        let event = CalendarEntry(key: "evt-1", kind: .event, title: "Standup", start: 0, end: 1)

        #expect(
            TodayModel.failureMessage(
                tasks: failedTasks, meals: failedMeals,
                nutrition: failedNutrition, pulseError: "TEST: Still offline",
                events: .failed("TEST: Still offline")
            ) == "TEST: Still offline")
        #expect(
            TodayModel.failureMessage(
                tasks: failedTasks, meals: failedMeals,
                nutrition: .failed("NUTRITION: Upstream response"), pulseError: "TEST: Still offline",
                events: .failed("EVENTS: Upstream response")
            ) == "TEST: Still offline\n\nNUTRITION: Upstream response\n\nEVENTS: Upstream response")
        #expect(
            TodayModel.failureMessage(
                tasks: failedTasks, meals: .loaded([]),
                nutrition: failedNutrition, pulseError: "TEST: Still offline",
                events: .failed("TEST: Still offline")
            ) == nil)
        #expect(
            TodayModel.failureMessage(
                tasks: failedTasks, meals: failedMeals,
                nutrition: .loading, pulseError: "TEST: Still offline",
                events: .failed("TEST: Still offline")
            ) == nil)
        #expect(
            TodayModel.failureMessage(
                tasks: failedTasks, meals: failedMeals,
                nutrition: failedNutrition, pulseError: "TEST: Still offline",
                events: .loading
            ) == nil)
        #expect(
            TodayModel.failureMessage(
                tasks: failedTasks, meals: failedMeals,
                nutrition: failedNutrition, pulseError: "TEST: Still offline",
                events: .loaded([event])
            ) == nil)
    }

    @Test func pulseSharesOneReadFiltersArrivalsLocallyAndMarksCaughtUp() async throws {
        let requests = Mutex<[String]>([])
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        TodayModelStub.handler.withLock { handler in
            handler = { request in
                let path = request.url?.path ?? ""
                requests.withLock { $0.append(path) }
                switch path {
                case "/api/operations/observability.householdPulse":
                    return (200, Self.pulsePayload)
                case "/api/operations/observability.markActivitySeen":
                    return (200, Data(#"{"activitySeenAt":"2026-11-30T18:00:00.000Z"}"#.utf8))
                default:
                    return (500, Self.failurePayload)
                }
            }
        }
        let watermark = ActivityWatermarkState()
        let pulse = TodayPulseModel(client: try makeClient(), host: "localhost:3000", watermark: watermark)
        _ = await pulse.refresh()

        #expect(pulse.statusSummary(openQuestionCount: 2)?.text == "2 open questions · bank synced 3h ago")
        for count in [1, 0] {
            #expect(pulse.statusSummary(openQuestionCount: count)?.text.hasPrefix("Bank synced ") == true)
            #expect(pulse.statusSummary(openQuestionCount: count)?.tone == .ok)
        }
        #expect(pulse.hasArrivals)
        #expect(pulse.hasOtherArrivals)
        #expect(pulse.arriving(for: .mine).map(\.shipmentShortcode) == ["SHIP-4K7M"])
        #expect(pulse.arriving(for: .everyone).map(\.shipmentShortcode) == ["SHIP-4K7M", "SHIP-8N2P"])
        #expect(TodayPulseModel.receiptText(verbLabel: "Filed orders", count: 4) == "Filed 4 orders")
        #expect(TodayPulseModel.receiptText(verbLabel: "Filed orders", count: 1) == "Filed 1 order")
        #expect(pulse.freshHandledCount == 2)

        await pulse.markCaughtUp()
        #expect(pulse.freshHandledCount == 0)
        #expect(pulse.markCaughtUpError == nil)
        #expect(
            requests.withLock { $0 } == [
                "/api/operations/observability.householdPulse",
                "/api/operations/observability.markActivitySeen",
            ])
    }

    @Test func pulseRetainsDataDuringQuietHours503() async throws {
        let night = Mutex(false)
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        TodayModelStub.handler.withLock { handler in
            handler = { _ in
                if night.withLock({ $0 }) { return (503, Self.quietHoursFailurePayload) }
                return (200, Self.pulsePayload)
            }
        }
        let pulse = TodayPulseModel(
            client: try makeClient(), host: "localhost:3000", watermark: ActivityWatermarkState())
        _ = await pulse.refresh()
        night.withLock { $0 = true }
        _ = await pulse.refresh()

        #expect(pulse.data != nil)
        #expect(pulse.error == nil)
        #expect(pulse.failureForOutage == nil)
    }

    @Test func auditHistoryScopesMineEveryoneFiltersSinceAndMarksCaughtUp() async throws {
        let inputs = Mutex<[JSONValue?]>([])
        let seenCount = Mutex(0)
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        TodayModelStub.handler.withLock { handler in
            handler = { request in
                switch request.url?.path {
                case "/api/operations/auditLog.list":
                    inputs.withLock { $0.append(StubNetworking.operationInput(of: request)) }
                    return (200, Data(#"{"entries":[],"nextCursor":null}"#.utf8))
                case "/api/operations/observability.markActivitySeen":
                    seenCount.withLock { $0 += 1 }
                    return (200, Data(#"{"activitySeenAt":"2026-11-30T18:00:00.000Z"}"#.utf8))
                default:
                    return (500, Self.failurePayload)
                }
            }
        }
        let client = try makeClient()
        let watermark = ActivityWatermarkState()
        let since = try #require(DatePresentation.parse("2026-11-29T08:00:00.000Z"))
        watermark.record(seenAt: since, host: "localhost:3000")

        let history = AuditHistoryModel()
        await history.load(client: client, reset: true, sinceAt: since)
        await history.show(.everyone, client: client, sinceAt: since)
        await history.setSinceOnly(true, client: client, sinceAt: since)
        await history.markCaughtUp(client: client, host: "localhost:3000", watermark: watermark)

        let recorded = inputs.withLock { $0 }
        try #require(recorded.count == 4)
        #expect(recorded[0]?["orders"] == .string("mine"))
        #expect(recorded[1]?["orders"] == .string("everyone"))
        #expect(recorded[2]?["createdAtFrom"] == .string("2026-11-29T08:00:00.000Z"))
        #expect(recorded[3]?["createdAtFrom"] == nil)
        #expect(!history.sinceOnly)
        #expect(seenCount.withLock { $0 } == 1)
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

    @Test func aShortPageStillLeadsToEveryLaterGroup() async throws {
        let offsets = Mutex<[Int]>([])
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        TodayModelStub.handler.withLock { handler in
            handler = { request in
                let input = StubNetworking.operationInput(of: request)
                let offset = Int(input?["offset"]?.doubleValue ?? 0)
                offsets.withLock { $0.append(offset) }
                // The server left out one group it could not show, so the first page holds 49.
                let start = offset == 0 ? 1 : offset
                return (200, Self.workPage(start..<min(offset + 50, 101), total: 101, hasPriority: false))
            }
        }
        let model = TodayNeedsYouModel(client: try makeClient(), scope: .work)
        await model.refresh()
        #expect(model.groups.count == 49)
        #expect(model.hasMore)
        await model.loadMore()
        await model.loadMore()
        #expect(model.groups.map(\.clusterKey) == (1..<101).map { "group-\($0)" })
        #expect(!model.hasMore)

        // Refresh reads the same whole pages again.
        await model.refresh()
        #expect(model.groups.last?.clusterKey == "group-100")
        #expect(!model.hasMore)
        #expect(offsets.withLock { $0 } == [0, 50, 100, 0, 50, 100])
    }

    @Test func financeFilterScopesTheQueueWhileTheHouseholdBadgeStaysWhole() async throws {
        let domains = Mutex<[JSONValue?]>([])
        let alertIsOpen = Mutex(true)
        let householdFails = Mutex(false)
        defer { TodayModelStub.handler.withLock { $0 = nil } }
        TodayModelStub.handler.withLock { handler in
            handler = { request in
                let domain = StubNetworking.operationInput(of: request)?["domain"]
                domains.withLock { $0.append(domain) }
                if domain != nil { return (200, Self.workPage(1..<2, total: 1, hasPriority: false)) }
                if householdFails.withLock({ $0 }) { return (500, Self.failurePayload) }
                return (200, Self.workPage(0..<3, total: 3, hasPriority: alertIsOpen.withLock { $0 }))
            }
        }
        let model = TodayNeedsYouModel(client: try makeClient(), scope: .work)
        await model.refresh()
        #expect(model.householdBadgeCount == 1)

        await model.show(.finance)
        #expect(model.groups.map(\.clusterKey) == ["group-1"])
        #expect(model.badgeCount == 0)
        #expect(model.householdBadgeCount == 1)

        // A failed household read keeps the last count and leaves the queue alone.
        householdFails.withLock { $0 = true }
        await model.refresh()
        #expect(model.householdBadgeCount == 1)
        #expect(model.error == nil)

        // An answer elsewhere lowers the badge while the queue stays narrowed.
        householdFails.withLock { $0 = false }
        alertIsOpen.withLock { $0 = false }
        await model.refresh()
        #expect(model.householdBadgeCount == 0)
        #expect(model.groups.map(\.clusterKey) == ["group-1"])

        await model.show(nil)
        #expect(model.groups.count == 3)
        let finance = JSONValue.string("finance")
        #expect(domains.withLock { $0 } == [nil, finance, nil, finance, nil, finance, nil, nil])
    }

    nonisolated private static func workPage(_ indices: Range<Int>, total: Int, hasPriority: Bool) -> Data {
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
    nonisolated private static let quietHoursFailurePayload = Data(
        #"{"code":"SERVICE_UNAVAILABLE","message":"Quiet hours","reason":"QUIET_HOURS_SESSION_UNAVAILABLE"}"#
            .utf8)

    nonisolated private static let pulsePayload = Data(
        #"""
        {
          "meta": {
            "computedAt": "2026-11-30T17:00:00.000Z",
            "fromCache": true,
            "nightMode": false,
            "quietHoursActive": false,
            "quietHoursUntil": null
          },
          "data": {
            "caughtUpSentence": "2 open questions · bank synced 3h ago",
            "statusTone": "warn",
            "needsYouCount": 2,
            "pausedWorkCount": 0,
            "blockedProviderCount": 0,
            "retryingCount": null,
            "paidAiWeekCents": 0,
            "sourceHeartbeats": [{
              "key": "bank", "label": "Bank feed", "expectedCadence": "Weekly",
              "lastSeenAt": "2026-11-30T14:00:00.000Z", "status": "healthy",
              "detail": "Last observed 3h ago"
            }],
            "vitals": {
              "pantryRecountAgeDays": 12,
              "recipesMissingNutritionCount": 3,
              "gardenLogAgeDays": 5,
              "overdueMaintenanceTasksCount": 0,
              "moneyImportedThroughDate": "2026-11-28"
            },
            "handledDigest": {
              "sinceAt": "2026-11-29T08:00:00.000Z",
              "windowDays": 7,
              "items": [{
                "key": "orders",
                "verbLabel": "Filed orders",
                "count": 4,
                "sinceLastSeenCount": 2,
                "domain": "shopping",
                "link": "/purchases"
              }]
            },
            "arriving": [
              {
                "shipmentShortcode": "SHIP-4K7M",
                "purchaseShortcode": "PUR-4K7M",
                "vendorName": "Synthetic Garden Co",
                "carrier": "UPS",
                "trackingNumber": "1Z999AA10123456784",
                "status": "out_for_delivery",
                "statusDay": "2026-11-30",
                "outForDelivery": true,
                "delayed": false,
                "mine": true,
                "etaDate": "2026-12-01",
                "etaFrom": null,
                "etaWindow": null,
                "itemSummary": "Potting mix",
                "itemCount": 1,
                "items": [],
                "receivable": [],
                "imageUrl": null,
                "imageIsBrandMark": false,
                "carrierImageUrl": null,
                "convergence": {
                  "hasEmail": true, "hasShop": true, "hasCharge": false, "delivered": false
                }
              },
              {
                "shipmentShortcode": "SHIP-8N2P",
                "purchaseShortcode": "PUR-8N2P",
                "vendorName": "Synthetic Other Shop",
                "carrier": "USPS",
                "trackingNumber": null,
                "status": "in_transit",
                "statusDay": "2026-11-30",
                "outForDelivery": false,
                "delayed": false,
                "mine": false,
                "etaDate": "2026-12-02",
                "etaFrom": null,
                "etaWindow": null,
                "itemSummary": "Widget",
                "itemCount": 1,
                "items": [],
                "receivable": [],
                "imageUrl": null,
                "imageIsBrandMark": false,
                "carrierImageUrl": null,
                "convergence": {
                  "hasEmail": true, "hasShop": false, "hasCharge": false, "delivered": false
                }
              }
            ],
            "householdDeliveredToday": [],
            "whereIsMyUpdate": {
              "photoRun": null,
              "calendarFeed": {
                "publishedAt": "2026-11-30T15:30:00.000Z",
                "changeSeq": 12,
                "statusLabel": "Published to CalDAV at 7:30 AM"
              }
            }
          }
        }
        """#.utf8)

    private static func loadedTaskName(_ state: TodaySectionState<EntityReportOut>) -> String? {
        guard case .loaded(let tasks) = state else { return nil }
        for block in ReportPresentation(tasks).blocks {
            if case .records(let records) = block { return records.rows.first?.title }
        }
        return nil
    }
}
