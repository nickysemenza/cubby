import Foundation

/// One command a Run accepts from the signed-in member, as projected by the server in
/// `availableCommands`. Clients render this list directly and never infer eligibility from Run
/// status or purpose.
public struct RunCommand: Codable, Hashable, Sendable, Identifiable {
    public enum Tone: String, Codable, Hashable, Sendable {
        case primary
        case outline
        case destructive
    }

    public let id: String
    public let label: String
    /// One sentence explaining what the command will do.
    public let description: String
    public let tone: Tone
    /// When true, the UI collects an explicit confirmation before sending `run.command`.
    public let confirm: Bool
    /// Changes with the Run's status, attempt, dispatch, successor and targets. An open confirm
    /// step closes when this changes, and `run.command` refuses an outdated revision.
    public let revision: String

    public init(
        id: String,
        label: String,
        description: String,
        tone: Tone,
        confirm: Bool,
        revision: String
    ) {
        self.id = id
        self.label = label
        self.description = description
        self.tone = tone
        self.confirm = confirm
        self.revision = revision
    }

    /// Decodes `availableCommands` from a Run detail or snapshot JSON object; returns empty when
    /// absent (no member context or older payload).
    public static func decodeList(from raw: JSONValue) -> [RunCommand] {
        guard let value = raw["availableCommands"], value != .null else { return [] }
        return (try? value.decoded([RunCommand].self)) ?? []
    }
}

/// The outcome of invoking `run.command`.
public struct RunCommandOutcome: Equatable, Sendable {
    /// Non-nil when the command started or returned a successor Run to open.
    public let successorID: String?

    public init(successorID: String?) {
        self.successorID = successorID
    }
}

/// Executes `run.command` with a command id and revision through any `ReportServing` client.
public enum RunCommandRunner {
    public static func execute(
        runID: String,
        command: RunCommand,
        service: any ReportServing
    ) async throws -> RunCommandOutcome {
        let body: JSONValue = [
            "runId": .string(runID),
            "command": .string(command.id),
            "revision": .string(command.revision),
        ]
        let response = try await service.executeCommand(operation: "run.command", body: body)
        let successorID = try JSONRead(value: response, context: "run.command")
            .optionalString("successor.publicId")
        return RunCommandOutcome(successorID: successorID)
    }

    /// True when an open confirmation dialog for `confirming` must close because `commands` no
    /// longer offers that command at the same revision.
    public static func shouldCloseConfirmation(
        confirming: RunCommand?,
        available commands: [RunCommand]
    ) -> Bool {
        guard let confirming else { return false }
        guard let current = commands.first(where: { $0.id == confirming.id }) else { return true }
        return current.revision != confirming.revision
    }
}
