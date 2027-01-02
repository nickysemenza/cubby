import CubbyAPI
import Foundation
import Testing

@testable import CubbyKit

@Suite("Record state role golden vectors")
struct RecordStateRoleTests {
    private struct Case: Decodable {
        let stage: String?
        let phase: String
        let stalled: Bool
        let wait: String?
        let role: String
    }
    private struct File: Decodable { let cases: [Case] }

    @Test func matchesEveryCase() throws {
        let cases = try GoldenVectors.decode(File.self, named: "record-state-role").cases
        #expect(!cases.isEmpty)
        for vector in cases {
            let stage = try vector.stage.map { try #require(KernelStage(rawValue: $0)) }
            let phase = try #require(EntityPhase(rawValue: vector.phase))
            let state = RecordState(
                option: LabeledOption(value: "state", label: "State", phase: phase, stage: stage),
                reason: nil, waitReason: vector.wait, waitLabel: nil, jobs: nil, stalled: vector.stalled)
            #expect(state.role.rawValue == vector.role, "\(vector)")
        }
    }

    @Test func aBatchReadsTheServersLeadStateAndFailures() throws {
        let json = """
            {
              "parentId": null, "value": "mail_import", "count": 3,
              "phases": { "active": 1, "finished": 2 }, "states": { "unlisted": 3 },
              "latestActivity": null,
              "summary": {
                "title": "3 Email imports", "states": "3 unlisted", "leadState": "unlisted",
                "failedCount": 1
              }
            }
            """
        let batch = try JSONDecoder().decode(ListBatch.self, from: Data(json.utf8))
        let run = EntityCatalog[.run]
        // An option the roster does not name reads as finished.
        #expect(run.leadState(of: batch)?.role == .ended)
        #expect(run.leadState(of: batch)?.label == "unlisted")
        #expect(run.progress(of: batch).failed == 1)
    }

    @Test func detailAndListPresentationsDecodeServerStateAndProgress() throws {
        let detailJSON = """
            {
              "actions": ["edit"],
              "sections": [],
              "recordState": {
                "value": "running",
                "label": "Stalled",
                "phase": "active",
                "role": "stalled",
                "tone": "warning",
                "filled": true,
                "trailing": "Waiting on worker",
                "jobs": "2 backing off",
                "stalled": true,
                "summary": "Stalled · Waiting on worker"
              },
              "recordProgress": {
                "done": 3,
                "failed": 1,
                "active": 0,
                "stalled": 0,
                "queued": 2,
                "total": 6,
                "unit": "orders",
                "label": "3 of 6 orders",
                "track": {
                  "kind": "segments",
                  "segments": [
                    {"state": "done", "label": "Order 1"},
                    {"state": "failed", "label": "Order 2"}
                  ]
                }
              }
            }
            """
        let detail = try JSONDecoder().decode(
            NativeDetailPresentation.self, from: Data(detailJSON.utf8))
        let row = EntityRow(
            id: "RUN-1A2B", title: "Synthetic run", subtitle: nil, imageURL: nil,
            raw: ["status": "completed"], nativePresentation: detail)
        let run = EntityCatalog[.run]

        // Server DetailPresentation overrides raw field derivation.
        let state = try #require(run.recordState(for: row))
        #expect(state.role == .stalled)
        #expect(state.label == "Stalled")
        #expect(state.trailing == "Waiting on worker")
        #expect(state.jobs == "2 backing off")

        let progress = try #require(run.recordProgress(for: row))
        #expect(progress.label == "3 of 6 orders")
        #expect(progress.done == 3)
        #expect(progress.failed == 1)
        if case .segments(let segments) = progress.track {
            #expect(segments.count == 2)
            #expect(segments[0].label == "Order 1")
        } else {
            Issue.record("Expected server segments track")
        }

        let listJSON = """
            {
              "columns": ["status"],
              "hiddenColumns": [],
              "mobile": {"title": ["name"], "subtitle": [], "meta": [], "trailing": []},
              "actions": [],
              "recordStates": {
                "RUN-9Z9Z": {
                  "value": "paused",
                  "label": "Paused",
                  "phase": "active",
                  "role": "paused",
                  "tone": "muted",
                  "filled": false,
                  "trailing": "Paused by member",
                  "jobs": null,
                  "stalled": false,
                  "summary": "Paused · Paused by member"
                }
              }
            }
            """
        let list = try JSONDecoder().decode(
            NativeListPresentation.self, from: Data(listJSON.utf8))
        let listRow = EntityRow(
            id: "RUN-9Z9Z", title: "Synthetic run", subtitle: nil, imageURL: nil, raw: [:])
        let listState = try #require(run.recordState(for: listRow, listPresentation: list))
        #expect(listState.role == .paused)
        #expect(listState.label == "Paused")
        #expect(listState.trailing == "Paused by member")

        // When nativePresentation is present, nil recordState/recordProgress stays authoritative.
        let emptyDetail = NativeDetailPresentation(actions: ["edit"], sections: [])
        let emptyDetailRow = EntityRow(
            id: "RUN-EMPTY", title: "Synthetic run", subtitle: nil, imageURL: nil,
            raw: ["displayStatus": "completed", "status": "completed"],
            nativePresentation: emptyDetail)
        #expect(run.recordState(in: emptyDetailRow.raw)?.label == "Completed")
        #expect(run.recordState(for: emptyDetailRow) == nil)
        #expect(run.recordProgress(for: emptyDetailRow) == nil)

        // Rows absent from page 1's listPresentation.recordStates (page 2+, tree children) fall
        // back to raw field derivation instead of dropping status pills.
        let unlistedListRow = EntityRow(
            id: "RUN-MISSING", title: "Synthetic run", subtitle: nil, imageURL: nil,
            raw: ["displayStatus": "completed", "status": "completed"])
        let fallbackState = try #require(
            run.recordState(for: unlistedListRow, listPresentation: list))
        #expect(fallbackState.role == .done)
        #expect(fallbackState.label == "Completed")
    }
}
