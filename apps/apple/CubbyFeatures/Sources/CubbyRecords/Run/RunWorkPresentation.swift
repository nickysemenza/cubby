import CubbyAPI
import CubbyDesignSystem
import CubbyKit
import Foundation

/// Partitions a Run's server-provided `availableCommands` so every command appears in exactly one
/// place: non-destructive buttons in the action bar up to `barLimit`, and overflow plus destructive
/// commands (such as `cancel` / Stop run) in the More menu.
enum RunCommandPlacement {
    struct Partition: Equatable {
        let bar: [RunCommand]
        let menu: [RunCommand]
    }

    static func partition(_ commands: [RunCommand], barLimit: Int = 3) -> Partition {
        let bar = Array(commands.filter { $0.tone != .destructive }.prefix(barLimit))
        let barIDs = Set(bar.map(\.id))
        let menu = commands.filter { !barIDs.contains($0.id) }
        return Partition(bar: bar, menu: menu)
    }
}

/// Pure presentation logic for Run's Work section: keeps only the work itself (needs you, current
/// work, outcome), removes facts owned elsewhere (`Changed by this Run`, `Records changed`, raw
/// attempt/execution IDs, loose `Stop run` links), drops empty placeholders, and collapses live
/// progress into one concise status block.
enum RunWorkPresentation {
    struct FailureNotice: Equatable {
        let title: String
        let detail: String?
    }

    private static let terminalStatuses: Set<String> = [
        "completed", "failed", "cancelled", "dispatch_failed", "retried",
    ]

    private static let failedStatuses: Set<String> = [
        "failed", "dispatch_failed", "cancelled", "retried",
    ]

    /// Matches web's `failureCodeTitle` for record payloads that carry the code and raw diagnostic.
    private static let failureCodeLabels: [String: String] = [
        "agent_failed": "Agent stopped with an error",
        "agent_aborted": "Agent was interrupted",
        "dispatch_failed": "Could not start the agent",
        "dispatch_aborted": "Dispatch was aborted",
        "execution_limit": "AI funding limit reached",
        "job_failed": "Background work failed",
        "user_cancelled": "Stopped by member",
        "run_cancelled": "Run cancelled",
        "stale_run_reaped": "Stopped after timing out",
        "auth_required": "Account needs re-authorization",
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

    static func isEnded(in raw: JSONValue) -> Bool {
        if RunFieldPresentation.endedAtDate(in: raw) != nil { return true }
        let status = raw.recordValue("status")?.stringValue ?? ""
        return terminalStatuses.contains(status)
    }

    static func isFailedOrStopped(in raw: JSONValue) -> Bool {
        let status = raw.recordValue("status")?.stringValue ?? ""
        return failedStatuses.contains(status) || failureNotice(in: raw) != nil
    }

    /// Sentence-case failure notice shown first in Work, above photo counts and progress.
    static func failureNotice(in raw: JSONValue) -> FailureNotice? {
        let rawCode = raw.recordValue("failureCode")?.stringValue?.trimmingCharacters(
            in: .whitespacesAndNewlines)
        let rawError = raw.recordValue("dispatchError")?.stringValue?.trimmingCharacters(
            in: .whitespacesAndNewlines)
        let code = rawCode?.isEmpty == false ? rawCode : nil
        let error = rawError?.isEmpty == false ? rawError : nil
        guard code != nil || error != nil else { return nil }
        let title: String
        if let code {
            title = failureCodeLabels[code] ?? sentenceCase(code)
        } else {
            title = "Run failed"
        }
        return FailureNotice(title: title, detail: error)
    }

    /// Builds the page-level notices owned by Run's Work section (failure, stuck/waiting with
    /// recovery actions inside it, or a browser repair question waiting on member input).
    static func pageNotices(
        runID: String,
        in raw: JSONValue,
        commands: [RunCommand] = [],
        busyCommandID: String? = nil,
        onCommand: ((RunCommand) -> Void)? = nil
    ) -> [RecordPageNoticeItem] {
        var items: [RecordPageNoticeItem] = []

        if let failure = failureNotice(in: raw) {
            items.append(
                RecordPageNoticeItem(
                    id: "run.failure",
                    tone: .destructive,
                    title: failure.title,
                    message: failure.detail,
                    stateReasonText: failure.detail,
                    accessibilityIdentifier: "run.work.failureNotice"
                )
            )
        }

        if let stall = RunFieldPresentation.stallNotice(in: raw) {
            let liveCommands =
                commands.isEmpty
                ? stall.commands
                : commands.filter { cmd in
                    stall.commands.contains(where: { $0.id == cmd.id })
                }
            let noticeActions: [RecordPageNoticeItem.Action] = liveCommands.map { command in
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
                    accessibilityIdentifier: "run.work.stallNotice.action.\(command.id)",
                    perform: { onCommand?(command) }
                )
            }
            items.append(
                RecordPageNoticeItem(
                    id: "run.stall",
                    tone: .warning,
                    title: stall.title,
                    message: stall.reason,
                    footnote: stall.nextStep,
                    stateReasonText: stall.reason,
                    actions: noticeActions,
                    accessibilityIdentifier: "run.work.stallNotice"
                )
            )
        }

        let purpose = raw.recordValue("purpose")?.stringValue ?? ""
        let status = raw.recordValue("status")?.stringValue ?? ""
        if purpose == "purchase_repair" && status == "needs_review" {
            let stateReason = raw.recordValue("stateReason")?.stringValue?.trimmingCharacters(
                in: .whitespacesAndNewlines)
            let message =
                (stateReason?.isEmpty == false ? stateReason : nil)
                ?? "Review the staged evidence and answer the repair question on web."
            items.append(
                RecordPageNoticeItem(
                    id: "run.repair",
                    tone: .warning,
                    title: "Repair needs your input",
                    message: message,
                    stateReasonText: stateReason,
                    handoff: .init(
                        label: "Open browser repair on web",
                        target: .record(id: runID, section: RecordSectionKey.Run.work)
                    ),
                    accessibilityIdentifier: "run.work.repairNotice"
                )
            )
        }

        return items
    }

    /// Photo progress only shows on active photo runs or finished photo runs that actually have
    /// uploaded images or proposals; never show "Waiting for photos to upload" or 0/0 counts on a
    /// failed/terminal run that will not continue.
    static func shouldShowPhotoProgress(
        in raw: JSONValue,
        review: PhotoRunReviewResponse?
    ) -> Bool {
        guard raw.recordValue("purpose")?.stringValue == "photo_inventory" else { return false }
        let hasPhotosOrProposals =
            review.map { !$0.images.isEmpty || !$0.review.proposals.isEmpty } ?? false
        if isFailedOrStopped(in: raw) || isEnded(in: raw) {
            return hasPhotosOrProposals
        }
        return true
    }

    /// Whether what a photo run says about its photos waits for its review: it will not continue, so
    /// "none yet" would read as "none".
    static func awaitsPhotoReview(in raw: JSONValue) -> Bool {
        raw.recordValue("purpose")?.stringValue == "photo_inventory"
            && (isFailedOrStopped(in: raw) || isEnded(in: raw))
    }

    /// Message shown below the failure notice on a photo run that ended/failed before any photo
    /// arrived, once its review has said so. Matches web's wording; pairs with suppressing zero
    /// counts and progress blocks.
    static func emptyPhotoBatchMessage(in raw: JSONValue, photos: RunPhotoReview) -> String? {
        guard awaitsPhotoReview(in: raw), photos == .loaded(hasPhotos: false) else { return nil }
        return "No photos have been uploaded for this batch."
    }

    /// Reviewed web handoffs inside Run Work for Run types that publish evaluation progress or
    /// decisions on web (`ownedAiWorkRunPurposes` and `stepRunPurposes`).
    struct WorkHandoff: Identifiable, Equatable {
        let id: String
        let label: String
        let target: WebHandoff.Target
    }

    static func workHandoffs(runID: String, purpose: String) -> [WorkHandoff] {
        var handoffs: [WorkHandoff] = []
        if SharedConstants.ownedAiWorkRunPurposes.contains(purpose) {
            handoffs.append(
                WorkHandoff(
                    id: "run.evaluations",
                    label: "Open evaluation progress on web",
                    target: .record(id: runID, section: RecordSectionKey.Run.work)
                ))
        }
        if SharedConstants.stepRunPurposes.contains(purpose) {
            handoffs.append(
                WorkHandoff(
                    id: "run.decisions",
                    label: "Open decisions on web",
                    target: .record(id: runID, section: RecordSectionKey.Run.work)
                ))
        }
        return handoffs
    }

    /// Ordered Work report slots drawn inside Work. Excludes `run.results` because the Records
    /// changed figure and the Changes tab own "Changed by this Run" and "Records changed".
    static func orderedWorkSlots(declaredDraws: [String], isLive: Bool) -> [ReportSlot] {
        let declaredSlots = declaredDraws.compactMap { output -> ReportSlot? in
            guard output.hasPrefix("report:") else { return nil }
            let raw = String(output.dropFirst("report:".count))
            guard !raw.isEmpty else { return nil }
            let slot = ReportSlot(rawValue: raw)
            // Records changed figure + Changes tab own `run.results`.
            guard slot != .runResults else { return nil }
            return slot
        }
        // Web order: needs you (`open-work`), then current work (`live-progress`, `steps`,
        // import progress), then domain work outputs.
        let preferredOrder: [ReportSlot] =
            if isLive {
                [
                    .runOpenWork, .runLiveProgress, .runImportProgressLive, .runSteps,
                    .runImportStats, .runImportPurchases, .runImportPreparedOrders,
                    .runImportTargets,
                ]
            } else {
                [
                    .runOpenWork, .runImportStats, .runImportPurchases,
                    .runImportPreparedOrders, .runImportTargets, .runImportProgressStopped,
                    .runSteps, .runLiveProgress,
                ]
            }
        let declaredSet = Set(declaredSlots)
        var ordered = preferredOrder.filter { declaredSet.contains($0) }
        for slot in declaredSlots where !ordered.contains(slot) {
            ordered.append(slot)
        }
        return ordered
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
                        // One concise status block instead of stacking headline notes.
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

    /// One-line outcome fallback shown when a finished run's Work section has nothing else to draw.
    static func emptyWorkOutcome(in raw: JSONValue) -> String? {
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
        if raw.recordValue("status")?.stringValue == "completed" {
            return "Completed with no recorded changes."
        }
        return nil
    }

    private static func keepsLiveProgressRow(_ row: ReportPresentation.RecordRow) -> Bool {
        guard row.key == "workflow" else { return true }
        return row.lines.contains { $0.tone == .destructive || $0.tone == .warning }
            || row.badges.contains { $0.tone == .destructive || $0.tone == .warning }
            || hasLegacyWorkflowError(row)
    }

    private static func hasLegacyWorkflowError(_ row: ReportPresentation.RecordRow) -> Bool {
        // Older producers joined the diagnostic to the first execution status line.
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

    static func sentenceCase(_ raw: String) -> String {
        let words =
            raw
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: ".", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let first = words.first else { return "" }
        return first.uppercased() + words.dropFirst().lowercased()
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

/// Humanizes raw diagnostic log event names and source tags in Telemetry to match web wording.
enum RunTelemetryPresentation {
    private static let sourceLabels: [String: String] = [
        "run": "Run log",
        "server": "Server log",
        "mac": "Mac log",
    ]

    static func humanizeSource(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return sourceLabels[trimmed.lowercased()] ?? trimmed
    }

    static func humanizeEventName(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.contains(".") || trimmed.contains("_") else { return trimmed }
        let words =
            trimmed
            .replacingOccurrences(of: ".", with: " ")
            .replacingOccurrences(of: "_", with: " ")
            .split(whereSeparator: \.isWhitespace)
            .map(String.init)
        guard !words.isEmpty else { return trimmed }
        let formatted = words.enumerated().map { index, word -> String in
            let upper = word.uppercased()
            if ["AI", "URL", "HTTP", "API", "MCP", "ID"].contains(upper) {
                return upper
            }
            if index == 0 {
                return word.prefix(1).uppercased() + word.dropFirst().lowercased()
            }
            return word.lowercased()
        }
        return formatted.joined(separator: " ")
    }

    static func formatDiagnostics(_ report: ReportPresentation) -> ReportPresentation {
        let transformed: [ReportPresentation.Block] = report.blocks.map { block in
            guard case .records(var records) = block else { return block }
            records.rows = records.rows.map { row in
                var next = row
                next.title = humanizeEventName(row.title)
                next.lines = row.lines.map { line in
                    var nextLine = line
                    if line.tone == .muted {
                        nextLine.text = humanizeSource(line.text)
                    }
                    return nextLine
                }
                return next
            }
            return .records(records)
        }
        return report.replacingBlocks(transformed)
    }
}
