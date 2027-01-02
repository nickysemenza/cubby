import CubbyAPI
import CubbyKit
import CubbyKitWorkflows
import CubbyRecordUI
import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyRecords

private typealias RunStub = StubURLProtocol<RunScreenStateTests>

/// A Run's screen over its real report batch, session and client.
@Suite("Run screen freshness and photo review", .timeLimit(.minutes(1)), .serialized)
@MainActor
struct RunScreenStateTests {
    private nonisolated static let id = "RUN-2345"

    /// What the stubbed server says about the Run now.
    private nonisolated struct Server: Sendable {
        var status = "running"
        var purpose = "mail_import"
        var revision = "r1"
        var failedSteps = 0
        var reviewStatus = 200
        var photos: [JSONValue] = []
        var detailStatus = 200
    }

    private nonisolated final class Box: Sendable {
        private let value: Mutex<Server>
        init(_ server: Server) { value = Mutex(server) }
        var server: Server {
            get { value.withLock { $0 } }
            set { value.withLock { $0 = newValue } }
        }
    }

    private nonisolated static func data(_ value: JSONValue) -> Data {
        try! JSONEncoder().encode(value)
    }

    private nonisolated static func commands(_ server: Server) -> JSONValue {
        guard server.status == "running" else { return [] }
        return [
            [
                "id": "cancel", "label": "Stop run", "description": "Stops it.",
                "tone": "destructive", "confirm": true, "revision": .string(server.revision),
            ]
        ]
    }

    private nonisolated static func fields(_ server: Server) -> [String: JSONValue] {
        [
            "id": .string(id), "purpose": .string(server.purpose), "status": .string(server.status),
            "availableCommands": commands(server),
        ]
    }

    private nonisolated static func report(_ server: Server, slot: JSONValue) -> JSONValue {
        let line = "1 done · \(server.failedSteps) failed · 0 skipped"
        let blocks: JSONValue =
            slot != "run.steps"
            ? []
            : [
                [
                    "kind": "records", "empty": "",
                    "rows": [
                        [
                            "entity": nil, "id": nil, "title": "Read", "trailing": nil, "key": "s1",
                            "badges": [], "lines": [["text": .string(line)]], "commands": [],
                        ]
                    ],
                ]
            ]
        return [
            "slot": slot,
            "report": [
                "blocks": blocks, "live": .bool(server.status == "running"),
                "status": .string(server.status),
            ],
        ]
    }

    private func start(_ server: Server) throws -> (Box, CubbyClient) {
        let box = Box(server)
        RunStub.handler.withLock {
            $0 = { request in
                let now = box.server
                switch request.url?.lastPathComponent {
                case "entityReport.getMany":
                    let slots = StubNetworking.operationInput(of: request)?["slots"]?.arrayValue ?? []
                    return (
                        200, Self.data(["reports": .array(slots.map { Self.report(now, slot: $0) })])
                    )
                case "run.workSnapshot":
                    var raw = Self.fields(now)
                    raw["runId"] = .string(Self.id)
                    raw["operations"] = []
                    let isEnded = now.status == "failed" || now.status == "completed"
                    let awaitsPhoto = now.purpose == "photo_inventory" && isEnded
                    raw["presentation"] = [
                        "isEnded": .bool(isEnded),
                        "isFailedOrStopped": .bool(now.status == "failed"),
                        "isLive": .bool(now.status == "running"),
                        "stageLabel": .string(now.status.capitalized),
                        "failureNotice": .null,
                        "notices": [],
                        "handoffs": [],
                        "orderedWorkSlots": [],
                        "emptyWorkOutcome": .null,
                        "emptyPhotoBatchMessage": awaitsPhoto && now.photos.isEmpty
                            ? .string("No photos have been uploaded for this batch.") : .null,
                        "shouldShowPhotoProgress": .bool(
                            now.purpose == "photo_inventory"
                                && (!awaitsPhoto || !now.photos.isEmpty)),
                        "awaitsPhotoReview": .bool(awaitsPhoto),
                        "commandPlacement": ["barIds": [], "menuIds": []],
                        "blocks": [],
                    ]
                    return (200, Self.data(.object(raw)))
                case "photoImport.review":
                    guard now.reviewStatus == 200 else { return (now.reviewStatus, Data()) }
                    return (
                        200,
                        Self.data([
                            "review": [
                                "runId": .string(Self.id), "runStatus": .string(now.status),
                                "proposals": [], "unassignedImageIds": [],
                            ],
                            "images": .array(now.photos),
                            "lifecycle": [
                                "processor": "cubby", "phase": "ready_for_handoff",
                                "plannedImageCount": 0, "openBatchCount": 0,
                                "finalizedImageCount": 0, "describedImageCount": 0,
                                "failedImageIds": [], "skippedImageCount": 0,
                                "proposedGroupCount": 0, "committedGroupCount": 0,
                                "dispatchError": nil,
                            ],
                        ])
                    )
                default: return (400, Data())
                }
            }
        }
        let store = InMemorySessionTokenStore()
        try store.save(.bearer("tok"), for: "localhost:3000")
        let client = CubbyClient(
            baseURL: URL(string: "http://localhost:3000")!,
            credentials: CredentialProvider(host: "localhost:3000", store: store),
            session: RunStub.session(parking: true))
        return (box, client)
    }

    /// The screen as it stands after its first detail read, before any poll.
    private func opened(_ box: Box, _ client: CubbyClient) async -> RunScreenState {
        let state = RunScreenState(runID: Self.id) { RunConsoleSession() }
        await readRow(state, box)
        state.batch = state.reportBatches.batch(
            service: client, id: Self.id, shownStatus: state.status)
        return state
    }

    private func readRow(_ state: RunScreenState, _ box: Box) async {
        await state.refreshDetail {
            guard box.server.detailStatus == 200 else { throw URLError(.timedOut) }
            return EntityCatalog[.run].row(from: .object(Self.fields(box.server)))
        }
    }

    /// One completed poll, as the screen handles it. Returns how often it re-read the row,
    /// refreshed the snapshot, and finished the Run.
    private func poll(
        _ state: RunScreenState, _ box: Box, client: CubbyClient? = nil
    ) async throws -> (rows: Int, snapshots: Int, finished: Int) {
        let batch = try #require(state.batch)
        await batch.refresh()
        #expect(batch.loadError == nil)
        var rows = 0
        var snapshots = 0
        var finished = 0
        await state.handlePollTick(
            refreshPhoto: {
                if let client { await state.session.refresh(runID: Self.id, client: client) }
            },
            refreshRowOnly: {
                rows += 1
                await readRow(state, box)
            },
            refreshSnapshot: {
                snapshots += 1
                if let client { await state.session.refresh(runID: Self.id, client: client) }
            },
            refreshFinished: { finished += 1 })
        return (rows, snapshots, finished)
    }

    private func offered(_ state: RunScreenState) -> [RunCommand] {
        state.composedRow().map { RunCommand.decodeList(from: $0.raw) } ?? []
    }

    @Test("A Run that ends before its first report batch drops its commands and finishes once")
    func firstBatchCompletion() async throws {
        defer { RunStub.handler.withLock { $0 = nil } }
        let (box, client) = try start(Server())
        let state = await opened(box, client)
        #expect(offered(state).map(\.id) == ["cancel"])
        state.confirmingCommand = offered(state).first

        box.server.status = "completed"
        let first = try await poll(state, box)
        #expect(state.batch?.live == false)
        #expect(first.rows == 1)
        #expect(first.finished == 1)
        #expect(state.status == "completed")
        #expect(offered(state).isEmpty)
        state.closeOutdatedConfirmation(offered: offered(state))
        #expect(state.confirmingCommand == nil)

        // The finished Run has nothing left to re-read.
        let second = try await poll(state, box)
        #expect(second.rows == 0)
        #expect(second.finished == 0)
    }

    @Test("A failed step re-reads the commands without a status change; an idle poll does not")
    func commandsFollowFailedSteps() async throws {
        defer { RunStub.handler.withLock { $0 = nil } }
        let (box, client) = try start(Server())
        let state = await opened(box, client)
        _ = try await poll(state, box)
        #expect(try await poll(state, box).rows == 0)
        state.confirmingCommand = offered(state).first

        box.server.failedSteps = 1
        box.server.revision = "r2"
        #expect(try await poll(state, box).rows == 1)
        #expect(state.status == "running")
        #expect(offered(state).first?.revision == "r2")
        // The open confirmation was offered against r1.
        state.closeOutdatedConfirmation(offered: offered(state))
        #expect(state.confirmingCommand == nil)
    }

    @Test("A row read that fails is asked for again on the next poll, and keeps the old row")
    func failedRowReadIsRetried() async throws {
        defer { RunStub.handler.withLock { $0 = nil } }
        let (box, client) = try start(Server())
        let state = await opened(box, client)
        _ = try await poll(state, box)
        box.server.failedSteps = 1
        box.server.revision = "r2"
        box.server.detailStatus = 500
        #expect(try await poll(state, box).rows == 1)
        #expect(state.detailError != nil)
        #expect(offered(state).first?.revision == "r1")
        box.server.detailStatus = 200
        #expect(try await poll(state, box).rows == 1)
        #expect(state.detailError == nil)
        #expect(offered(state).first?.revision == "r2")
    }

    @Test("The newest read wins each field, whichever of the detail and the snapshot it is")
    func newestReadWins() async throws {
        defer { RunStub.handler.withLock { $0 = nil } }
        let (box, client) = try start(Server())
        let state = await opened(box, client)
        await state.session.refresh(runID: Self.id, client: client)
        #expect(state.session.error == nil)

        // The snapshot is now older than the detail read.
        box.server.status = "completed"
        await readRow(state, box)
        #expect(state.composedRow()?.raw["status"] == "completed")
        #expect(offered(state).isEmpty)

        // And a newer snapshot wins again.
        box.server.status = "running"
        box.server.revision = "r3"
        await state.session.refresh(runID: Self.id, client: client)
        #expect(state.composedRow()?.raw["status"] == "running")
        #expect(offered(state).first?.revision == "r3")

        // A detail read sent before the one on screen changes nothing.
        let shown = state.detail
        let stale = try #require(
            EntityCatalog[.run].row(from: [
                "id": .string(Self.id), "purpose": "mail_import", "status": "failed",
            ]))
        state.receive(stale, sentAt: .now - .seconds(60))
        #expect(state.detail == shown)
    }

    @Test("A stopped photo Run says it has no photos only once its review answers")
    func photoReviewPendingFailedAndEmpty() async throws {
        defer { RunStub.handler.withLock { $0 = nil } }
        let (box, client) = try start(
            Server(status: "failed", purpose: "photo_inventory", reviewStatus: 400))
        let state = await opened(box, client)
        func message() throws -> String? {
            RunWorkPresentation.emptyPhotoBatchMessage(
                in: try #require(state.composedRow()).raw,
                photos: RunPhotoReview(session: state.session),
                presentation: state.session.snapshot?.presentation)
        }
        #expect(RunPhotoReview(session: state.session) == .pending)
        #expect(try message() == nil)

        await state.session.refresh(runID: Self.id, client: client)
        #expect(RunPhotoReview(session: state.session) == .failed)
        #expect(try message() == nil)

        box.server.reviewStatus = 200
        await state.session.refresh(runID: Self.id, client: client)
        #expect(state.session.error == nil)
        #expect(RunPhotoReview(session: state.session) == .loaded(hasPhotos: false))
        #expect(try message() == "No photos have been uploaded for this batch.")
    }

    @Test("Non-photo Run refreshes snapshot presentation when it moves or ends, not on idle polls")
    func nonPhotoRunRefreshesSnapshotOnMoveAndEnd() async throws {
        defer { RunStub.handler.withLock { $0 = nil } }
        let (box, client) = try start(Server())
        let state = await opened(box, client)
        await state.session.refresh(runID: Self.id, client: client)
        #expect(state.session.snapshot?.presentation?.isLive == true)

        // First live poll refreshes once; subsequent idle poll skips both row and snapshot.
        let first = try await poll(state, box, client: client)
        #expect(first.rows == 1)
        #expect(first.snapshots == 1)
        let idle = try await poll(state, box, client: client)
        #expect(idle.rows == 0)
        #expect(idle.snapshots == 0)

        // A failing step moves command state -> refreshes row and snapshot once.
        box.server.failedSteps = 1
        box.server.revision = "r2"
        let moved = try await poll(state, box, client: client)
        #expect(moved.rows == 1)
        #expect(moved.snapshots == 1)

        // Finishing updates snapshot.presentation live without double-refreshing.
        box.server.status = "failed"
        let ended = try await poll(state, box, client: client)
        #expect(ended.rows == 1)
        #expect(ended.snapshots == 1)
        #expect(ended.finished == 1)
        #expect(state.session.snapshot?.presentation?.isEnded == true)
        #expect(state.session.snapshot?.presentation?.isFailedOrStopped == true)
    }

    @Test("Photo Run does not double-refresh snapshot on poll tick")
    func photoRunDoesNotDoubleRefreshSnapshot() async throws {
        defer { RunStub.handler.withLock { $0 = nil } }
        let (box, client) = try start(Server(purpose: "photo_inventory"))
        let state = await opened(box, client)
        await state.session.refresh(runID: Self.id, client: client)
        #expect(state.session.snapshot?.purpose == .photoInventory)

        box.server.status = "completed"
        let tick = try await poll(state, box, client: client)
        #expect(tick.rows == 1)
        #expect(tick.snapshots == 0)
        #expect(tick.finished == 1)
        #expect(state.session.snapshot?.presentation?.isEnded == true)
    }
}
