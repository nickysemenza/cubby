import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The record's Operator Inspector (docs/guide/operator-inspector.md), web's `OperatorSection`:
/// one health line at the bottom of the detail that stays folded while the record's pipeline is
/// healthy and opens itself when the server says it warns, fails or stalls. The body is the
/// `<entity>.operator` report's blocks — the domain's deep inspector, then the baseline every
/// record shares — drawn by the same `ReportBlocksView` as every other report slot.
package struct OperatorSectionView: View {
    package let entity: EntityKey
    package let row: EntityRow
    package var onChanged: () -> Void = {}

    @Environment(AppModel.self) private var appModel
    @State private var model: ReportSlotModel?
    @State private var expanded = false
    @State private var placedHealth: OperatorSummaryHealth?
    @State private var seenRevision: Int?

    package init(entity: EntityKey, row: EntityRow, onChanged: @escaping () -> Void = {}) {
        self.entity = entity
        self.row = row
        self.onChanged = onChanged
    }

    private var slot: ReportSlot { ReportSlot(rawValue: "\(entity.rawValue).operator") }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Text("Operator")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            if let model, let presentation = model.presentation {
                DisclosureGroup(isExpanded: $expanded) {
                    ReportBlocksView(
                        report: presentation,
                        host: ReportHost(entity: entity, row: row, onChanged: onChanged),
                        model: model)
                    links(presentation.operatorSummary)
                } label: {
                    OperatorHealthLine(summary: presentation.operatorSummary)
                }
                .onAppear { place(presentation.operatorSummary?.health) }
                .onChange(of: presentation.operatorSummary?.health) { _, health in place(health) }
            }
            if let failure = model?.failure {
                InlineLoadFailure(message: failure, isRetrying: model?.isLoading == true) {
                    await model?.refresh()
                }
            } else if model?.presentation == nil {
                LoadingIndicator(label: "Loading operator")
            }
        }
        .task(id: "\(slot.rawValue)|\(row.id)") {
            if let model, model.slot == slot, model.id == row.id {
                if model.presentation == nil, model.failure == nil { await model.refresh() }
                return
            }
            let next = ReportSlotModel(slot: slot, id: row.id, service: appModel.client)
            model = next
            await next.refresh()
        }
        // A write elsewhere on the screen re-reads the pipeline it may have moved.
        .task(id: appModel.entityMutationRevision) {
            let revision = appModel.entityMutationRevision
            defer { seenRevision = revision }
            guard let seen = seenRevision, revision > seen else { return }
            await model?.refresh()
        }
    }

    /// Opens the inspector the first time the server reports trouble, and whenever trouble
    /// returns; a person who folded it again keeps it folded while the health holds.
    private func place(_ health: OperatorSummaryHealth?) {
        let health = health ?? .ok
        guard health != placedHealth else { return }
        placedHealth = health
        if health != .ok { expanded = true }
    }

    @ViewBuilder private func links(_ summary: OperatorSummary?) -> some View {
        if let summary {
            if let runID = summary.runId {
                Button("Open run \(runID)", systemImage: EntityCatalog[.run].icon.systemName) {
                    appModel.navigator.openRecord(RecordSelection(key: .run, id: runID))
                }
            }
            if let sentry = summary.sentryUrl.flatMap(URL.init(string:)) {
                Link(destination: sentry) { Label("Open in Sentry", icon: .openInBrowser) }
            }
            if let logs = summary.cloudflareUrl.flatMap(URL.init(string:)) {
                Link(destination: logs) { Label("Worker logs", icon: .openInBrowser) }
            }
        }
        CopyDiagnosticsButton {
            OperatorDiagnostics(entity: entity.rawValue, id: row.id, operator: summary)
        }
    }
}

/// What "Copy diagnostics" hands an operator for an issue or an agent prompt.
private struct OperatorDiagnostics: Encodable {
    let entity: String
    let id: String
    let `operator`: OperatorSummary?
}

/// The folded line: the health pill, the server's summary and the real duration.
private struct OperatorHealthLine: View {
    let summary: OperatorSummary?

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            StatusPill(text: label, tone: tone, symbol: symbol)
            Text(summary?.summary ?? "Pipeline and provenance")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(2)
            if let ms = summary?.durationMs {
                Spacer(minLength: 0)
                Text(
                    Duration.milliseconds(ms),
                    format: .units(
                        allowed: [.minutes, .seconds, .milliseconds], width: .narrow, maximumUnitCount: 2)
                )
                .font(.caption.monospacedDigit())
                .foregroundStyle(.secondary)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var health: OperatorSummaryHealth { summary?.health ?? .ok }

    private var label: String {
        switch health {
        case .ok: "Healthy"
        case .warning: "Needs attention"
        case .error: "Failing"
        case .stalled: "Stalled"
        case .unrecognized(let value): value
        }
    }

    private var tone: StatusPill.Tone {
        switch health {
        case .ok: .positive
        case .warning, .unrecognized: .warning
        case .error, .stalled: .destructive
        }
    }

    private var symbol: CubbyIcon {
        switch health {
        case .ok: .approve
        case .warning, .unrecognized: .warning
        case .error: .failure
        case .stalled: .waiting
        }
    }
}
