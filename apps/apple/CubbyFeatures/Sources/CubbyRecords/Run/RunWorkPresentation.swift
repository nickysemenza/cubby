import CubbyAPI
import CubbyDesignSystem
import CubbyKit
import Foundation

/// Partitions a Run's server-provided `availableCommands` using `RunSnapshotPresentation.commandPlacement`
/// when present, falling back to non-destructive bar / overflow + destructive menu only when talking
/// to an older server without `presentation`.
enum RunCommandPlacement {
    struct Partition: Equatable {
        let bar: [RunCommand]
        let menu: [RunCommand]
    }

    static func partition(
        _ commands: [RunCommand],
        presentation: RunSnapshotPresentation? = nil,
        barLimit: Int = 3
    ) -> Partition {
        if let placement = presentation?.commandPlacement {
            let byID = Dictionary(commands.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let bar = placement.barIds.compactMap { byID[$0] }
            let barSet = Set(bar.map(\.id))
            var menu = placement.menuIds.compactMap { byID[$0] }.filter { !barSet.contains($0.id) }
            let placed = barSet.union(menu.map(\.id))
            menu.append(contentsOf: commands.filter { !placed.contains($0.id) })
            return Partition(bar: bar, menu: menu)
        }
        let bar = Array(commands.filter { $0.tone != .destructive }.prefix(barLimit))
        let barIDs = Set(bar.map(\.id))
        let menu = commands.filter { !barIDs.contains($0.id) }
        return Partition(bar: bar, menu: menu)
    }
}

/// Thin adapter over server `RunSnapshotPresentation` (`run.workSnapshot.presentation`). Server
/// owns status classification, failure/stall/repair notice wording, handoffs, command placement,
/// slot order, empty outcomes, and log humanization.
enum RunWorkPresentation {
    struct WorkHandoff: Identifiable, Equatable {
        let id: String
        let label: String
        let target: WebHandoff.Target
    }

    private static let terminalStatuses: Set<String> = [
        "completed", "failed", "cancelled", "dispatch_failed", "retried",
    ]

    private static let redundantWorkNotes: Set<String> = [
        "working…",
        "working...",
        "updating live",
        "run completed",
        "run failed",
        "run cancelled",
    ]

    private static let unknownProgressFragments: Set<String> = [
        "collecting progress intervals",
        "input total unknown",
    ]

    static func isEnded(in raw: JSONValue, presentation: RunSnapshotPresentation? = nil) -> Bool {
        if let presentation { return presentation.isEnded }
        if RunFieldPresentation.endedAtDate(in: raw) != nil { return true }
        return terminalStatuses.contains(raw.recordValue("status")?.stringValue ?? "")
    }

    static func isFailedOrStopped(
        in raw: JSONValue, presentation: RunSnapshotPresentation? = nil
    ) -> Bool {
        if let presentation { return presentation.isFailedOrStopped }
        let status = raw.recordValue("status")?.stringValue ?? ""
        return status == "failed" || status == "dispatch_failed" || status == "cancelled"
            || status == "retried"
    }

    /// Projects server `presentation.notices` into page-level `RecordPageNoticeItem`s.
    static func pageNotices(
        runID: String,
        in raw: JSONValue,
        presentation: RunSnapshotPresentation? = nil,
        commands: [RunCommand] = [],
        busyCommandID: String? = nil,
        onCommand: ((RunCommand) -> Void)? = nil
    ) -> [RecordPageNoticeItem] {
        guard let presentation else {
            return legacyPageNotices(
                runID: runID, in: raw, commands: commands, busyCommandID: busyCommandID,
                onCommand: onCommand)
        }
        let commandByID = Dictionary(
            commands.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return presentation.notices.map { notice in
            let tone: RecordPageNoticeItem.Tone =
                switch notice.tone {
                case "destructive": .destructive
                case "warning": .warning
                default: .info
                }
            let actions: [RecordPageNoticeItem.Action] = notice.commandIds.compactMap { id in
                guard let command = commandByID[id] else { return nil }
                return noticeAction(
                    for: command,
                    accessibilityIdentifier: "\(notice.id).action.\(command.id)",
                    busyCommandID: busyCommandID,
                    onCommand: onCommand)
            }
            let handoff: RecordPageNoticeItem.Handoff? = notice.webHandoff.map { item in
                let sectionKey =
                    RecordSectionKey(entity: .run, rawValue: item.section)
                    ?? RecordSectionKey.Run.work
                return .init(
                    label: item.label, target: .record(id: runID, section: sectionKey))
            }
            return RecordPageNoticeItem(
                id: notice.id,
                tone: tone,
                title: notice.title,
                message: notice.message,
                footnote: notice.footnote,
                stateReasonText: notice.message,
                actions: actions,
                handoff: handoff,
                accessibilityIdentifier: notice.id
            )
        }
    }

    private static func legacyPageNotices(
        runID: String,
        in raw: JSONValue,
        commands: [RunCommand],
        busyCommandID: String?,
        onCommand: ((RunCommand) -> Void)?
    ) -> [RecordPageNoticeItem] {
        var items: [RecordPageNoticeItem] = []
        if let error = raw.recordValue("dispatchError")?.stringValue?.trimmingCharacters(
            in: .whitespacesAndNewlines), !error.isEmpty
        {
            items.append(
                RecordPageNoticeItem(
                    id: "run.failure",
                    tone: .destructive,
                    title: "Run failed",
                    message: error,
                    stateReasonText: error,
                    accessibilityIdentifier: "run.work.failureNotice"))
        }
        if let stall = RunFieldPresentation.stallNotice(in: raw) {
            let liveCommands =
                commands.isEmpty
                ? stall.commands
                : commands.filter { cmd in stall.commands.contains(where: { $0.id == cmd.id }) }
            let actions = liveCommands.map { command in
                noticeAction(
                    for: command,
                    accessibilityIdentifier: "run.work.stallNotice.action.\(command.id)",
                    busyCommandID: busyCommandID,
                    onCommand: onCommand)
            }
            items.append(
                RecordPageNoticeItem(
                    id: "run.stall", tone: .warning, title: stall.title, message: stall.reason,
                    footnote: stall.nextStep, stateReasonText: stall.reason, actions: actions,
                    accessibilityIdentifier: "run.work.stallNotice"))
        }
        return items
    }

    private static func noticeAction(
        for command: RunCommand,
        accessibilityIdentifier: String,
        busyCommandID: String?,
        onCommand: ((RunCommand) -> Void)?
    ) -> RecordPageNoticeItem.Action {
        RecordPageNoticeItem.Action(
            id: command.id,
            label: command.label,
            icon: nil,
            style: command.tone == .destructive
                ? .destructive
                : (command.tone == .primary ? .primary : .secondary),
            isBusy: busyCommandID == command.id,
            isDisabled: busyCommandID != nil,
            revision: command.revision,
            accessibilityIdentifier: accessibilityIdentifier,
            perform: { onCommand?(command) }
        )
    }

    static func shouldShowPhotoProgress(
        in raw: JSONValue,
        review: PhotoRunReviewResponse?,
        presentation: RunSnapshotPresentation? = nil
    ) -> Bool {
        if let review, !review.images.isEmpty || !review.review.proposals.isEmpty {
            return raw.recordValue("purpose")?.stringValue == "photo_inventory"
        }
        if let presentation { return presentation.shouldShowPhotoProgress }
        guard raw.recordValue("purpose")?.stringValue == "photo_inventory" else { return false }
        return !isEnded(in: raw) && !isFailedOrStopped(in: raw)
    }

    static func awaitsPhotoReview(
        in raw: JSONValue, presentation: RunSnapshotPresentation? = nil
    ) -> Bool {
        if let presentation { return presentation.awaitsPhotoReview }
        return raw.recordValue("purpose")?.stringValue == "photo_inventory"
            && (isFailedOrStopped(in: raw) || isEnded(in: raw))
    }

    static func emptyPhotoBatchMessage(
        in raw: JSONValue, photos: RunPhotoReview, presentation: RunSnapshotPresentation? = nil
    ) -> String? {
        guard photos == .loaded(hasPhotos: false) else { return nil }
        if let presentation { return presentation.emptyPhotoBatchMessage }
        guard awaitsPhotoReview(in: raw) else { return nil }
        return "No photos have been uploaded for this batch."
    }

    static func workHandoffs(
        runID: String, presentation: RunSnapshotPresentation?
    ) -> [WorkHandoff] {
        guard let presentation else { return [] }
        return presentation.handoffs.map { item in
            let sectionKey =
                RecordSectionKey(entity: .run, rawValue: item.section) ?? RecordSectionKey.Run.work
            return WorkHandoff(
                id: item.id,
                label: item.label,
                target: .record(id: runID, section: sectionKey))
        }
    }

    /// Ordered Work report slots drawn inside Work, preferring server `presentation.orderedWorkSlots`.
    static func orderedWorkSlots(
        declaredDraws: [String],
        presentation: RunSnapshotPresentation? = nil
    ) -> [ReportSlot] {
        if let presentation, !presentation.orderedWorkSlots.isEmpty {
            return presentation.orderedWorkSlots.filter { $0 != .runResults }
        }
        return declaredDraws.compactMap { output -> ReportSlot? in
            guard output.hasPrefix("report:") else { return nil }
            let raw = String(output.dropFirst("report:".count))
            guard !raw.isEmpty else { return nil }
            let slot = ReportSlot(rawValue: raw)
            return slot == .runResults ? nil : slot
        }
    }

    static func emptyWorkOutcome(
        in raw: JSONValue, presentation: RunSnapshotPresentation? = nil
    ) -> String? {
        if let presentation { return presentation.emptyWorkOutcome }
        guard isEnded(in: raw), !isFailedOrStopped(in: raw) else { return nil }
        if let outcome = raw.recordValue("outcomeLine")?.stringValue?.trimmingCharacters(
            in: .whitespacesAndNewlines), !outcome.isEmpty
        {
            return outcome
        }
        if let notes = raw.recordValue("notes")?.stringValue?.trimmingCharacters(
            in: .whitespacesAndNewlines), !notes.isEmpty
        {
            return notes
        }
        return nil
    }

    /// Keeps Work outcomes while suppressing execution metadata from live progress and results
    /// owned by the Changes section. Ended runs omit empty progress and redundant status copy.
    static func filterWorkBlocks(
        slot: ReportSlot,
        blocks: [ReportPresentation.Block],
        isLive: Bool,
        isEnded: Bool
    ) -> [ReportPresentation.Block] {
        guard slot != .runResults else { return [] }
        var result: [ReportPresentation.Block] = []
        var keptProgress = false

        for block in blocks {
            switch block {
            case .stats(let title, let figures):
                guard !figures.isEmpty else { continue }
                result.append(.stats(title: title, figures: figures))

            case .records(var records):
                let keptRows =
                    slot == .runLiveProgress && !records.timeline
                    ? records.rows.filter(keepsLiveProgressRow)
                    : records.rows
                guard !keptRows.isEmpty else { continue }
                records.rows = keptRows
                result.append(.records(records))

            case .progress(var progress):
                if isEnded && progress.processed == 0 && (progress.total ?? 0) == 0 {
                    continue
                }
                if slot == .runLiveProgress && keptProgress {
                    continue
                }
                progress.detail = cleanProgressDetail(progress.detail, isEnded: isEnded)
                keptProgress = true
                result.append(.progress(progress))

            case .note(let text, let tone, let strong):
                let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !trimmed.isEmpty else { continue }
                if slot == .runLiveProgress && tone == nil {
                    if redundantWorkNotes.contains(trimmed.lowercased()) {
                        continue
                    }
                    if (isLive || isEnded) && keptProgress {
                        continue
                    }
                }
                result.append(.note(trimmed, tone: tone, strong: strong))

            case .table(let table):
                guard !table.rows.isEmpty else { continue }
                result.append(.table(table))

            case .chart(let chart):
                guard !chart.bars.isEmpty else { continue }
                result.append(.chart(chart))

            case .checklist(let checklist):
                guard !checklist.items.isEmpty else { continue }
                result.append(.checklist(checklist))

            case .unsupported:
                result.append(block)
            }
        }
        return result
    }

    static func filterWorkReport(
        slot: ReportSlot,
        report: ReportPresentation,
        isLive: Bool,
        isEnded: Bool
    ) -> ReportPresentation {
        report.replacingBlocks(
            filterWorkBlocks(slot: slot, blocks: report.blocks, isLive: isLive, isEnded: isEnded)
        )
    }

    private static func keepsLiveProgressRow(_ row: ReportPresentation.RecordRow) -> Bool {
        guard row.key == "workflow" else { return true }
        return row.lines.contains { $0.tone == .destructive || $0.tone == .warning }
            || row.badges.contains { $0.tone == .destructive || $0.tone == .warning }
            || hasLegacyWorkflowError(row)
    }

    private static func hasLegacyWorkflowError(_ row: ReportPresentation.RecordRow) -> Bool {
        guard let firstLine = row.lines.first?.text else { return false }
        return firstLine.contains(": ")
            && (firstLine.hasPrefix("Execution ") || firstLine.hasPrefix("Workflow instance "))
    }

    private static func cleanProgressDetail(_ detail: String, isEnded: Bool) -> String {
        let parts =
            detail
            .components(separatedBy: " · ")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { part in
                guard !part.isEmpty else { return false }
                let lower = part.lowercased()
                if unknownProgressFragments.contains(lower) { return false }
                if lower.hasPrefix("active work remaining unknown") { return false }
                if !isEnded && lower == "running" { return false }
                return true
            }
        return parts.joined(separator: " · ")
    }
}

/// What a Run's photo review has answered so far. An earlier "no photos" does not outlast a failed
/// refresh; earlier photos do.
enum RunPhotoReview: Equatable {
    case pending
    case failed
    case loaded(hasPhotos: Bool)

    init(session: RunConsoleSession) {
        let hasPhotos =
            session.review.map { !$0.images.isEmpty || !$0.review.proposals.isEmpty } ?? false
        self =
            if hasPhotos {
                .loaded(hasPhotos: true)
            } else if session.error != nil {
                .failed
            } else {
                // The session stores a snapshot only together with its review.
                session.snapshot == nil ? .pending : .loaded(hasPhotos: false)
            }
    }
}
