import CubbyAPI
import CubbyAppCore
import CubbyAppServices
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import Foundation
import Observation

/// Screen-owned Run session state so switching runs cleanly drops the previous run's polling
/// batch, photo grouping session, cached row, opening order, and open confirmations, while
/// scrolling sections off screen never interrupts progress.
///
/// Three reads describe a Run (its detail row, its work snapshot and the polled report batch), and
/// they land in any order. Each is stamped with the time it was sent, and the newest one wins per
/// field, so an older read never brings back a status or a command the Run has left behind.
@MainActor @Observable
final class RunScreenState {
    private(set) var activeRunID: String
    var session: RunConsoleSession
    var reportBatches = ReportBatchStore()
    var batch: ReportBatchModel? {
        didSet {
            if let batch, batch.id != activeRunID { self.batch = nil }
        }
    }
    var detail: EntityRow?
    /// Why the last detail read failed; what it read before stays on screen.
    private(set) var detailError: String?
    var relationSections: [RelationSectionModel] = []
    var connectedRecords: ConnectedRecordsPreviewModel?
    var quality: DetailQualityModel?
    /// Opening order fixed once per run so finishing does not reorder the page mid-visit.
    var opening: DetailPagePlanner.Opening?
    var busyCommandID: String?
    var commandError: String?
    var confirmingCommand: RunCommand?

    @ObservationIgnored private var detailReadAt: ContinuousClock.Instant?
    /// What the shown commands were read against; nil until a poll has been compared.
    @ObservationIgnored private var seenCommandState: RunCommandState?
    /// Whether the Run was last seen active, so the tick that finds it finished runs once.
    @ObservationIgnored private var wasActive = false
    @ObservationIgnored private let makeSession: @MainActor () -> RunConsoleSession

    init(
        runID: String,
        previewSession: RunConsoleSession? = nil,
        makeSession: @escaping @MainActor () -> RunConsoleSession = {
            RunConsoleSession(reportDiagnostic: { error, context in
                Diagnostics.report(error, context: context)
            })
        }
    ) {
        self.activeRunID = runID
        self.makeSession = makeSession
        self.session = previewSession ?? makeSession()
    }

    /// Drops the old run's session, batch store, cached row, sidecars, opening order, and any
    /// open confirmation whenever the screen switches to another run.
    func switchRun(to nextRunID: String) {
        guard nextRunID != activeRunID else { return }
        activeRunID = nextRunID
        batch = nil
        reportBatches = ReportBatchStore()
        session = makeSession()
        detail = nil
        detailError = nil
        detailReadAt = nil
        seenCommandState = nil
        wasActive = false
        relationSections = []
        connectedRecords = nil
        quality = nil
        opening = nil
        busyCommandID = nil
        commandError = nil
        confirmingCommand = nil
    }

    // MARK: Reading the row

    /// Stores a detail row unless a newer one already landed.
    func receive(_ row: EntityRow, sentAt: ContinuousClock.Instant) {
        guard row.id == activeRunID, detailReadAt.map({ $0 <= sentAt }) ?? true else { return }
        detail = row
        detailReadAt = sentAt
        detailError = nil
        recordOpeningIfKnown()
        if isActive { wasActive = true }
    }

    /// Fixes the opening order once a non-empty run status is known, so an initial load failure
    /// never locks a live run into `.finished` order before retry succeeds.
    func recordOpeningIfKnown() {
        guard opening == nil, let currentStatus = status, !currentStatus.isEmpty else { return }
        opening = SharedConstants.activeRunStatuses.contains(currentStatus) ? .live : .finished
    }

    /// Reads the lightweight Run row. A failed read keeps the old one and says why.
    func refreshDetail(_ load: () async throws -> EntityRow?) async {
        let sentAt = ContinuousClock.now
        let requestedSession = session
        do {
            let row = try await load()
            try Task.checkCancellation()
            if let row, session === requestedSession { receive(row, sentAt: sentAt) }
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "run.console.detail")
            guard session === requestedSession, detailReadAt.map({ $0 <= sentAt }) ?? true else {
                return
            }
            detailError = error.userMessage
        }
    }

    // MARK: The row the page draws

    /// The Run's fields from its detail row and snapshot, the newer read winning each one, with the
    /// status of whichever of the three reads is newest.
    func composedRow() -> EntityRow? {
        let snapshot = session.snapshot
        guard detail != nil || snapshot != nil else { return nil }
        var fromDetail = detail?.raw.objectValue ?? [:]
        var fromSnapshot = snapshot?.raw.objectValue ?? [:]
        // The snapshot carries commands only when it was read for a member.
        if fromSnapshot["availableCommands"] == .null { fromSnapshot["availableCommands"] = nil }
        if fromDetail["availableCommands"] == .null { fromDetail["availableCommands"] = nil }
        // Keep snapshot's RunWorkPresentation separate from detail's DetailPresentation.
        let snapshotWorkPresentation = fromSnapshot.removeValue(forKey: "presentation")
        let snapshotIsNewer = isNewer(session.snapshotReadAt, than: detailReadAt)
        var values = fromDetail.merging(fromSnapshot) { snapshotIsNewer ? $1 : $0 }
        if let snapshotWorkPresentation, snapshotWorkPresentation != .null {
            values["workPresentation"] = snapshotWorkPresentation
        }
        if let snapshot { values["purpose"] = .string(snapshot.purpose.rawValue) }
        if let status { values["status"] = .string(status) }
        values["id"] = .string(activeRunID)
        let raw = JSONValue.object(values)
        let descriptor = EntityCatalog[.run]
        let title =
            detail?.title
            ?? descriptor.field("purpose").flatMap {
                EntityFieldValue.text(in: raw, field: $0, surface: "detail")
            }
            ?? descriptor.singular
        return EntityRow(
            id: activeRunID, title: title, subtitle: detail?.subtitle, imageURL: detail?.imageURL,
            raw: raw, nativePresentation: detail?.nativePresentation)
    }

    /// The Run's status as its newest read says.
    var status: String? {
        var newest: (status: String, readAt: ContinuousClock.Instant?)?
        for (status, readAt) in [
            (detail?.raw["status"]?.stringValue, detailReadAt),
            (session.snapshot?.status.rawValue, session.snapshotReadAt),
            (batch?.status, batch?.readAt),
        ] {
            guard let status else { continue }
            if newest == nil || isNewer(readAt, than: newest?.readAt) { newest = (status, readAt) }
        }
        return newest?.status
    }

    /// A read with no time was injected, not read, so anything read is newer.
    private func isNewer(_ read: ContinuousClock.Instant?, than other: ContinuousClock.Instant?) -> Bool {
        guard let read else { return false }
        return other.map { read > $0 } ?? true
    }

    private var isActive: Bool { status.map(SharedConstants.activeRunStatuses.contains) ?? false }

    // MARK: Polling

    /// Follows one completed poll without a full record refresh: photo processing on photo runs,
    /// and the lightweight Run row plus work snapshot when commands or status move (or when a
    /// non-photo Run ends). Once the Run is no longer active nothing polls again, so what it left
    /// behind is read then.
    func handlePollTick(
        refreshPhoto: () async -> Void,
        refreshRowOnly: () async -> Void,
        refreshSnapshot: () async -> Void = {},
        refreshFinished: () async -> Void = {}
    ) async {
        guard let batch else { return }
        let state = RunCommandState(batch)
        let requestedSession = session
        var refreshedSnapshot = false
        if session.snapshot?.purpose == .photoInventory {
            await refreshPhoto()
            refreshedSnapshot = true
        }
        guard !Task.isCancelled, session === requestedSession, self.batch === batch else { return }
        // The first poll has nothing to compare with: the row it follows was read earlier, so a live
        // Run may have moved since, and a finished one has only if its status says so.
        let moved =
            seenCommandState.map { $0 != state }
            ?? (batch.live || state.status != detail?.raw["status"]?.stringValue)
        let readAt = detailReadAt
        if moved {
            await refreshRowOnly()
            guard !Task.isCancelled, session === requestedSession, self.batch === batch else {
                return
            }
            if !refreshedSnapshot {
                refreshedSnapshot = true
                await refreshSnapshot()
            }
        }
        guard !Task.isCancelled, session === requestedSession, self.batch === batch else { return }
        // A failed read leaves the state unseen, so the next poll asks again.
        if !moved || detailReadAt != readAt {
            seenCommandState = state
            batch.shownStatus = status
        }
        recordOpeningIfKnown()
        let active = isActive
        let ended = wasActive && !active
        wasActive = active
        if ended {
            if !refreshedSnapshot {
                refreshedSnapshot = true
                await refreshSnapshot()
                guard !Task.isCancelled, session === requestedSession, self.batch === batch else {
                    return
                }
            }
            await refreshFinished()
        }
    }

    /// The button may be from a prior render or a prior visit to this Run.
    func canExecute(_ command: RunCommand, from requestedSession: RunConsoleSession) -> Bool {
        guard session === requestedSession, busyCommandID == nil, let row = composedRow() else {
            return false
        }
        return !RunCommandRunner.shouldCloseConfirmation(
            confirming: command, available: RunCommand.decodeList(from: row.raw))
    }

    /// Closes an open confirmation once its command is gone or was offered against another state.
    func closeOutdatedConfirmation(offered: [RunCommand]) {
        if RunCommandRunner.shouldCloseConfirmation(confirming: confirmingCommand, available: offered) {
            confirmingCommand = nil
        }
    }
}

/// What a poll shows of the state a Run's commands and their revisions follow: its status, the
/// commands its reports offer (which carry a revision), and which steps failed, paused or wait.
/// Counts of work done change on every poll and move no command, so they are left out.
struct RunCommandState: Equatable {
    let status: String?
    private let live: Bool
    private let facts: [[String]]
    private let commands: [ReportCommand]

    @MainActor
    init(_ batch: ReportBatchModel) {
        status = batch.status
        live = batch.live
        var facts: [[String]] = []
        var commands: [ReportCommand] = []
        for slot in [ReportSlot.runLiveProgress, .runSteps, .runOpenWork] {
            for block in batch.presentation(for: slot)?.blocks ?? [] {
                switch block {
                case .records(let records):
                    commands += records.commands + records.rows.flatMap(\.commands)
                    if slot == .runSteps { facts += records.rows.map(Self.stepFacts) }
                case .table(let table) where slot == .runOpenWork:
                    facts += table.rows.map { [$0.id] + $0.cells }
                default: break
                }
            }
        }
        self.facts = facts
        self.commands = commands
    }

    /// A step's state, its failed count, and why it paused or failed.
    private static func stepFacts(_ row: ReportPresentation.RecordRow) -> [String] {
        [row.title, row.stateKind ?? ""] + row.badges.map(\.label)
            + row.lines.flatMap { line -> [String] in
                switch line.tone {
                case .warning, .destructive: [line.text]
                case nil:
                    // "12 done · 2 failed · 0 skipped": only the failures bear on a command.
                    line.text.components(separatedBy: " · ").filter { $0.hasSuffix(" failed") }
                default: []
                }
            }
    }
}
