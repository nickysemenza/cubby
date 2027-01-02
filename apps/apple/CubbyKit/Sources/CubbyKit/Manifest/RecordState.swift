import CubbyAPI
import Foundation

/// A record's `presentation.state` read off one row: the declared state option, its phase, the
/// role that picks the badge treatment, and the muted text after the label (the declared
/// reason, else the wait). Mirrors web `readRecordState`.
public struct RecordState: Sendable, Hashable {
    /// The badge treatment. Needs-you, stalled and failed are filled; the rest are a mark and a
    /// label. The declared stage decides, else the phase; a wait refines working or waiting into
    /// queued or paused. Pinned with web `stateRole` by `golden-vectors/record-state-role.json`.
    public enum Role: String, Decodable, Sendable, Hashable {
        case needs = "needs_you"
        case stalled
        case failed = "stuck"
        case running = "working"
        case queued = "waiting"
        case paused, done, ended

        init(stage: KernelStage?, phase: EntityPhase, stalled: Bool, waitReason: String?) {
            if stalled {
                self = .stalled
                return
            }
            let declared: Role =
                switch stage {
                case .needsYou: .needs
                case .stuck: .failed
                case .working: .running
                case .waiting: .queued
                case .done: .done
                case .ended: .ended
                case nil:
                    switch phase {
                    case .needs: .needs
                    case .active: .running
                    case .finished: .ended
                    }
                }
            guard declared == .running || declared == .queued else {
                self = declared
                return
            }
            self =
                switch waitReason {
                case "paused": .paused
                case nil, "in_progress": declared
                default: .queued
                }
        }
    }

    public let option: LabeledOption
    public let phase: EntityPhase
    public let role: Role
    /// The badge text: "Stalled" for a stalled record, else the option label.
    public let label: String
    /// Muted text after the label: the declared reason, else the wait's server-worded line.
    public let trailing: String?
    /// The wait's live Job breakdown ("36 backing off · 1 in progress"), for the detail header.
    public let jobs: String?

    /// Builds directly from the server-computed `RecordStatePresentation` without re-deriving
    /// role, label, or trailing prefix stripping locally.
    public init(_ server: RecordStatePresentation) {
        option = LabeledOption(value: server.value, label: server.label, phase: server.phase)
        phase = server.phase
        role = server.role
        label = server.label
        trailing = server.trailing
        jobs = server.jobs
    }

    /// `phase` is the option's own unless the caller knows better (a batch's undeclared state).
    public init(
        option: LabeledOption, phase: EntityPhase? = nil, reason: String?, waitReason: String?,
        waitLabel: String?, jobs: String?, stalled: Bool
    ) {
        self.option = option
        self.phase = phase ?? option.statePhase
        role = Role(stage: option.stage, phase: self.phase, stalled: stalled, waitReason: waitReason)
        label = stalled ? FieldEnvelopePresentation.stageLabel("stuck") : option.label
        trailing = reason ?? waitLabel.map { Self.withoutLabel($0, label: option.label) }
        self.jobs = jobs
    }

    /// Drops a leading repeat of the label so "Queued" is not followed by "Queued ·".
    private static func withoutLabel(_ text: String, label: String) -> String {
        let head = "\(label) · "
        return text.lowercased().hasPrefix(head.lowercased()) ? String(text.dropFirst(head.count)) : text
    }
}

extension LabeledOption {
    /// `optionPhase`: the declared phase, else finished for a closed option and active otherwise.
    public var statePhase: EntityPhase { phase ?? (closed == true ? .finished : .active) }

}

extension FieldDescriptor {
    /// The field's option roster: its select options, else its display options.
    public var optionRoster: [LabeledOption]? { controlOptions ?? valueOptions }
}

extension EntityDescriptor {
    /// Uses the server-computed `RecordStatePresentation` authoritatively when `nativePresentation`
    /// is present, or when `listPresentation.recordStates` has an entry for `row.id`. Rows on
    /// page 2+ or expanded tree branches not in page 1's map fall back to raw field derivation.
    public func recordState(
        for row: EntityRow, listPresentation: NativeListPresentation? = nil
    ) -> RecordState? {
        if let presentation = row.nativePresentation {
            return presentation.recordState.map(RecordState.init)
        }
        if let server = listPresentation?.recordStates?[row.id] {
            return RecordState(server)
        }
        return recordState(in: row.raw)
    }

    /// Uses server-computed `ProgressPresentation` authoritatively when `nativePresentation` is
    /// present. Only list/table rows without attached detail presentation fall back to raw fields.
    public func recordProgress(for row: EntityRow) -> ProgressValue? {
        if let presentation = row.nativePresentation {
            return presentation.recordProgress.map(ProgressValue.init)
        }
        return recordProgress(in: row.raw)
    }

    /// The declared `presentation.state` of `raw`, nil without a declaration or a value.
    public func recordState(in raw: JSONValue) -> RecordState? {
        guard let spec = presentation.recordState, let field = field(spec.field),
            let value = field.surfaceValue(in: raw, surface: "list")?.stringValue, !value.isEmpty
        else { return nil }
        let option =
            field.optionRoster?.first { $0.value == value } ?? LabeledOption(value: value, label: value)
        let wait = spec.wait.flatMap { raw.recordValue($0) }.flatMap { $0 == .null ? nil : $0 }
        let reason = spec.reason.flatMap { key in
            self.field(key).flatMap { $0.labelPath.flatMap(raw.pathText) }
                ?? raw.recordValue(key)?.stringValue
        }
        return RecordState(
            option: option, reason: reason.flatMap { $0.isEmpty ? nil : $0 },
            waitReason: wait?["reason"]?.stringValue, waitLabel: wait?["label"]?.stringValue,
            jobs: wait?["jobs"]?.stringValue,
            stalled: spec.stalled.flatMap { raw.recordValue($0)?.boolValue } ?? false)
    }

    /// The declared `presentation.progress` of `raw`; nil without a declaration or a value.
    public func recordProgress(in raw: JSONValue) -> ProgressValue? {
        guard let spec = presentation.recordProgress, let value = raw.recordValue(spec.field),
            value != .null
        else { return nil }
        return try? ProgressValue(value)
    }

    /// The `presentation.kind` option `raw` holds: what kind of record it is.
    public func recordKind(in raw: JSONValue) -> LabeledOption? {
        guard let key = presentation.recordKind, let field = field(key),
            let value = field.surfaceValue(in: raw, surface: "detail")?.stringValue
        else { return nil }
        return field.optionRoster?.first { $0.value == value }
    }

    /// Every field the record header already shows (state and its inputs, progress, kind, the
    /// declared lines and the AI summary), which later detail sections omit.
    public var headerFieldKeys: Set<String> {
        var keys = Set<String>()
        if let state = presentation.recordState {
            keys.formUnion([state.field, state.reason, state.wait, state.stalled].compactMap { $0 })
        }
        if let progress = presentation.recordProgress {
            keys.formUnion([progress.field, progress.note].compactMap { $0 })
        }
        if let kind = presentation.recordKind { keys.insert(kind) }
        keys.formUnion(presentation.detailLines.map(\.field))
        if let summary = presentation.detailAISummary { keys.insert(summary) }
        return keys
    }
}

/// How far a piece of work has come, as counts of `unit` (the server's `ProgressValue`). Pinned
/// at the schema boundary: a renamed or missing count fails to decode rather than drawing zero.
public struct ProgressValue: Sendable, Hashable {
    public enum UnitState: String, Decodable, Sendable, Hashable {
        case done, active, failed, stalled, queued
    }

    public struct Part: Sendable, Hashable {
        public let label: String
        public let state: UnitState
    }

    public let done: Int
    public let failed: Int
    public let active: Int
    public let stalled: Int
    public let queued: Int
    /// Nil when the total is unknown: an indeterminate track.
    public let total: Int?
    public let unit: String
    public let parts: [Part]?
    private let serverLabel: String?
    private let serverTrack: Track?

    public init(
        done: Int, failed: Int = 0, active: Int = 0, stalled: Int = 0, queued: Int = 0, total: Int?,
        unit: String, parts: [Part]? = nil
    ) {
        self.done = done
        self.failed = failed
        self.active = active
        self.stalled = stalled
        self.queued = queued
        self.total = total
        self.unit = unit
        self.parts = parts
        self.serverLabel = nil
        self.serverTrack = nil
    }

    /// Builds directly from the server-computed `ProgressPresentation`, preserving its precomputed
    /// track and label without re-deriving segments or bars locally.
    public init(_ server: ProgressPresentation) {
        self.done = server.done
        self.failed = server.failed
        self.active = server.active
        self.stalled = server.stalled
        self.queued = server.queued
        self.total = server.total
        self.unit = server.unit
        self.parts = nil
        self.serverLabel = server.label
        switch server.track {
        case .segments(let segments):
            self.serverTrack = .segments(segments.map { Segment(state: $0.state, label: $0.label) })
        case .bar(let runs):
            self.serverTrack = .bar(runs.map { Run(state: $0.state, fraction: $0.fraction) })
        case .indeterminate:
            self.serverTrack = .indeterminate
        }
    }

    public init(_ value: JSONValue) throws {
        let reader = JSONRead(value: value, context: "ProgressValue")
        func count(_ key: String) throws -> Int {
            guard let number = value[key]?.doubleValue, let count = Int(exactly: number), count >= 0 else {
                throw reader.malformed(key, expected: "a non-negative integer")
            }
            return count
        }
        let total: Int?
        if value["total"] == .null { total = nil } else { total = try count("total") }
        let rawParts = value["parts"]
        if let rawParts, rawParts.arrayValue == nil {
            throw reader.malformed("parts", expected: "an array of labelled part states")
        }
        self.init(
            done: try count("done"), failed: try count("failed"), active: try count("active"),
            stalled: try count("stalled"), queued: try count("queued"), total: total,
            unit: try reader.string("unit"),
            parts: try rawParts?.arrayValue?.map { part in
                guard let label = part["label"]?.stringValue,
                    let state = part["state"]?.stringValue.flatMap(UnitState.init(rawValue:))
                else { throw reader.malformed("parts", expected: "labelled part states") }
                return Part(label: label, state: state)
            })
    }

    /// A total of this many units or fewer draws one segment per unit.
    public static let segmentLimit = 12

    public struct Segment: Sendable, Hashable {
        public let state: UnitState
        public let label: String?
    }

    public struct Run: Sendable, Hashable {
        public let state: UnitState
        public let fraction: Double
    }

    public enum Track: Sendable, Hashable {
        /// One segment per unit, in draw order, each with its part label when declared.
        case segments([Segment])
        /// Proportional runs of a larger total, as fractions of the whole.
        case bar([Run])
        case indeterminate
    }

    /// The track every client draws from the counts alone; whatever is unaccounted for is queued.
    public var track: Track {
        if let serverTrack { return serverTrack }
        guard let total else { return .indeterminate }
        if total <= Self.segmentLimit {
            if let parts { return .segments(parts.map { Segment(state: $0.state, label: $0.label) }) }
            var units: [Segment] = []
            let counts: [(UnitState, Int)] = [
                (.done, done), (.failed, failed), (.active, active), (.stalled, stalled), (.queued, total),
            ]
            for (state, count) in counts {
                for _ in 0..<max(0, min(count, total - units.count)) {
                    units.append(Segment(state: state, label: nil))
                }
            }
            return .segments(units)
        }
        let counts: [(UnitState, Int)] = [
            (.done, done), (.failed, failed), (.active, active), (.stalled, stalled), (.queued, queued),
        ]
        return .bar(
            counts.filter { $0.1 > 0 }.map { Run(state: $0.0, fraction: Double($0.1) / Double(total)) })
    }

    /// "3 of 12 orders", or "3 orders" when the total is unknown.
    public var label: String {
        if let serverLabel { return serverLabel }
        guard let total else { return "\(ValueFormat.count(done)) \(unit)" }
        return "\(ValueFormat.count(done)) of \(ValueFormat.count(total)) \(unit)"
    }
}

/// What a `list.tree.batch` row draws beside the server's words (`ListBatch.summary`).
extension EntityDescriptor {
    /// The badge of the batch's lead state; nil when the server names none. An option that declares
    /// no phase reads as finished.
    public func leadState(of batch: ListBatch) -> RecordState? {
        guard let value = batch.summary?.leadState, let spec = presentation.recordState else { return nil }
        let option =
            field(spec.field)?.optionRoster?.first { $0.value == value }
            ?? LabeledOption(value: value, label: value)
        return RecordState(
            option: option, phase: option.phase ?? .finished, reason: nil, waitReason: nil,
            waitLabel: nil, jobs: nil, stalled: false)
    }

    public func progress(of batch: ListBatch) -> ProgressValue {
        ProgressValue(
            done: batch.phases["finished"] ?? 0, failed: batch.summary?.failedCount ?? 0,
            active: batch.phases["active"] ?? 0, total: batch.count, unit: plural.lowercased())
    }
}
