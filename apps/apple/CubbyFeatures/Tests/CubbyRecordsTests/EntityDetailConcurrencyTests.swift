import CubbyDesignSystem
import CubbyKit
import Dispatch
import Foundation
import Synchronization
import Testing

@testable import CubbyRecordUI
@testable import CubbyRecords

/// Deterministic suspension point so concurrency tests prove overlapping requests without sleeping.
private nonisolated final class TestGate: Sendable {
    private struct Parked {
        let id: Int
        let continuation: CheckedContinuation<Void, any Error>
    }
    private struct Watcher {
        let id: Int
        let count: Int
        let continuation: CheckedContinuation<Void, Never>
    }
    private struct State {
        var isOpen = false
        var arrived = 0
        var nextID = 0
        var parked: [Parked] = []
        var watchers: [Watcher] = []

        mutating func arrive() -> [CheckedContinuation<Void, Never>] {
            arrived += 1
            let ready = watchers.filter { $0.count <= arrived }.map(\.continuation)
            watchers.removeAll { $0.count <= arrived }
            return ready
        }
    }

    private let state = Mutex(State())

    func hold() async {
        let id = state.withLock { state -> Int in
            state.nextID += 1
            return state.nextID
        }
        try? await withCheckedThrowingContinuation {
            (continuation: CheckedContinuation<Void, any Error>) in
            let (ready, immediate) = state.withLock {
                state -> ([CheckedContinuation<Void, Never>], Bool) in
                let ready = state.arrive()
                if state.isOpen { return (ready, true) }
                state.parked.append(Parked(id: id, continuation: continuation))
                return (ready, false)
            }
            for watcher in ready { watcher.resume() }
            if immediate { continuation.resume() }
        }
    }

    func holdBlocking() {
        let semaphore = DispatchSemaphore(value: 0)
        Task {
            await hold()
            semaphore.signal()
        }
        semaphore.wait()
    }

    func arrivals(_ count: Int) async {
        let id = state.withLock { state -> Int in
            state.nextID += 1
            return state.nextID
        }
        await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                let reached = state.withLock { state in
                    guard state.arrived < count, !Task.isCancelled else { return true }
                    state.watchers.append(Watcher(id: id, count: count, continuation: continuation))
                    return false
                }
                if reached { continuation.resume() }
            }
        } onCancel: {
            let watcher = state.withLock { state in
                state.watchers.firstIndex { $0.id == id }.map { state.watchers.remove(at: $0) }
            }
            watcher?.continuation.resume()
        }
    }

    func open() {
        let released = state.withLock { state in
            state.isOpen = true
            defer { state.parked = [] }
            return state.parked
        }
        for parked in released { parked.continuation.resume() }
    }
}

private nonisolated final class DetailStubProtocol: URLProtocol, @unchecked Sendable {
    typealias Handler = @Sendable (URLRequest) -> (Int, Data)

    static let handler = Mutex<Handler?>(nil)

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let handler = Self.handler.withLock({ $0 }) else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let target = self
        DispatchQueue.global().async {
            let (status, payload) = handler(target.request)
            let wrapped = Self.wrapOperation(request: target.request, status: status, payload: payload)
            let response = HTTPURLResponse(
                url: target.request.url!, statusCode: status, httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json"]
            )!
            target.client?.urlProtocol(target, didReceive: response, cacheStoragePolicy: .notAllowed)
            target.client?.urlProtocol(target, didLoad: wrapped)
            target.client?.urlProtocolDidFinishLoading(target)
        }
    }

    override func stopLoading() {}

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [self]
        return URLSession(configuration: configuration)
    }

    static func requestBody(_ request: URLRequest) -> Data? {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return nil }
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 4096)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            if count <= 0 { return count == 0 ? data : nil }
            data.append(contentsOf: buffer.prefix(count))
        }
    }

    static func operationInput(_ request: URLRequest) -> JSONValue? {
        guard let data = requestBody(request),
            let envelope = try? JSONDecoder().decode(JSONValue.self, from: data)
        else { return nil }
        return envelope["input"]
    }

    private static func wrapOperation(request: URLRequest, status: Int, payload: Data) -> Data {
        guard (200..<300).contains(status),
            let object = try? JSONSerialization.jsonObject(with: payload, options: [.fragmentsAllowed])
        else { return payload }
        return
            (try? JSONSerialization.data(
                withJSONObject: ["ok": true, "data": object], options: [.fragmentsAllowed])) ?? payload
    }
}

@Suite("Entity detail concurrency and lens gating", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct EntityDetailConcurrencyTests {
    private func makeClient() throws -> CubbyClient {
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let credentials = CredentialProvider(host: "localhost:3000", store: store)
        return CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: credentials,
            session: DetailStubProtocol.session())
    }

    private func purchaseRowWithQualityGap(id: String = "PUR-4K7M") throws -> EntityRow {
        let raw: JSONValue = [
            "id": .string(id),
            "name": "Synthetic order",
            "dataQuality": ["status": "needs_data"],
        ]
        return try #require(EntityCatalog[.purchase].row(from: raw))
    }

    private static func emptyConnectedPreviewData() -> Data {
        Data(
            """
            {"views":[{"viewKey":"entity:product","evidence":false,"title":"Products","targetEntity":"product","totalCount":2,"items":[]}]}
            """.utf8)
    }

    private static func qualityExplanationData(entity: String, id: String) -> Data {
        Data(
            """
            {
              "subject":{"entityKind":"\(entity)","entityId":"\(id)"},
              "field":"dataQuality",
              "label":"Data quality",
              "envelope":{"status":"needs_data"},
              "evaluatedAt":"2026-04-01T12:00:00.000Z",
              "qualityBreakdown":{
                "passed":3,"missing":1,"exempt":0,"score":75,"status":"needs_data",
                "weightedScore":75,"scoreCap":null,"expectedWeight":4,"satisfiedWeight":3,
                "summary":"1 gap","checks":[]
              },
              "rule":{"id":"quality","revision":1,"description":"Quality check"},
              "sources":[],
              "resolutionEvidence":null,
              "truncated":false,
              "actions":[]
            }
            """.utf8)
    }

    private nonisolated static func listPageData(totalCount: Int) -> Data {
        Data(
            """
            {"items":[],"meta":{"pageIndex":0,"pageSize":50,"totalCount":\(totalCount),"hasNextPage":false}}
            """.utf8)
    }

    @Test func summaryLensSkipsFullRecordSidecarsAndSwitchingLoadsThemConcurrently() async throws {
        defer { DetailStubProtocol.handler.withLock { $0 = nil } }

        let gate = TestGate()
        let operations = Mutex<[String]>([])
        let previewData = Self.emptyConnectedPreviewData()
        let qualityData = Self.qualityExplanationData(entity: "purchase", id: "PUR-4K7M")

        DetailStubProtocol.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                operations.withLock { $0.append(op) }
                gate.holdBlocking()
                if op == "entity.connectedRecordsPreview" {
                    return (200, previewData)
                }
                return (200, qualityData)
            }
        }

        let client = try makeClient()
        let row = try purchaseRowWithQualityGap()
        let connected = ConnectedRecordsPreviewModel(
            source: EntityRef(entity: .purchase, id: row.id), client: client)
        let quality = DetailQualityModel(
            subject: EntityRef(entity: .purchase, id: row.id), client: client)
        var state = FullRecordSidecarState()

        // Summary lens: P1 Purchase, P4 Meal, and P5 Inventory default to Summary.
        #expect(EntityCatalog[.purchase].presentation.detailDefaultLens == .summary)
        #expect(EntityCatalog[.meal].presentation.detailDefaultLens == .summary)
        #expect(EntityCatalog[.inventory].presentation.detailDefaultLens == .summary)
        #expect(state.action(for: row.id, showsFullRecord: false) == nil)
        #expect(operations.withLock { $0 }.isEmpty)

        // Switching Summary -> Full Record must trigger connectedRecords and quality concurrently.
        let action = try #require(state.action(for: row.id, showsFullRecord: true))
        #expect(action == .loadInitial)

        let loadTask = Task {
            await EntityDetailConcurrency.loadFullRecordSidecars(
                connectedRecords: connected,
                quality: quality,
                row: row,
                refreshing: action == .refresh)
        }

        // Both HTTP calls must be in flight simultaneously before either is released.
        await gate.arrivals(2)
        gate.open()
        await loadTask.value

        #expect(connected.error == nil)
        #expect(quality.error == nil)
        #expect(connected.preview?.views.first?.totalCount == 2)
        #expect(quality.checkCount == 0)
        #expect(
            Set(operations.withLock { $0 })
                == Set(["entity.connectedRecordsPreview", "fieldExplanation.explain"]))

        state.markLoaded(rowID: row.id)
        // Re-entering Full Record without an intervening refresh performs no redundant fetch.
        #expect(state.action(for: row.id, showsFullRecord: true) == nil)

        // Refreshing while in Summary marks the sidecars stale without fetching them.
        state.markStaleIfLoaded()
        #expect(state.action(for: row.id, showsFullRecord: false) == nil)
        #expect(state.action(for: row.id, showsFullRecord: true) == .refresh)
    }

    @Test func purchaseSummaryLoadsAllRelationSectionsInOneParallelWaveWithIdenticalCounts()
        async throws
    {
        defer { DetailStubProtocol.handler.withLock { $0 = nil } }

        let descriptor = EntityCatalog[.purchase]
        let expectedCountsByTarget: [String: Int] = [
            "expense": 4,
            "product": 3,
            "financialAccount": 1,
            "email": 2,
            "shipment": 0,
            "inventory": 5,
            "shopOrder": 0,
        ]

        // 1) Parallel load behind a gate that requires every relation section to be in flight at once.
        let gate = TestGate()
        let parallelSections = RelationSectionModel.sections(
            of: descriptor, recordID: "PUR-4K7M", client: try makeClient())
        #expect(parallelSections.count == 7)

        DetailStubProtocol.handler.withLock { handler in
            handler = { request in
                let target = DetailStubProtocol.operationInput(request)?["entity"]?.stringValue ?? ""
                gate.holdBlocking()
                return (200, Self.listPageData(totalCount: expectedCountsByTarget[target] ?? 0))
            }
        }

        let parallelTask = Task {
            await EntitySummaryView.loadRelationSections(parallelSections)
        }
        await gate.arrivals(parallelSections.count)
        gate.open()
        await parallelTask.value

        // 2) Reference serial load with the exact same stubbed responses.
        let serialSections = RelationSectionModel.sections(
            of: descriptor, recordID: "PUR-4K7M", client: try makeClient())
        DetailStubProtocol.handler.withLock { handler in
            handler = { request in
                let target = DetailStubProtocol.operationInput(request)?["entity"]?.stringValue ?? ""
                return (200, Self.listPageData(totalCount: expectedCountsByTarget[target] ?? 0))
            }
        }
        for section in serialSections {
            await section.list.loadInitial()
        }

        // Exact section-by-section count equivalence for both visible connections and bridge links.
        let parallelConnected = EntitySummaryView.connectedRows(from: parallelSections)
        let serialConnected = EntitySummaryView.connectedRows(from: serialSections)
        #expect(parallelConnected == serialConnected)
        #expect(parallelConnected.map(\.count) == [4, 3, 1, 2, 5])

        let parallelBridge = EntitySummaryView.bridgeLinks(
            presentation: descriptor.presentation, relationSections: parallelSections)
        let serialBridge = EntitySummaryView.bridgeLinks(
            presentation: descriptor.presentation, relationSections: serialSections)
        #expect(parallelBridge == serialBridge)
    }

    @Test func refreshSecondarySkipsFullRecordWorkInSummaryAndOverlapsAllWorkInFullRecord()
        async throws
    {
        defer { DetailStubProtocol.handler.withLock { $0 = nil } }

        let descriptor = EntityCatalog[.purchase]
        let row = try purchaseRowWithQualityGap()
        let previewData = Self.emptyConnectedPreviewData()
        let qualityData = Self.qualityExplanationData(entity: "purchase", id: row.id)

        // Summary refresh: only relation section list refreshes fire, all concurrently.
        let summaryGate = TestGate()
        let summaryOps = Mutex<[String]>([])
        let summaryClient = try makeClient()
        let summarySections = RelationSectionModel.sections(
            of: descriptor, recordID: row.id, client: summaryClient)
        let summaryConnected = ConnectedRecordsPreviewModel(
            source: EntityRef(entity: .purchase, id: row.id), client: summaryClient)
        let summaryQuality = DetailQualityModel(
            subject: EntityRef(entity: .purchase, id: row.id), client: summaryClient)

        DetailStubProtocol.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                summaryOps.withLock { $0.append(op) }
                summaryGate.holdBlocking()
                return (200, Self.listPageData(totalCount: 1))
            }
        }

        let summaryRefresh = Task {
            await EntityDetailConcurrency.refreshSecondary(
                relationSections: summarySections,
                connectedRecords: nil,
                quality: nil,
                row: row,
                includeConnectionEvidence: false)
        }
        await summaryGate.arrivals(summarySections.count)
        summaryGate.open()
        await summaryRefresh.value

        #expect(summaryOps.withLock { $0 }.allSatisfy { $0 == "entity.list" })
        #expect(summaryConnected.preview == nil)
        #expect(summaryQuality.checkCount == nil)

        // Full Record refresh: all relation sections + connectedRecords + quality overlap concurrently.
        let fullGate = TestGate()
        let fullOps = Mutex<[String]>([])
        let fullClient = try makeClient()
        let fullSections = RelationSectionModel.sections(
            of: descriptor, recordID: row.id, client: fullClient)
        let fullConnected = ConnectedRecordsPreviewModel(
            source: EntityRef(entity: .purchase, id: row.id), client: fullClient)
        let fullQuality = DetailQualityModel(
            subject: EntityRef(entity: .purchase, id: row.id), client: fullClient)

        DetailStubProtocol.handler.withLock { handler in
            handler = { request in
                let op = request.url?.lastPathComponent ?? ""
                fullOps.withLock { $0.append(op) }
                fullGate.holdBlocking()
                switch op {
                case "entity.connectedRecordsPreview": return (200, previewData)
                case "fieldExplanation.explain": return (200, qualityData)
                default: return (200, Self.listPageData(totalCount: 0))
                }
            }
        }

        let fullRefresh = Task {
            await EntityDetailConcurrency.refreshSecondary(
                relationSections: fullSections,
                connectedRecords: fullConnected,
                quality: fullQuality,
                row: row,
                includeConnectionEvidence: true)
        }
        await fullGate.arrivals(fullSections.count + 2)
        fullGate.open()
        await fullRefresh.value

        let recordedOps = fullOps.withLock { $0 }
        #expect(recordedOps.contains("entity.connectedRecordsPreview"))
        #expect(recordedOps.contains("fieldExplanation.explain"))
        #expect(recordedOps.filter { $0 == "entity.list" }.count == fullSections.count)
    }
}
