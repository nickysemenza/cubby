import CubbyKit
import Foundation
import Testing

@testable import CubbyRecords

@Suite("Run record and report ownership")
@MainActor
struct RunOwnershipRegressionTests {
    private let runID = "RUN-2345"
    private let otherRunID = "RUN-2346"

    private func client() -> CubbyClient {
        CubbyClient(
            baseURL: URL(string: "https://example.invalid")!,
            credentials: CredentialProvider(host: "example.invalid", store: InMemorySessionTokenStore()))
    }

    private func row(status: String) throws -> EntityRow {
        try #require(
            EntityCatalog[.run].row(from: [
                "id": .string(runID), "purpose": "mail_import", "status": .string(status),
            ]))
    }

    @Test func anOldReadCannotSettleAfterSwitchingAwayAndBack() async throws {
        let state = RunScreenState(runID: runID)
        let oldRow = try row(status: "running")
        await state.refreshDetail {
            state.switchRun(to: otherRunID)
            state.switchRun(to: runID)
            return oldRow
        }
        #expect(state.detail == nil)
    }

    @Test func aCommandRequiresItsSessionAndCurrentRevision() throws {
        let state = RunScreenState(runID: runID)
        let firstSession = state.session
        func offer(revision: String) throws -> RunCommand {
            let row = try #require(
                EntityCatalog[.run].row(from: [
                    "id": .string(runID), "purpose": "mail_import", "status": "running",
                    "availableCommands": [
                        [
                            "id": "cancel", "label": "Stop run", "description": "Stops it.",
                            "tone": "destructive", "confirm": true, "revision": .string(revision),
                        ]
                    ],
                ]))
            state.receive(row, sentAt: .now)
            return try #require(RunCommand.decodeList(from: row.raw).first)
        }
        let stale = try offer(revision: "r1")
        #expect(state.canExecute(stale, from: firstSession))
        let revised = try offer(revision: "r2")
        #expect(!state.canExecute(stale, from: firstSession))
        #expect(state.canExecute(revised, from: firstSession))

        state.switchRun(to: otherRunID)
        state.switchRun(to: runID)
        _ = try offer(revision: "r2")
        #expect(!state.canExecute(revised, from: firstSession))
        #expect(state.canExecute(revised, from: state.session))
    }

    @Test func reportSlotsRequireTheRightRunAndSlotAndKeepDeferredReadsLazy() {
        let page = RecordPageLoadStore(descriptor: EntityCatalog[.run], recordID: runID)
        let client = client()
        let wrongRun = ReportBatchModel(id: otherRunID, slots: [.runSteps], service: client)
        let wrongSlot = ReportBatchModel(id: runID, slots: [.runSteps], service: client)
        let store = ReportBatchStore()
        let matching = store.batch(service: client, id: runID, shownStatus: nil)
        #expect(page.resolveReportBatch(for: .runSteps, reportBatch: wrongRun) == nil)
        #expect(page.resolveReportBatch(for: .runDiagnostics, reportBatch: wrongSlot) == nil)
        #expect(
            page.resolveReportBatch(for: .runSteps, reportBatch: wrongRun, reportBatches: store) === matching)
        #expect(store.existingBatch(for: .runDiagnostics, id: runID) == nil)

        let state = RunScreenState(runID: runID)
        state.batch = wrongRun
        #expect(state.batch == nil)
    }

    @Test func anActiveReadDuringCompletionPreservesTheNextCompletion() async throws {
        let state = RunScreenState(runID: runID)
        let client = client()
        state.batch = ReportBatchModel(id: runID, slots: [.runSteps], service: client)
        let active = try row(status: "running")
        let ended = try row(status: "completed")
        let start = ContinuousClock.now
        state.receive(active, sentAt: start)
        state.receive(ended, sentAt: start + .seconds(1))
        var finishes = 0
        await state.handlePollTick(
            refreshPhoto: {}, refreshRowOnly: {},
            refreshFinished: {
                finishes += 1
                state.receive(active, sentAt: start + .seconds(2))
            })
        state.receive(ended, sentAt: start + .seconds(3))
        await state.handlePollTick(
            refreshPhoto: {}, refreshRowOnly: {},
            refreshFinished: { finishes += 1 })
        #expect(finishes == 2)
    }
}
