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
}
