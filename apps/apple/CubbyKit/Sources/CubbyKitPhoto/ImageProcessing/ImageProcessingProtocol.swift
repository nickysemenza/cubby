import CubbyKitCore
import Foundation
import Synchronization

public enum CompanionImageProcessingProtocol {
    public static let version = 1
    /// The doorbell topic that rings when image work may be claimable.
    static let doorbellPath = "/api/doorbell"
    static let doorbellTopic = URLQueryItem(name: "topic", value: "imageProcessing.work")
    /// A resident worker's claim (`imageProcessing.pull` `leaseSeconds`). Short so a vanished
    /// device's work is reclaimed quickly; a live command keeps it with `heartbeatInterval` renewals.
    static let residentLeaseSeconds = 60
    /// How long a new doorbell subscription may take to greet before the attempt fails.
    static let openDeadline = Duration.seconds(15)
    /// Each in-flight command renews its lease this often through `imageProcessing.renew`, well
    /// inside `residentLeaseSeconds` so one missed renewal does not lose the lease.
    static let heartbeatInterval = Duration.seconds(15)

    public static func attemptKey(jobID: String, attemptID: String) -> String {
        "\(jobID):\(attemptID)"
    }
}

/// How many image commands one resident worker runs at once: one pool of slots shared by
/// describe_image and subject_lift. The worker pulls only while a slot is free, so the server
/// needs no per-device limit. `nil` (or 0 in storage) means Automatic.
public enum CompanionImageConcurrency {
    /// The explicit choices Settings and `cubby companion --jobs` offer.
    public static let range = 1...16
    /// Per-device UserDefaults key; 0 stores Automatic.
    public static let defaultsKey = "imageWork.concurrentJobs"

    /// Automatic, measured per platform. Mac (M3, `cubby companion --jobs N` against the household
    /// queue, 3.5 min per N, Oct 2026): 8 slots roughly tripled throughput over 2–4; past 8 the
    /// on-device describe queue lengthened (median 14–30 s, one 2-minute stall at 12) without a
    /// clean gain. iPhone/iPad keep the original 4 until measured. Subject lifts are further
    /// bounded by `PhotoVisionGate.subjectLifts`.
    public static var automatic: Int {
        #if os(macOS)
            8
        #else
            4
        #endif
    }

    /// The slot count for a stored or flagged choice: Automatic for nil/0, else clamped to `range`.
    public static func slots(for explicit: Int?) -> Int {
        guard let explicit, explicit > 0 else { return automatic }
        return min(max(explicit, range.lowerBound), range.upperBound)
    }

    /// The stored per-device choice, nil for Automatic.
    public static func storedChoice(in defaults: UserDefaults = .standard) -> Int? {
        let value = defaults.integer(forKey: defaultsKey)
        return value > 0 ? value : nil
    }
}

extension ImageProcessingHello {
    /// This device's capability report, sent with every `imageProcessing.pull`.
    static func companion(
        deviceID: UUID, deviceName: String, foreground: Bool,
        machineKey: String? = nil,
        bundle: DeviceInstallBundle? = nil,
        subjectLiftAvailable: Bool = true,
        imageDescriptionAvailable: Bool,
        automaticWork: Bool
    ) -> Self {
        #if os(macOS)
            let platform: ImageProcessingHelloPlatform = .macos
        #else
            let platform: ImageProcessingHelloPlatform = .ios
        #endif
        return ImageProcessingHello(
            deviceId: deviceID.uuidString.lowercased(),
            platform: platform,
            appVersion: ClientIdentity.executableVersion,
            deviceName: deviceName,
            osVersion: ProcessInfo.processInfo.operatingSystemVersionString,
            machineKey: machineKey.map { .value($0) } ?? .absent,
            bundle: bundle.map { .value($0) } ?? .absent,
            capabilities: ImageProcessingCapabilities(
                // The lift algorithm's own revision. The server hands current subject-lift jobs
                // only to devices that declare it, so raise both together.
                visionSubjectLift: .init(
                    available: subjectLiftAvailable,
                    revision: subjectLiftAvailable ? 2 : nil),
                actualImageDescription: .init(
                    available: imageDescriptionAvailable,
                    revision: imageDescriptionAvailable ? 1 : nil),
                jpegNormalization: .init(available: true, revision: 1),
                foreground: foreground),
            // The device owns this switch; the server mirrors it onto the
            // `DeviceInstall` row and refuses to assign work when it is off.
            participation: .init(automaticWork: automaticWork))
    }
}

/// Execution metadata is available only after recognizing the command variant.
struct CompanionImageCommandMetadata: Sendable {
    let kind: String
    let jobKind: ImageProcessingJobKind
    let jobID: String
    let attemptID: String
    let deadline: Date
    let processor: String

    init(_ command: ImageProcessingCommand) throws {
        switch command {
        case .describeImage(let value):
            guard value.kind == "describe_image", value.promptRevision == 1,
                value.resultSchemaRevision == 1,
                value.analysisOutput.map({ $0.contentType == "image/jpeg" }) ?? true
            else {
                throw UnsupportedNativeResponse(
                    context: "image-processing command revision or output",
                    raw: command.diagnosticJSON)
            }
            kind = "describe_image"
            jobKind = .describeImage
            jobID = value.jobId
            attemptID = value.attemptId
            deadline = value.deadline
            processor =
                value.analysisOutput == nil
                ? "FoundationModels.SystemLanguageModel" : "ImageIO.JPEGNormalization"
        case .subjectLift(let value):
            guard value.kind == "subject_lift", value.output.contentType == "image/png" else {
                throw UnsupportedNativeResponse(
                    context: "image-processing command output", raw: command.diagnosticJSON)
            }
            kind = "subject_lift"
            jobKind = .subjectLift
            jobID = value.jobId
            attemptID = value.attemptId
            deadline = value.deadline
            processor = "Vision.SubjectLift"
        case .unrecognized(let raw):
            throw UnsupportedNativeResponse(context: "image-processing command", raw: raw)
        }
    }
}

/// The job and attempt a command claims, read without recognizing its variant, so a command this
/// build cannot execute is still handed back with `imageProcessing.release`.
struct CompanionImageCommandClaim: Sendable, Equatable {
    let jobID: String
    let attemptID: String

    init(jobID: String, attemptID: String) {
        self.jobID = jobID
        self.attemptID = attemptID
    }

    init?(_ command: ImageProcessingCommand) {
        switch command {
        case .describeImage(let value): self.init(jobID: value.jobId, attemptID: value.attemptId)
        case .subjectLift(let value): self.init(jobID: value.jobId, attemptID: value.attemptId)
        case .unrecognized(let raw):
            guard let jobID = raw["jobId"]?.stringValue, let attemptID = raw["attemptId"]?.stringValue
            else { return nil }
            self.init(jobID: jobID, attemptID: attemptID)
        }
    }
}

extension ImageProcessingCommand {
    var isSubjectLift: Bool {
        if case .subjectLift = self { true } else { false }
    }

    /// What a refusal reports: the identity and revision fields the guards read, in wire shape
    /// without the signed URLs. A command this build cannot recognize is its raw JSON.
    var diagnosticJSON: JSONValue {
        switch self {
        case .describeImage(let value):
            [
                "kind": .string(value.kind), "jobId": .string(value.jobId),
                "attemptId": .string(value.attemptId),
                "promptRevision": .number(value.promptRevision),
                "resultSchemaRevision": .number(value.resultSchemaRevision),
                "analysisOutput": value.analysisOutput.map { ["contentType": .string($0.contentType)] }
                    ?? .null,
            ]
        case .subjectLift(let value):
            [
                "kind": .string(value.kind), "jobId": .string(value.jobId),
                "attemptId": .string(value.attemptId),
                "output": ["contentType": .string(value.output.contentType)],
            ]
        case .unrecognized(let raw): raw
        }
    }
}

/// `imageProcessing.renew`'s answer: the extended lease, or why the server will not extend it.
enum CompanionLeaseRenewal: Sendable, Equatable {
    case renewed(leaseExpiresAt: Date)
    /// `lease_lost` or `job_obsolete`, verbatim: the device must stop this command.
    case refused(reason: String)
}

/// One in-flight command's lease deadline. It starts at the command's `deadline` and moves with
/// every accepted `imageProcessing.renew`, so a heartbeated command is not cut off at its first
/// lease. The worker binds it as a task-local around `execute`, which reaches the executor's
/// deadline checks without widening every `execute` closure.
final class CompanionCommandLease: Sendable {
    @TaskLocal static var current: CompanionCommandLease?

    private let storedDeadline: Mutex<Date>

    init(deadline: Date) {
        storedDeadline = Mutex(deadline)
    }

    var deadline: Date { storedDeadline.withLock { $0 } }

    /// Moves the deadline later; a stale or earlier renewal never shortens it.
    func extend(to deadline: Date) {
        storedDeadline.withLock { $0 = max($0, deadline) }
    }
}
