import CubbyTestSupport
import Foundation
import Synchronization
import Testing

@testable import CubbyKit
@testable import CubbyKitCore

@Suite("Run commands")
struct RunCommandTests {
    private final class FakeCommandService: ReportServing {
        let calls = Mutex<[(operation: String, body: JSONValue)]>([])
        let response: JSONValue

        init(response: JSONValue = [:]) {
            self.response = response
        }

        func report(slot: ReportSlot, id: String, cursor: String?) async throws -> EntityReportOut {
            throw ReportActionError.unavailable("unused")
        }

        func reports(slots: [ReportSlot], id: String) async throws -> [(ReportSlot, EntityReportOut)] {
            throw ReportActionError.unavailable("unused")
        }

        func executeCommand(operation: String, body: JSONValue) async throws -> JSONValue {
            calls.withLock { $0.append((operation, body)) }
            return response
        }

        func commitPrepared(_ input: RunCommitPreparedInput) async throws {
            throw ReportActionError.unavailable("unused")
        }
    }

    @Test("Decodes availableCommands from Run detail JSON without status rules")
    func decodesAvailableCommands() {
        let raw: JSONValue = [
            "id": "RUN-4K7M",
            "availableCommands": [
                [
                    "id": "pause",
                    "label": "Pause",
                    "description": "Pause this run after the current step.",
                    "tone": "outline",
                    "confirm": false,
                    "revision": "rev-1",
                ],
                [
                    "id": "cancel",
                    "label": "Cancel run",
                    "description": "Stop active work immediately.",
                    "tone": "destructive",
                    "confirm": true,
                    "revision": "rev-1",
                ],
            ],
        ]
        let commands = RunCommand.decodeList(from: raw)
        #expect(commands.count == 2)
        #expect(commands[0].id == "pause")
        #expect(commands[0].tone == .outline)
        #expect(commands[0].confirm == false)
        #expect(commands[1].id == "cancel")
        #expect(commands[1].tone == .destructive)
        #expect(commands[1].confirm == true)
        #expect(commands[1].revision == "rev-1")
    }

    @Test("Executes run.command with runId, command, and revision and parses successor")
    func executesRunCommandWithRevision() async throws {
        let service = FakeCommandService(response: ["successor": ["publicId": "RUN-NEXT1"]])
        let command = RunCommand(
            id: "retry",
            label: "Retry",
            description: "Retry unresolved targets in a successor run.",
            tone: .primary,
            confirm: false,
            revision: "rev-42"
        )
        let outcome = try await RunCommandRunner.execute(
            runID: "RUN-4K7M", command: command, service: service)
        #expect(outcome == RunCommandOutcome(successorID: "RUN-NEXT1"))
        let recorded = try #require(service.calls.withLock { $0.first })
        #expect(recorded.operation == "run.command")
        #expect(recorded.body["runId"] == .string("RUN-4K7M"))
        #expect(recorded.body["command"] == .string("retry"))
        #expect(recorded.body["revision"] == .string("rev-42"))
    }

    @Test("Rejects malformed successor payloads from run.command")
    func rejectsMalformedSuccessor() async {
        let service = FakeCommandService(response: ["successor": ["publicId": 123]])
        let command = RunCommand(
            id: "restart", label: "Restart", description: "Start a fresh run.",
            tone: .outline, confirm: true, revision: "rev-2")
        await #expect(throws: (any Error).self) {
            try await RunCommandRunner.execute(
                runID: "RUN-4K7M", command: command, service: service)
        }
    }

    @Test("Open confirmation closes when revision changes or command disappears")
    func confirmationClosesOnRevisionChange() {
        let open = RunCommand(
            id: "cancel", label: "Cancel", description: "Stop work.",
            tone: .destructive, confirm: true, revision: "rev-1")
        let same = RunCommand(
            id: "cancel", label: "Cancel", description: "Stop work.",
            tone: .destructive, confirm: true, revision: "rev-1")
        let rotated = RunCommand(
            id: "cancel", label: "Cancel", description: "Stop work.",
            tone: .destructive, confirm: true, revision: "rev-2")

        #expect(!RunCommandRunner.shouldCloseConfirmation(confirming: open, available: [same]))
        #expect(RunCommandRunner.shouldCloseConfirmation(confirming: open, available: [rotated]))
        #expect(RunCommandRunner.shouldCloseConfirmation(confirming: open, available: []))
        #expect(!RunCommandRunner.shouldCloseConfirmation(confirming: nil, available: []))
    }
}
