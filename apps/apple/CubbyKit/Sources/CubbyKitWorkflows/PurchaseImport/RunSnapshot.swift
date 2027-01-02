import CubbyAPI
import CubbyKitCore
import Foundation

/// Server-composed presentation attached to `run.workSnapshot` (`packages/schemas/src/run-presentation.ts`).
public struct RunSnapshotPresentation: Decodable, Hashable, Sendable {
    public struct FailureNotice: Decodable, Hashable, Sendable {
        public let title: String
        public let detail: String?

        public init(title: String, detail: String? = nil) {
            self.title = title
            self.detail = detail
        }
    }

    public struct Notice: Decodable, Hashable, Sendable {
        public struct WebHandoff: Decodable, Hashable, Sendable {
            public let label: String
            public let section: String
        }

        public let id: String
        public let tone: String
        public let title: String
        public let message: String?
        public let footnote: String?
        public let commandIds: [String]
        public let webHandoff: WebHandoff?
    }

    public struct Handoff: Decodable, Hashable, Sendable {
        public let id: String
        public let label: String
        public let section: String
    }

    public struct CommandPlacement: Decodable, Hashable, Sendable {
        public let barIds: [String]
        public let menuIds: [String]
    }

    public let isEnded: Bool
    public let isFailedOrStopped: Bool
    public let isLive: Bool
    public let stageLabel: String
    public let failureNotice: FailureNotice?
    public let notices: [Notice]
    public let handoffs: [Handoff]
    public let orderedWorkSlots: [ReportSlot]
    public let emptyWorkOutcome: String?
    public let emptyPhotoBatchMessage: String?
    public let shouldShowPhotoProgress: Bool
    public let awaitsPhotoReview: Bool
    public let commandPlacement: CommandPlacement
    public let blocks: [ReportBlock]
}

/// Consumer metadata over the frozen wire document. Reports and `presentation` own Run content;
/// this seam reads routing, observation, and the additive server presentation.
public struct RunSnapshot: Codable, Sendable {
    public let raw: JSONValue
    public let runID: String
    public let purpose: RunPurpose
    public let status: RunStatus
    public let operationErrors: [String]
    public let presentation: RunSnapshotPresentation?

    public init(_ raw: JSONValue) throws {
        let reader = JSONRead(value: raw, context: "Run snapshot")
        runID = try reader.string("runId")
        let purpose = RunPurpose(rawValue: try reader.string("purpose"))
        guard RunPurpose.allCases.contains(purpose) else {
            throw reader.malformed("purpose", expected: "a Run purpose")
        }
        self.purpose = purpose
        let status = RunStatus(rawValue: try reader.string("status"))
        guard RunStatus.allCases.contains(status) else {
            throw reader.malformed("status", expected: "a Run status")
        }
        self.status = status
        // CUBBY-APPLE-F: a Run with no findings yet sends `findings` absent or null.
        for finding in try reader.optionalArray("findings") { _ = try finding.string("id") }
        operationErrors = try reader.array("operations").compactMap { operation in
            guard operation.value.objectValue != nil else {
                throw operation.malformed("", expected: "an operation object")
            }
            guard let error = operation.value["error"], error != .null else { return nil }
            guard let message = error.stringValue else {
                throw operation.malformed("error", expected: "a string")
            }
            return message
        }
        if let rawPresentation = raw["presentation"], rawPresentation != .null {
            presentation = try? rawPresentation.decoded(RunSnapshotPresentation.self)
        } else {
            presentation = nil
        }
        self.raw = raw
    }

    public init(from decoder: any Decoder) throws {
        try self.init(JSONValue(from: decoder))
    }

    public func encode(to encoder: any Encoder) throws {
        try raw.encode(to: encoder)
    }

}
