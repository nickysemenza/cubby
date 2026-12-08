import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// One snapshot owns the header and its panel, including decisions and read errors.
@MainActor @Observable
final class MachineryModel {
    var output: MachineryReadOutput?
    var error: ErrorDiagnostic?
    var pending = false
    var notice: String?
    var approvalPreview: MachineryPreviewDriftOutput?
    var read: Machinery? { output?.machinery }
    var supported: Bool {
        guard let read else { return false }
        if case .unrecognized = read.stage { return false }
        return true
    }

    func load(_ app: AppModel, subject: EntityRef, field: String? = nil) async {
        guard subject.entity.hasRecordMachinery else { return }
        error = nil
        do {
            let output = try await app.client.readMachinery(
                .init(entity: subject.entity, id: subject.id, field: field))
            try Task.checkCancellation()
            self.output = output
        } catch  where error.isCancellation {
        } catch {
            self.error = app.handleInlineError(error, context: "machinery.read")
        }
    }

    func decide(
        _ app: AppModel, subject: EntityRef, field: String?, decision: MachineryDecideInputDecisionsItem
    ) async {
        guard !pending, supported, DecisionChannel.allCases.contains(decision.channel),
            DecisionKind.allCases.contains(decision.kind)
        else { return }
        pending = true
        error = nil
        defer { pending = false }
        do {
            let result = try await app.client.decideMachinery(
                .init(entity: subject.entity, id: subject.id, decisions: [decision]))
            notice = result.notice ?? FieldEnvelopePresentation.decidedNote
            app.recordEntityMutation(keys: [subject.entity])
            await load(app, subject: subject, field: field)
        } catch  where error.isCancellation {
        } catch {
            self.error = app.handleInlineError(error, context: "machinery.decide")
        }
    }

    func act(_ app: AppModel, subject: EntityRef, field: String?, action: some Encodable)
        async
    {
        do {
            // The generated action and write input have distinct structural JSON names.
            let json = try JSONValue(encoding: action)
            let decision = try json.decoded(MachineryDecideInputDecisionsItem.self)
            await decide(app, subject: subject, field: field, decision: decision)
        } catch  where error.isCancellation {
        } catch {
            self.error = app.handleInlineError(error, context: "machinery.act")
        }
    }

    func previewApproval(
        _ app: AppModel, subject: EntityRef, scope: MachineryPreviewDriftInputScope
    ) async {
        guard !pending, supported, let drift = read?.drift else { return }
        pending = true
        error = nil
        approvalPreview = nil
        defer { pending = false }
        do {
            approvalPreview = try await app.client.previewMachineryDrift(
                .init(entity: subject.entity, id: subject.id, proposalHash: drift.proposalHash, scope: scope))
        } catch  where error.isCancellation {
        } catch {
            self.error = app.handleInlineError(error, context: "machinery.previewDrift")
        }
    }

    func approve(
        _ app: AppModel,
        subject: EntityRef,
        field: String?,
        token: String,
        keepRecorded: Bool? = nil
    ) async {
        guard !pending, error == nil, supported, approvalPreview?.token == token else { return }
        pending = true
        error = nil
        defer { pending = false }
        var applied = 0
        var kept = 0
        var stale = 0
        var busy = 0
        var missing = 0
        var refused = 0
        var outcomes: [MachineryApproveDriftOutputOutcomesItem] = []
        var nextToken: String? = token
        do {
            while let batchToken = nextToken {
                let result = try await app.client.approveMachineryDrift(
                    .init(token: batchToken, keepRecorded: keepRecorded)
                )
                applied += result.applied
                kept += result.kept
                stale += result.stale
                busy += result.busy
                missing += result.missing
                refused += result.refused
                outcomes.append(contentsOf: result.outcomes)
                nextToken = result.nextToken
                if result.remaining > 0 {
                    let done = applied + kept + stale + busy + missing + refused
                    notice = "Approving… \(done) done, \(result.remaining) remaining."
                }
            }
            let combined = MachineryApproveDriftOutput(
                applied: applied,
                kept: kept,
                stale: stale,
                busy: busy,
                missing: missing,
                refused: refused,
                remaining: 0,
                nextToken: nil,
                outcomes: outcomes
            )
            notice = FieldEnvelopePresentation.approvalNote(combined)
            approvalPreview = nil
            if applied > 0 || kept > 0 { app.recordEntityMutation(keys: [subject.entity]) }
            await load(app, subject: subject, field: field)
        } catch  where error.isCancellation {
            if applied > 0 || kept > 0 { app.recordEntityMutation(keys: [subject.entity]) }
        } catch {
            if applied > 0 || kept > 0 { app.recordEntityMutation(keys: [subject.entity]) }
            self.error = app.handleInlineError(error, context: "machinery.approveDrift")
        }
    }

}

struct MachineryPanel: View {
    let model: MachineryModel
    let subject: EntityRef
    var field: String? = nil
    var allowsActions = true
    @Environment(AppModel.self) private var app
    @State private var showingApproval = false
    private typealias Words = FieldEnvelopePresentation

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if let read = model.read {
                if read.gaps.total == 0 && read.inputs.total == 0 && read.drift == nil {
                    Text(Words.emptyMachineryLabel)
                }
                if read.gaps.total > 0 {
                    heading("Gaps", shown: read.gaps.shown, total: read.gaps.total)
                    ForEach(Array(read.gaps.items.enumerated()), id: \.offset) { _, gap in
                        gapRow(gap)
                    }
                }
                if read.inputs.total > 0 {
                    heading(
                        "Inputs in the order Cubby used them", shown: read.inputs.shown,
                        total: read.inputs.total)
                    ForEach(Array(read.inputs.items.enumerated()), id: \.offset) { _, input in
                        inputRow(input)
                    }
                }
                if let drift = read.drift {
                    Text("Proposed change").font(.headline)
                    Text(
                        "New evidence or a Sweep proposed this change. Approving issues \(drift.askCount) \(drift.askCount == 1 ? "ask" : "asks") \(drift.estimatedCostMicros.map { "for about \(Words.costLabel($0))" } ?? "of unknown cost")."
                    )
                    MachineryRaw(label: "Exact difference", value: raw(drift.difference))
                    if allowsActions {
                        Button("Review approval") { openApproval(.item) }
                        Button("Review all changes of this kind") { openApproval(.class) }
                    }
                    DisclosureGroup("Proposal") {
                        MachineryRaw(label: "Proposal hash", value: drift.proposalHash)
                        MachineryRaw(label: "Inputs hash", value: drift.inputsHash)
                    }
                }
                ForEach(Array((read.passes ?? []).enumerated()), id: \.offset) { _, pass in
                    DisclosureGroup("\(Words.stageLabel(pass.stage.rawValue)) · \(pass.name)") {
                        Text(
                            Words.attemptsLabel(
                                n: pass.attempts, max: pass.maxAttempts,
                                nextAt: pass.availableAt.map(Words.instant)))
                        if let error = pass.lastError { DiagnosticMessage(message: error) }
                    }
                }
                ForEach(Array(read.scopes.enumerated()), id: \.offset) { _, scope in
                    if let error = scope.error {
                        DisclosureGroup("Scope errors") {
                            MachineryRaw(label: "\(scope.kind) · \(error.class)", value: error.raw)
                        }
                    }
                }
                if read.truncated { Text("This read was cut at its size limit; later rows are not shown.") }
                Text("Total cost \(Words.costLabel(read.totalCostMicros))")
            } else if model.output == nil && model.error == nil {
                ProgressView("Loading machinery")
            }
            if let notice = model.notice { Text(notice).accessibilityAddTraits(.updatesFrequently) }
            if let error = model.error {
                InlineLoadFailure(diagnostic: error) { await model.load(app, subject: subject, field: field) }
            }
        }
        .font(.callout)
        .monospacedDigit()
        .fixedSize(horizontal: false, vertical: true)
        .buttonStyle(.borderless)
        .disabled(model.pending)
        .accessibilityElement(children: .contain)
        .sheet(isPresented: $showingApproval) {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Text(
                            "Approval covers the proposals shown here. Cubby skips proposals whose inputs or writes change."
                        )
                        if let preview = model.approvalPreview {
                            ForEach(preview.proposals, id: \.key) { proposal in
                                Text(proposal.record).font(.headline)
                                if proposal.askCount > 0 {
                                    let cost =
                                        proposal.estimatedCostMicros.map { Words.costLabel(Int($0)) }
                                        ?? "Unknown cost"
                                    Text("\(proposal.askCount.formatted()) Asks · \(cost)")
                                }
                                MachineryRaw(label: "Exact difference", value: raw(proposal.difference))
                            }
                            if preview.token == nil { Text("No current proposals match this review.") }
                        } else if model.pending {
                            ProgressView("Reading proposed writes")
                        }
                        if let error = model.error {
                            ActionFailureNotice(title: "Machinery error", diagnostic: error)
                        }
                    }
                    .padding()
                }
                .navigationTitle("Review exact writes")
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { showingApproval = false }.disabled(model.pending)
                    }
                    if let token = model.approvalPreview?.token {
                        ToolbarItem(placement: .confirmationAction) {
                            Button("Accept listed writes") {
                                Task {
                                    await model.approve(app, subject: subject, field: field, token: token)
                                    if model.approvalPreview == nil { showingApproval = false }
                                }
                            }
                            .disabled(model.pending || model.error != nil)
                        }
                        ToolbarItem(placement: .automatic) {
                            Button("Keep as recorded") {
                                Task {
                                    await model.approve(
                                        app, subject: subject, field: field, token: token, keepRecorded: true
                                    )
                                    if model.approvalPreview == nil { showingApproval = false }
                                }
                            }
                            .disabled(model.pending || model.error != nil)
                        }
                    }
                }
            }
            .interactiveDismissDisabled(model.pending)
        }
    }

    private func openApproval(_ scope: MachineryPreviewDriftInputScope) {
        model.approvalPreview = nil
        showingApproval = true
        Task { await model.previewApproval(app, subject: subject, scope: scope) }
    }

    private func heading(_ label: String, shown: Int, total: Int) -> some View {
        VStack(alignment: .leading) {
            Text(label).font(.headline)
            if let coverage = Words.coverageLabel(shown: shown, total: total) {
                Text(coverage).foregroundStyle(.secondary)
            }
        }
    }

    private func gapRow(_ gap: MachineryGapsItemsItem) -> some View {
        let unknown = gap.askState == .value(.unknown)
        let status = Words.gapStatus(gap)
        return VStack(alignment: .leading, spacing: 6) {
            Text("\(Words.rowStatusLabel(status)) · \(gap.input)").fontWeight(.medium)
            Text("from \(Words.actorLabel(gap.actor))")
            if let since = gap.since { Text("Since \(Words.instant(since))") }
            if let queue = gap.queue {
                Text(
                    "\(queue.position) of \(queue.of) in line · \(Words.etaLabel(queue.eta.map(Words.instant)))"
                )
            }
            if let attempts = gap.attempts {
                Text(
                    Words.attemptsLabel(
                        n: attempts.n, max: attempts.max, nextAt: attempts.nextAt.map(Words.instant)))
            }
            if unknown { Text(Words.unknownCallNote) }
            if allowsActions {
                let actions = gap.actions.filter { $0.field != "approval" }
                ForEach(Array(actions.enumerated()), id: \.offset) { _, action in
                    Button(action.label) {
                        Task { await model.act(app, subject: subject, field: field, action: action) }
                    }
                    .disabled(
                        !model.supported || !DecisionChannel.allCases.contains(action.channel)
                            || !DecisionKind.allCases.contains(action.kind))
                }
            }
            if let error = gap.lastError {
                DisclosureGroup("Raw error") { MachineryRaw(label: error.class, value: error.raw) }
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
    }

    private func inputRow(_ input: MachineryInputsItemsItem) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(
                "\(Words.rowStatusLabel(Words.inputRowStatus(input))) · \(Words.inputKindLabel(input.kind.rawValue))"
            )
            .fontWeight(.medium)
            if let source = input.source { sourceLink(source) }
            if let decision = input.decision {
                Text(
                    "\(Words.decisionChannelLabel(decision.channel.rawValue)) · \(Words.decisionKindLabel(decision.kind.rawValue))"
                )
                if let superseded = decision.supersededBy { Text("Superseded by \(superseded)") }
            }
            if let by = input.by { Text("by \(by)") }
            if let at = input.at { Text(Words.instant(at)) }
            if let answer = input.answer {
                DisclosureGroup("Raw") {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("Model · \(answer.model ?? "None")")
                        Text("Tier · \(answer.tier ?? "None")")
                        Text("Cost · \(answer.costMicros.map(Words.costLabel) ?? "None")")
                        MachineryRaw(label: "Input hash", value: answer.inputHash)
                        if let error = answer.rawError { MachineryRaw(label: "Raw error", value: error) }
                    }
                }
            }
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder private func sourceLink(_ code: String) -> some View {
        if let entity = EntityCatalog.descriptor(forShortcode: code)?.key {
            NavigationLink(code, value: Route.entityDetail(entity, id: code))
        } else {
            Text(code).monospaced()
        }
    }

    private func raw(_ value: some Encodable) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return (try? encoder.encode(value)).flatMap { String(data: $0, encoding: .utf8) }
            ?? "Unsupported value"
    }
}

struct MachineryRaw: View {
    let label: String
    let value: String
    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            Text(value).font(.caption.monospaced()).textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            Button("Copy \(label)") { Clipboard.copy(value) }
        }
    }
}
