import CubbyAPI
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import Foundation
import SwiftUI

/// Presentation helpers for Run-specific detail field renderers (`run-started-by`, `run-purchase`,
/// `run-wall-time`, `run-ai-cost`) and stalled-run Work guidance.
enum RunFieldPresentation {
    struct StallNotice: Equatable {
        let title: String
        let reason: String
        let nextStep: String?
    }

    private static let terminalStatuses: Set<String> = [
        "completed", "failed", "cancelled", "dispatch_failed", "retried",
    ]

    private static let stallHeaderCommandIDs: Set<String> = [
        "restart", "retry", "resume", "pause", "wake_now",
    ]

    static func parseISO8601(_ value: String?) -> Date? {
        guard let value, !value.isEmpty else { return nil }
        if let date = try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(value) {
            return date
        }
        return try? Date.ISO8601FormatStyle().parse(value)
    }

    static func startedAtDate(in raw: JSONValue) -> Date? {
        parseISO8601(raw.recordValue("startedAt")?.stringValue)
    }

    static func endedAtDate(in raw: JSONValue) -> Date? {
        parseISO8601(raw.recordValue("endedAt")?.stringValue)
    }

    static func isActive(in raw: JSONValue) -> Bool {
        guard endedAtDate(in: raw) == nil, startedAtDate(in: raw) != nil else { return false }
        let status = raw.recordValue("status")?.stringValue ?? ""
        return !terminalStatuses.contains(status)
    }

    static func formatDuration(seconds: TimeInterval) -> String {
        let clamped = max(0, seconds)
        if clamped < 1 { return "< 1s" }
        let total = Int(clamped.rounded(.down))
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let secs = total % 60
        if hours > 0 { return "\(hours)h \(minutes)m \(secs)s" }
        if minutes > 0 { return "\(minutes)m \(secs)s" }
        return "\(secs)s"
    }

    static func hasAiCost(in raw: JSONValue) -> Bool {
        let label = raw.recordValue("chargedCostLabel")?.stringValue
        let cost = raw.recordValue("chargedCost")?.doubleValue ?? 0
        let unpriced = raw.recordValue("chargedUnpricedCount")?.doubleValue ?? 0
        return !(label?.isEmpty ?? true) || cost != 0 || unpriced != 0
    }

    static func aiCostLabel(in raw: JSONValue) -> String {
        if let label = raw.recordValue("chargedCostLabel")?.stringValue, !label.isEmpty {
            return label
        }
        let cost = raw.recordValue("chargedCost")?.doubleValue ?? 0
        let unpriced = raw.recordValue("chargedUnpricedCount")?.doubleValue ?? 0
        if cost == 0 && unpriced == 0 {
            return "$0"
        }
        if cost < 0.01 && cost > 0 {
            return String(format: "$%.4f", cost)
        }
        return ValueFormat.currency(cost)
    }

    static func startedByPartyRef(in raw: JSONValue) -> RecordReference? {
        guard let partyID = raw.recordValue("ledgerPartyId")?.stringValue, !partyID.isEmpty else {
            return nil
        }
        let name =
            raw.recordValue("ledgerPartyName")?.stringValue
            ?? raw.recordValue("actorName")?.stringValue
            ?? partyID
        return RecordReference(entity: .ledgerParty, id: partyID, title: name)
    }

    static func startedByText(in raw: JSONValue) -> String? {
        let actor = raw.recordValue("actorName")?.stringValue
        return actor?.isEmpty == false ? actor : nil
    }

    static func purchaseRef(in raw: JSONValue) -> RecordReference? {
        guard let purchaseID = raw.recordValue("purchaseId")?.stringValue, !purchaseID.isEmpty
        else {
            return nil
        }
        let name = raw.recordValue("purchaseName")?.stringValue ?? purchaseID
        return RecordReference(entity: .purchase, id: purchaseID, title: name)
    }

    static func stallNotice(in raw: JSONValue) -> StallNotice? {
        let status = raw.recordValue("status")?.stringValue ?? ""
        guard endedAtDate(in: raw) == nil, !terminalStatuses.contains(status) else {
            return nil
        }
        let stalled = raw.recordValue("stalled")?.boolValue == true
        let waitingReason = raw.recordValue("waitingOn")?["reason"]?.stringValue
        let waitingLabel: String? =
            raw.recordValue("waitingOn")?["label"]?.stringValue
            ?? raw.recordValue("waitingOn")?.stringValue
        // `in_progress` ("Working") means the run is actively executing, not waiting or held.
        let isActiveWorking =
            waitingReason == "in_progress"
            || (waitingReason == nil
                && waitingLabel?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                    == "working")
        let actionableWaitingLabel = isActiveWorking ? nil : waitingLabel
        let stateReason = raw.recordValue("stateReason")?.stringValue
        guard stalled || (actionableWaitingLabel?.isEmpty == false) else { return nil }

        let purpose = raw.recordValue("purpose")?.stringValue ?? ""
        let reason: String
        if let stateReason, !stateReason.isEmpty {
            reason = stateReason
        } else if let actionableWaitingLabel, !actionableWaitingLabel.isEmpty {
            reason = actionableWaitingLabel
        } else if purpose == "photo_inventory" {
            reason = "No photo processing progress has been recorded for more than 15 minutes."
        } else {
            reason = "This run has not reported progress for more than 15 minutes."
        }

        let nextStep: String?
        if stalled {
            let partition = RunCommandPlacement.partition(RunCommand.decodeList(from: raw))
            let barCommands = partition.bar
                .filter { stallHeaderCommandIDs.contains($0.id) }
                .map(\.label)
            let menuCommands = partition.menu
                .filter { stallHeaderCommandIDs.contains($0.id) }
                .map(\.label)
            if !barCommands.isEmpty {
                nextStep =
                    "Use \(barCommands.joined(separator: " or ")) above, or open Telemetry to inspect the last recorded step."
            } else if !menuCommands.isEmpty {
                nextStep =
                    "Use \(menuCommands.joined(separator: " or ")) in the More menu, or open Telemetry to inspect the last recorded step."
            } else {
                nextStep = "Open Telemetry to inspect the last recorded step."
            }
        } else {
            nextStep = nil
        }

        return StallNotice(
            title: stalled ? "Run is stuck" : "Waiting",
            reason: reason,
            nextStep: nextStep
        )
    }
}

/// Live-ticking wall-time text (`run-wall-time`), updating once per second while the run has not ended.
struct RunLiveWallTimeText: View {
    let row: EntityRow
    var font: Font = .cubbyBody
    var color: Color = CubbyTokens.foreground

    var body: some View {
        let fallback = row.raw.recordValue("wallTime")?.stringValue ?? "In progress"
        if RunFieldPresentation.isActive(in: row.raw),
            let startedAt = RunFieldPresentation.startedAtDate(in: row.raw)
        {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                let elapsed = context.date.timeIntervalSince(startedAt)
                Text(RunFieldPresentation.formatDuration(seconds: elapsed))
                    .font(font.monospacedDigit())
                    .foregroundStyle(color)
                    .lineLimit(1)
                    .minimumScaleFactor(0.85)
            }
        } else {
            Text(fallback)
                .font(font.monospacedDigit())
                .foregroundStyle(color)
                .lineLimit(1)
                .minimumScaleFactor(0.85)
        }
    }
}

/// Warning callout explaining why a live run is stuck or waiting at the top of Work.
struct RunStallBannerView: View {
    let notice: RunFieldPresentation.StallNotice

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Label(notice.title, icon: .warning)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.warningInk)
            Text(notice.reason)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
            if let nextStep = notice.nextStep {
                Text(nextStep)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .padding(CubbyTokens.Space.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
                .fill(CubbyTokens.warningSurface)
        )
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("run.work.stallNotice")
    }
}

/// Compact Child runs list (`run.children`): status dot, Run pill, progress/outcome line, and state badge.
struct RunChildrenListView: View {
    let rows: [EntityRow]

    var body: some View {
        if rows.isEmpty {
            Text("No child runs were started by this run.")
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(rows.enumerated()), id: \.element.id) { index, child in
                    if index > 0 { SheetCardDivider(inset: 0) }
                    childRow(child)
                }
            }
        }
    }

    private func childRow(_ child: EntityRow) -> some View {
        let rawStatus =
            child.raw.recordValue("displayStatus")?.stringValue
            ?? child.raw.recordValue("status")?.stringValue
        let outcome = child.raw.recordValue("outcomeLine")?.stringValue
        let reason = child.raw.recordValue("stateReason")?.stringValue
        let wall = child.raw.recordValue("wallTime")?.stringValue
        let progress = [outcome, reason].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(
            separator: " · ")
        let secondary = progress.isEmpty ? wall : progress
        let label = Self.statusLabel(rawStatus)
        let dotColor = Self.statusColor(rawStatus)

        return HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Circle()
                .fill(dotColor)
                .frame(width: 8, height: 8)
                .accessibilityLabel(label)
            VStack(alignment: .leading, spacing: 2) {
                RecordReferenceLink(
                    ref: RecordReference(entity: .run, id: child.id, title: child.title),
                    style: .chip
                )
                if let secondary, !secondary.isEmpty {
                    Text(secondary)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: CubbyTokens.Space.xs)
            Text(label)
                .font(.caption2.weight(.medium))
                .foregroundStyle(dotColor)
                .padding(.horizontal, CubbyTokens.Space.xs)
                .padding(.vertical, 2)
                .background(
                    Capsule().fill(dotColor.opacity(0.12))
                )
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private static func statusLabel(_ status: String?) -> String {
        switch status {
        case "running": "Running"
        case "paused", "paused_offline": "Paused"
        case "paused_auth": "Needs authorization"
        case "waiting_for_funding": "Waiting for funding"
        case "needs_review": "Needs review"
        case "completed": "Completed"
        case "cancelled": "Cancelled"
        case "failed": "Failed"
        case "dispatch_failed": "Dispatch failed"
        case "retried": "Retried"
        case let other? where !other.isEmpty:
            other.replacingOccurrences(of: "_", with: " ").capitalized
        default: "Unknown"
        }
    }

    private static func statusColor(_ status: String?) -> Color {
        switch status {
        case "completed": CubbyTokens.positive
        case "running": CubbyTokens.interaction
        case "paused", "paused_auth", "needs_review", "waiting_for_funding": CubbyTokens.warningInk
        case "failed", "dispatch_failed": CubbyTokens.destructive
        default: CubbyTokens.graphiteSecondary
        }
    }
}

/// Compact "Purchases changed" list drawn inside Run Work (`relation:purchases`).
struct RunAffectedPurchasesView: View {
    let purchases: [RecordReference]

    var body: some View {
        if !purchases.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                    Text("Purchases changed")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text(ValueFormat.count(purchases.count))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(purchases.enumerated()), id: \.element.id) { index, purchase in
                        if index > 0 { SheetCardDivider(inset: 0) }
                        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                            Circle()
                                .fill(CubbyTokens.positive)
                                .frame(width: 8, height: 8)
                                .accessibilityHidden(true)
                            RecordReferenceLink(ref: purchase, style: .chip)
                            Spacer(minLength: CubbyTokens.Space.xs)
                        }
                        .padding(.vertical, CubbyTokens.Space.xs)
                    }
                }
            }
            .accessibilityIdentifier("run.work.purchases")
        }
    }
}

/// Folded "Image jobs" disclosure owned by Run Telemetry (`relation:image-jobs`).
struct RunImageJobsFoldView: View {
    let rows: [EntityRow]
    let totalCount: Int
    @State private var expanded = false

    var body: some View {
        if totalCount > 0 {
            DisclosureGroup(isExpanded: $expanded) {
                VStack(alignment: .leading, spacing: 0) {
                    ForEach(Array(rows.enumerated()), id: \.element.id) { index, job in
                        if index > 0 { SheetCardDivider(inset: 0) }
                        jobRow(job)
                    }
                }
                .padding(.top, CubbyTokens.Space.xs)
            } label: {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Text("Image jobs")
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text("\(ValueFormat.count(totalCount)) \(totalCount == 1 ? "job" : "jobs")")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
            }
            .accessibilityIdentifier("run.telemetry.imageJobs")
        }
    }

    private func jobRow(_ job: EntityRow) -> some View {
        let state = job.raw.recordValue("state")?.stringValue
        let kind = job.raw.recordValue("kind")?.stringValue
        let lane = job.raw.recordValue("lane")?.stringValue
        let errorMessage = job.raw.recordValue("errorMessage")?.stringValue
        let title = kind.map { $0.replacingOccurrences(of: "_", with: " ") } ?? job.title
        let secondary = errorMessage ?? lane.map { "\($0) lane" }
        let dotColor: Color =
            switch state {
            case "ready": CubbyTokens.positive
            case "failed": CubbyTokens.destructive
            default: CubbyTokens.interaction
            }

        return HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Circle()
                .fill(dotColor)
                .frame(width: 8, height: 8)
                .accessibilityLabel(state ?? "Job")
            VStack(alignment: .leading, spacing: 2) {
                RecordReferenceLink(
                    ref: RecordReference(entity: .imageJob, id: job.id, title: title),
                    style: .chip
                )
                if let secondary, !secondary.isEmpty {
                    Text(secondary)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(2)
                }
            }
            Spacer(minLength: CubbyTokens.Space.xs)
            if let state, !state.isEmpty {
                Text(state)
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(dotColor)
                    .padding(.horizontal, CubbyTokens.Space.xs)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(dotColor.opacity(0.12)))
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }
}
