import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import Foundation
import SwiftUI

struct RecordHeaderScore {
    let score: QualityScore?
    let label: String
    let progress: String?

    init(descriptor: EntityDescriptor, raw: JSONValue, explained: QualityScore? = nil) {
        let published = explained ?? QualityScore(row: raw)
        let staleEnvelope =
            explained == nil
            && FieldEnvelope.of(raw, key: DetailQualityModel.fieldKey)?.isUpdating == true
        if descriptor.key == .run {
            let status =
                raw.recordValue("displayStatus")?.stringValue
                ?? raw.recordValue("status")?.stringValue
            let stalled =
                raw.recordValue("stalled")?.boolValue == true
                || raw.recordValue("progressMeter")?["stalled"]?.boolValue == true
            let stateNote =
                raw.recordValue("outcomeLine")?.stringValue
                ?? descriptor.recordProgress(in: raw)?.label
                ?? raw.recordValue("stateReason")?.stringValue
                ?? raw.recordValue("waitingOn")?["label"]?.stringValue
            if status != "completed" {
                score = nil
                if let blankSummary = published?.blankSummary, !blankSummary.isEmpty {
                    label = blankSummary
                    progress = nil
                } else if stalled && status == "running" {
                    label = "Run is stuck"
                    progress = stateNote ?? "Waiting for progress"
                } else {
                    label =
                        status.flatMap { value in
                            descriptor.field("displayStatus").map {
                                EntityFieldValue.enumLabel(value, field: $0)
                            }
                        } ?? published?.blankReason ?? "Not checked"
                    progress = stateNote
                }
                return
            }
            if staleEnvelope, published?.score != nil {
                score = nil
                label = "Updating"
                progress = stateNote
                return
            }
            if let published, published.score != nil {
                score = published
                label = "Quality \(published.figure)/100"
                progress = stateNote
            } else if let blankSummary = published?.blankSummary, !blankSummary.isEmpty {
                score = nil
                label = blankSummary
                progress = nil
            } else {
                score = nil
                label = published?.blankReason ?? "Not checked"
                progress = stateNote
            }
            return
        }

        if descriptor.key == .imageJob {
            let state = raw.recordValue("state")?.stringValue
            if let state, state != "ready", state != "skipped", state != "failed" {
                score = nil
                if let blankSummary = published?.blankSummary, !blankSummary.isEmpty {
                    label = blankSummary
                    progress = nil
                } else {
                    label =
                        published?.blankReasonCode.flatMap(QualityScore.blankReasonLabel)
                        ?? "Waiting"
                    progress =
                        raw.recordValue("waitingOn")?.stringValue
                        ?? descriptor.field("state").map {
                            EntityFieldValue.enumLabel(state, field: $0)
                        }
                }
                return
            }
            progress = nil
        } else {
            progress = nil
        }

        if staleEnvelope, let published, published.score != nil, published.totalWeight == 0 {
            score = nil
            label = "Updating"
            return
        }

        score = published
        if let published, published.score != nil {
            label = "Quality \(published.figure)/100"
        } else if let blankSummary = published?.blankSummary, !blankSummary.isEmpty {
            label = blankSummary
        } else {
            label =
                published?.blankReason
                ?? (DetailQualityModel.applies(to: descriptor) ? "Not checked" : "Nothing to check")
        }
    }

    var counts: String? {
        guard let score else { return nil }
        let parts = [score.fraction.map { "\($0) checks passed" }, score.exemptText].compactMap { $0 }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

struct RecordHeaderScoreView: View {
    let presentation: RecordHeaderScore
    let open: () -> Void

    var body: some View {
        Button(action: open) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack {
                    Text(presentation.label).font(.subheadline.weight(.semibold).monospacedDigit())
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Label("Checklist", icon: .info)
                        .font(.footnote)
                        .foregroundStyle(CubbyTokens.interaction)
                }
                if let progress = presentation.progress {
                    Text(progress).font(.footnote)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                if let counts = presentation.counts {
                    Text(counts).font(.footnote.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                if let segments = presentation.score?.segments, !segments.isEmpty {
                    SegmentedScoreBar(segments: segments, label: "Quality checks")
                        .accessibilityHidden(true)
                }
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("recordPage.header.score")
    }
}

struct RecordChecklistView: View {
    let presentation: RecordHeaderScore
    let quality: DetailQualityModel?
    let load: () async -> Void
    let nextSection: (String) -> String?
    let openSection: (String) -> Void

    var body: some View {
        SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.md) {
            if let breakdown = quality?.breakdown {
                let score = quality?.score ?? QualityScore(breakdown: breakdown)
                if score.totalWeight > 0 {
                    Text(
                        "\(ValueFormat.count(score.earnedWeight)) of \(ValueFormat.count(score.totalWeight)) points"
                    )
                    .font(.subheadline.monospacedDigit())
                    if score.halved {
                        Text("An open essential check halves the score.").font(.footnote)
                    }
                    if let cap = score.scoreCap {
                        Text("Score capped at \(ValueFormat.count(cap)).").font(.footnote)
                    }
                }
                if score.score == nil {
                    let blankHeading = score.blankSummary ?? score.blankReason
                    Text(blankHeading).font(.subheadline.weight(.semibold))
                    if !breakdown.summary.isEmpty, breakdown.summary != blankHeading {
                        Text(breakdown.summary).font(.footnote)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                } else if breakdown.checks.isEmpty {
                    Text(breakdown.summary).font(.footnote)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                if !breakdown.checks.isEmpty {
                    checkGroup("Missing", checks: breakdown.checks.filter { $0.state == .gap })
                    checkGroup("Passed", checks: breakdown.checks.filter { $0.state == .satisfied })
                    checkGroup("Exempt", checks: breakdown.checks.filter { $0.state == .excepted })
                    checkGroup(
                        "Other checks",
                        checks: breakdown.checks.filter {
                            $0.state != .gap && $0.state != .satisfied && $0.state != .excepted
                        })
                }
            } else if quality?.error == nil, quality != nil, quality?.checkCount == nil {
                LoadingIndicator(label: "Loading checklist")
            } else {
                Text(presentation.label).font(.footnote)
                if let progress = presentation.progress {
                    Text(progress).font(.footnote)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
            }
            if let error = quality?.error {
                InlineLoadFailure(message: error, retry: load)
            }
        }
        .task(id: quality?.subject) {
            if quality?.checkCount == nil, quality?.error == nil { await load() }
        }
        .accessibilityIdentifier("recordPage.checklist")
    }

    @ViewBuilder
    private func checkGroup(_ title: String, checks: [ExplainedQualityCheck]) -> some View {
        if !checks.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader(title)
                ForEach(checks.sorted { $0.exceptionRank < $1.exceptionRank }, id: \.check) { check in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(check.label).font(.subheadline.weight(.semibold))
                        let points =
                            check.weight == 1
                            ? "1 point" : "\(ValueFormat.count(check.weight)) points"
                        Text("\(check.weightLabel) · \(points) · \(check.stateLabel)")
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                        if check.state == .gap || check.state == .excepted {
                            let activeNote =
                                check.exception?.state == .active
                                ? check.exception?.note.trimmingCharacters(in: .whitespacesAndNewlines) : nil
                            Text(activeNote.flatMap { $0.isEmpty ? nil : $0 } ?? check.description)
                        }
                        if check.state == .gap, let section = nextSection(check.check) {
                            Button("Open \(section)") { openSection(check.check) }
                                .buttonStyle(.plain)
                                .foregroundStyle(CubbyTokens.interaction)
                                .frame(minHeight: CubbyTokens.touchTarget)
                        }
                    }
                    .font(.footnote)
                }
            }
        }
    }
}
