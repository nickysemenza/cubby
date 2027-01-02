import Foundation

/// A negotiated read only carries IDs into the installed manifest. Native still owns controls,
/// asynchronous section loads, focus, and gestures.
enum NativePresentationRequest {
    static let value: JSONValue = ["version": .number(1), "surface": "native"]

    static func decode<Plan: Decodable>(_ raw: JSONValue?) throws -> Plan? {
        guard let raw else { return nil }
        guard raw["version"]?.doubleValue == 1, raw["surface"]?.stringValue == "native" else {
            throw UnsupportedPresentation()
        }
        return try raw.decoded()
    }

    private struct UnsupportedPresentation: LocalizedError {
        var errorDescription: String? { "This record requires a newer version of Cubby." }
    }
}

/// Server-computed record state badge (label, role, tone, trailing text, live jobs).
public struct RecordStatePresentation: Decodable, Sendable, Hashable {
    public let value: String
    public let label: String
    public let phase: EntityPhase
    public let role: RecordState.Role
    public let tone: String
    public let filled: Bool
    public let trailing: String?
    public let jobs: String?
    public let stalled: Bool
    public let summary: String

    public init(
        value: String,
        label: String,
        phase: EntityPhase,
        role: RecordState.Role,
        tone: String,
        filled: Bool,
        trailing: String? = nil,
        jobs: String? = nil,
        stalled: Bool = false,
        summary: String? = nil
    ) {
        self.value = value
        self.label = label
        self.phase = phase
        self.role = role
        self.tone = tone
        self.filled = filled
        self.trailing = trailing
        self.jobs = jobs
        self.stalled = stalled
        self.summary = summary ?? (trailing.map { "\(label) · \($0)" } ?? label)
    }
}

/// Server-computed progress track and label matching `packages/schemas/src/record-state.ts`.
public struct ProgressPresentation: Decodable, Sendable, Hashable {
    public struct Segment: Decodable, Sendable, Hashable {
        public let state: ProgressValue.UnitState
        public let label: String?

        public init(state: ProgressValue.UnitState, label: String? = nil) {
            self.state = state
            self.label = label
        }
    }

    public struct Run: Decodable, Sendable, Hashable {
        public let state: ProgressValue.UnitState
        public let fraction: Double

        public init(state: ProgressValue.UnitState, fraction: Double) {
            self.state = state
            self.fraction = fraction
        }
    }

    public enum Track: Decodable, Sendable, Hashable {
        case segments([Segment])
        case bar([Run])
        case indeterminate

        private enum CodingKeys: String, CodingKey { case kind, segments, runs }

        public init(from decoder: any Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            switch try container.decode(String.self, forKey: .kind) {
            case "segments":
                self = .segments(try container.decode([Segment].self, forKey: .segments))
            case "bar":
                self = .bar(try container.decode([Run].self, forKey: .runs))
            case "indeterminate":
                self = .indeterminate
            case let other:
                throw DecodingError.dataCorruptedError(
                    forKey: .kind, in: container,
                    debugDescription: "Unknown ProgressPresentation.Track kind '\(other)'")
            }
        }
    }

    public let done: Int
    public let failed: Int
    public let active: Int
    public let stalled: Int
    public let queued: Int
    public let total: Int?
    public let unit: String
    public let label: String
    public let track: Track

    public init(
        done: Int,
        failed: Int = 0,
        active: Int = 0,
        stalled: Int = 0,
        queued: Int = 0,
        total: Int?,
        unit: String,
        label: String,
        track: Track
    ) {
        self.done = done
        self.failed = failed
        self.active = active
        self.stalled = stalled
        self.queued = queued
        self.total = total
        self.unit = unit
        self.label = label
        self.track = track
    }
}

public struct NativeDetailPresentation: Decodable, Sendable, Hashable {
    public struct Section: Decodable, Sendable, Hashable {
        public enum Place: String, Decodable, Sendable, Hashable { case main, side, tab, record }

        public let id: String
        public let place: Place
        public let folded: Bool
        public let keepWhenEmpty: Bool
        public let emptyActions: [String]

        public init(
            id: String,
            place: Place,
            folded: Bool = false,
            keepWhenEmpty: Bool = false,
            emptyActions: [String] = []
        ) {
            self.id = id
            self.place = place
            self.folded = folded
            self.keepWhenEmpty = keepWhenEmpty
            self.emptyActions = emptyActions
        }
    }

    public struct Editor: Decodable, Sendable, Hashable {
        public let intents: [String: [String]]

        public init(intents: [String: [String]]) {
            self.intents = intents
        }
    }

    public let actions: [String]
    public let sections: [Section]
    public let editor: Editor?
    public let revision: String?
    public let recordState: RecordStatePresentation?
    public let recordProgress: ProgressPresentation?

    public init(
        actions: [String],
        sections: [Section],
        editor: Editor? = nil,
        revision: String? = nil,
        recordState: RecordStatePresentation? = nil,
        recordProgress: ProgressPresentation? = nil
    ) {
        self.actions = actions
        self.sections = sections
        self.editor = editor
        self.revision = revision
        self.recordState = recordState
        self.recordProgress = recordProgress
    }

    /// The ordinary record editor's intent. Scoped create and domain operations own their inputs.
    public var updateFields: [String]? { editor?.intents["full"] }
}

public struct NativeListPresentation: Decodable, Sendable, Hashable {
    public struct Mobile: Decodable, Sendable, Hashable {
        public let title: [String]
        public let subtitle: [String]
        public let meta: [String]
        public let trailing: [String]
    }

    public let columns: [String]
    public let hiddenColumns: [String]
    public let mobile: Mobile
    public let actions: [String]
    public let createFields: [String]?
    public let recordStates: [String: RecordStatePresentation]?
}

extension EntityRow {
    /// A legacy row still has its action states. A negotiated detail additionally requires the
    /// action to be part of the plan, even when the local manifest knows how to render it.
    public var allowsOrdinaryEdit: Bool {
        nativePresentation?.actions.contains("edit") != false
            && actionAvailability?.first { $0.id == "edit" }?.enabled != false
    }

    public func allowsOrdinaryEdit(of field: String) -> Bool {
        allowsOrdinaryEdit
            && (nativePresentation?.editor.map { $0.intents["full"]?.contains(field) == true } ?? true)
    }
}

extension ListPage {
    public var nativePresentation: NativeListPresentation? {
        try? NativePresentationRequest.decode(rawMeta?["presentation"])
    }
}
