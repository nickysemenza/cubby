import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Interactive exception controls and live spending-category review paired with the server's
/// `explanation.blocks` checklists. Score, gate banners, tier grouping, and check wording come
/// from `explanation.blocks`.
struct QualityExceptionControlsSection: View {
    let breakdown: QualityBreakdown
    /// The record's live checks when the breakdown is an older publication; nil means the
    /// breakdown is itself current.
    let currentControls: [ExplainedQualityCheck]?
    @Bindable var inspection: FieldInspection

    private var interactiveChecks: [ExplainedQualityCheck] {
        breakdown.checks.filter { check in
            let live = control(for: check)
            let hasExceptionControl =
                check.exception != nil
                || (live != nil && check.state == .gap && !(live?.exceptionReasons.isEmpty ?? true))
            let hasCategoryReview =
                inspection.allowsActions && inspection.subject.entity == .expense
                && inspection.explanation?.currentQualityValues?.contains(where: {
                    $0.check == check.check && $0.field == "spendingCategoryId"
                }) == true
            return hasExceptionControl || hasCategoryReview
        }
    }

    var body: some View {
        if !interactiveChecks.isEmpty {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Exceptions & review", style: .inspector)
                ForEach(interactiveChecks, id: \.check) { check in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(check.label)
                            .font(.callout.weight(.medium))
                            .foregroundStyle(CubbyTokens.foreground)
                        if let reading = inspection.explanation?.currentQualityValues?.first(where: {
                            $0.check == check.check
                        }) {
                            CurrentCheckValue(reading: reading, inspection: inspection, expanded: true)
                        }
                        if let shown = control(for: check) ?? (check.exception == nil ? nil : check) {
                            QualityExceptionControl(
                                check: shown, allowsActions: control(for: check) != nil,
                                inspection: inspection)
                        }
                    }
                    .padding(.vertical, CubbyTokens.Space.xs)
                }
            }
        }
    }

    /// Exception actions follow the live check; one that no longer exists offers none.
    private func control(for check: ExplainedQualityCheck) -> ExplainedQualityCheck? {
        guard inspection.allowsActions else { return nil }
        guard let currentControls else { return check }
        return currentControls.first { $0.check == check.check }
    }
}

/// Minimal legacy fallback when talking to an older server without `explanation.blocks`.
struct QualityExplanationView: View {
    let breakdown: QualityBreakdown
    let currentControls: [ExplainedQualityCheck]?
    @Bindable var inspection: FieldInspection

    private var quality: QualityScore { QualityScore(breakdown: breakdown) }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                if quality.score != nil {
                    Text("\(quality.figure)/100").font(.cubbyTitle.monospacedDigit())
                } else {
                    Text(breakdown.exempt > 0 ? "All exempt" : "Not assessed").font(.cubbyTitle)
                }
                if let status = quality.statusLabel {
                    Text(status).font(.callout.weight(.medium))
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                Spacer(minLength: 0)
            }
            if !breakdown.summary.isEmpty {
                Text(breakdown.summary)
                    .font(.callout.monospacedDigit())
                    .fixedSize(horizontal: false, vertical: true)
            }
            ForEach(breakdown.checks, id: \.check) { check in
                CheckOutcomeRow(label: check.label, outcome: CheckOutcome(check))
            }
            QualityExceptionControlsSection(
                breakdown: breakdown, currentControls: currentControls, inspection: inspection)
        }
    }
}

/// Live exception controls for checks the published breakdown does not list.
struct CurrentQualityControls: View {
    let checks: [ExplainedQualityCheck]
    @Bindable var inspection: FieldInspection

    static func unlisted(in explanation: FieldExplanationOutput) -> [ExplainedQualityCheck] {
        let listed = Set((explanation.qualityBreakdown?.checks ?? []).map(\.check))
        return (explanation.currentQualityControls ?? []).filter {
            !listed.contains($0.check)
                && ($0.exception != nil || ($0.state == .gap && !$0.exceptionReasons.isEmpty))
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            CubbySectionHeader("Current exception controls", style: .inspector)
            ForEach(checks, id: \.check) { check in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(check.label).font(.callout)
                    QualityExceptionControl(
                        check: check, allowsActions: inspection.allowsActions, inspection: inspection)
                }
            }
        }
    }
}

/// A diagnostic can have an outcome without contributing to the score.
enum CheckOutcome {
    case result(ScoreSegment.State)
    case notApplicable
    case unknown(String)

    init(_ check: ExplainedQualityCheck) {
        switch check.state {
        case .satisfied: self = .result(.pass)
        case .gap:
            if check.kind == .defect {
                self = .result(.defect)
            } else if check.isEssential {
                self = .result(.essentialGap)
            } else {
                self = .result(.gap)
            }
        case .excepted: self = .result(.exempt)
        case .unrecognized: self = .unknown(check.stateLabel)
        }
    }

    init?(published: String?) {
        switch published {
        case "pass": self = .result(.pass)
        case "gap": self = .result(.gap)
        case "excepted": self = .result(.exempt)
        case "not_applicable": self = .notApplicable
        default: return nil
        }
    }

    var label: String {
        switch self {
        case .result(let state): state.label
        case .notApplicable: "Not applicable"
        case .unknown(let value): value
        }
    }

    var symbol: CubbyIcon {
        switch self {
        case .result(let state): state.symbol
        case .notApplicable: .decrement
        case .unknown: .info
        }
    }

    var ink: Color {
        if case .result(let state) = self { return state.ink }
        return CubbyTokens.graphiteSecondary
    }
}

struct CheckOutcomeRow: View {
    let label: String
    let outcome: CheckOutcome
    var points: String? = nil

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Image(outcome.symbol)
                .foregroundStyle(outcome.ink)
                .cubbyIconSlot(relativeTo: points == nil ? .caption : .callout)
                .accessibilityHidden(true)
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    checkLabel.fixedSize()
                    Spacer(minLength: 0)
                    status.fixedSize()
                    contribution.fixedSize()
                }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    checkLabel
                    HStack(alignment: .firstTextBaseline) {
                        status
                        Spacer(minLength: 0)
                        contribution
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var checkLabel: some View {
        Text(label).font(points == nil ? .caption : .callout)
            .foregroundStyle(CubbyTokens.foreground)
            .fixedSize(horizontal: false, vertical: true)
    }

    private var status: some View {
        Text(outcome.label).font(.caption).foregroundStyle(outcome.ink)
    }

    @ViewBuilder private var contribution: some View {
        if let points {
            Text(points).font(.callout.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .frame(minWidth: 58, alignment: .trailing)
        }
    }
}

/// A check's recorded exception and the server's commands for it. The draft lives in the
/// inspection, so closing the row, filtering, pinning or a failed save never loses it.
private struct QualityExceptionControl: View {
    let check: ExplainedQualityCheck
    let allowsActions: Bool
    @Bindable var inspection: FieldInspection
    @Environment(AppModel.self) private var appModel

    private var known: Bool { DataCheck.allCases.contains(DataCheck(rawValue: check.check)) }
    private var saving: Bool { inspection.savingChecks.contains(check.check) }
    private var permitted: [DataExceptionReason] {
        check.exceptionReasons.map(\.reason).filter(DataExceptionReason.allCases.contains)
    }

    private func label(_ reason: DataExceptionReason) -> String {
        check.exceptionReasons.first { $0.reason == reason }?.label
            ?? FieldKeyWords.spaced(reason.rawValue)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let recorded = check.exception { receipt(recorded) }
            if allowsActions, known {
                if let draft = Binding($inspection.exceptionDrafts[check.check]) {
                    editor(draft)
                } else {
                    HStack(spacing: CubbyTokens.Space.md) {
                        if !permitted.isEmpty, check.state == .gap || check.exception != nil {
                            Button {
                                inspection.exceptionDrafts[check.check] = .init(
                                    reason: check.exception.map(\.reason).flatMap {
                                        permitted.contains($0) ? $0 : nil
                                    },
                                    note: check.exception?.note ?? "")
                            } label: {
                                Text(
                                    check.exception == nil
                                        ? SharedCopy.QualityException.exempt
                                        : SharedCopy.QualityException.editException
                                )
                                .frame(minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                            }
                        }
                        if check.exception != nil {
                            Button {
                                Task { await inspection.clearException(check.check, appModel) }
                            } label: {
                                Text(
                                    check.state == .excepted
                                        ? SharedCopy.QualityException.reopenCheck
                                        : SharedCopy.QualityException.clear
                                )
                                .frame(minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                            }
                        }
                    }
                    .disabled(saving)
                }
            }
            if let error = inspection.exceptionErrors[check.check] {
                ActionFailureNotice(title: "Couldn’t update exception", diagnostic: error)
            }
            if saving { LoadingIndicator.spinner(label: "Saving exception") }
        }
        .font(.callout)
        .buttonStyle(.borderless)
    }

    private func receipt(_ recorded: ExplainedQualityCheck.Receipt) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(recorded.state == .stale ? "Exception needs review" : "Recorded exception")
                    .fontWeight(.medium)
                    .foregroundStyle(
                        recorded.state == .stale ? CubbyTokens.warningInk : CubbyTokens.foreground)
                if let date = recorded.recordedAt { DateDisplay(date: date) }
            }
            Text("\(label(recorded.reason)): \(recorded.note)")
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.caption)
    }

    @ViewBuilder private func editor(_ draft: Binding<FieldInspection.ExceptionDraft>) -> some View {
        if check.state == .gap, let after = check.previewScoreAfterExemption {
            Text("After exemption · \(ValueFormat.count(after))/100")
                .font(.caption.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        Picker(SharedCopy.QualityException.reason, selection: draft.reason) {
            Text("Choose a reason").tag(DataExceptionReason?.none)
            ForEach(permitted, id: \.self) { Text(label($0)).tag(Optional($0)) }
        }
        TextField(
            SharedCopy.QualityException.note,
            text: draft.note,
            prompt: Text(SharedCopy.QualityException.notePlaceholder),
            axis: .vertical
        )
        .textFieldStyle(.roundedBorder)
        HStack(spacing: CubbyTokens.Space.md) {
            Button {
                Task {
                    await inspection.saveException(check.check, permitted: permitted, appModel)
                }
            } label: {
                Text(SharedCopy.QualityException.accept)
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .disabled(saving || !draft.wrappedValue.canSave)
            Button {
                inspection.exceptionDrafts[check.check] = nil
            } label: {
                Text("Cancel")
                    .frame(minHeight: CubbyTokens.hitTarget)
                    .contentShape(Rectangle())
            }
            .disabled(saving)
        }
    }
}

/// Live values are supplied independently of the published score. Never infer an edit from a gap.
private struct CurrentCheckValue: View {
    let reading: FieldExplanationOutputCurrentQualityValuesItem
    let inspection: FieldInspection
    let expanded: Bool
    @Environment(AppModel.self) private var appModel
    @State private var expense: EntityRow?
    @State private var failure: String?
    @State private var attempt = 0

    private var envelope: FieldEnvelope? { reading.envelope.flatMap(FieldEnvelope.init) }
    private var source: String? {
        switch envelope?.result.decision?.provenance {
        case .own: "This record"
        case .inherited(let ref): ref.name.map { "From " + $0 } ?? "Inherited"
        case .default(let ref): ref?.name.map { "Default · " + $0 } ?? "Default"
        case .allocated: "Allocated"
        case .computed: "Calculated"
        default: nil
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if !reading.references.isEmpty {
                ForEach(reading.references, id: \.entityId) { ref in
                    RecordReferenceLink(
                        ref: RecordReference(entity: ref.entityKind, id: ref.entityId, title: ref.name),
                        hasMenu: false)
                }
            } else if let field = EntityCatalog[inspection.subject.entity].field(reading.field),
                let text = EntityFieldValue.text(reading.value, field: field)
            {
                Text(text).monospacedDigit().textSelection(.enabled)
            }
            if let source { Text(source).font(.caption).foregroundStyle(.secondary) }
            if reading.truncated { Text("Partial value").font(.caption) }
            if case .cached(_, _, .stale) = envelope?.result {
                Label(FieldEnvelopePresentation.staleLabel, icon: .warning)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.warningInk)
            }
            if inspection.allowsActions, inspection.subject.entity == .expense,
                reading.field == "spendingCategoryId", case .editable = envelope?.controls,
                expanded || inspection.categoryDraft
            {
                if let expense {
                    SpendingImpactReview(expense: expense, inspection: inspection)
                } else {
                    if let failure { ActionFailureNotice(message: failure) }
                    Button {
                        attempt += 1
                    } label: {
                        Text(failure == nil ? "Review spending category" : "Retry category")
                            .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .task(id: attempt) {
                        guard attempt > 0 else { return }
                        do {
                            let row = try await appModel.client.row(
                                EntityCatalog[.expense], id: inspection.subject.id)
                            try Task.checkCancellation()
                            expense = row
                            if row == nil { failure = "Expense unavailable" }
                        } catch {
                            if !Task.isCancelled { failure = error.userMessage }
                        }
                    }
                }
            }
        }
        .font(.callout)
    }
}
