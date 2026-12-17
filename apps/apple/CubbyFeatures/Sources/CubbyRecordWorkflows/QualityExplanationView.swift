import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Which counted checks the breakdown lists. Diagnostics sit outside the score and the filter.
enum QualityCheckFilter: String, CaseIterable {
    case all = "All"
    case missing = "Missing"
    case passed = "Passed"
    case exempt = "Exempt"

    func admits(_ check: ExplainedQualityCheck) -> Bool {
        switch self {
        case .all: true
        case .missing: check.state == .gap
        case .passed: check.state == .satisfied
        case .exempt: check.state == .excepted
        }
    }
}

/// How a quality score is made: the score and its denominator, one segment per counted check, then
/// each check's contribution with open ones first. Picking a segment opens its row and the other
/// way round. Diagnostics are listed apart because they never move the score.
struct QualityExplanationView: View {
    let breakdown: QualityBreakdown
    /// The record's live checks when the breakdown is an older publication; nil means the
    /// breakdown is itself current.
    let currentControls: [ExplainedQualityCheck]?
    @Bindable var inspection: FieldInspection
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private var quality: QualityScore { QualityScore(breakdown: breakdown) }
    private var counted: [ExplainedQualityCheck] {
        breakdown.checks.filter(\.counts).sorted { $0.exceptionRank < $1.exceptionRank }
    }
    private var diagnostics: [ExplainedQualityCheck] {
        breakdown.checks.filter { !$0.counts }.sorted { $0.exceptionRank < $1.exceptionRank }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            score
            if !quality.segments.isEmpty {
                SegmentedScoreBar(
                    segments: quality.segments, label: "Quality checks", selection: $inspection.check)
                readout
            }
            if breakdown.checks.isEmpty {
                Text(breakdown.summary).font(.callout.monospacedDigit())
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !counted.isEmpty { countedChecks }
            if !diagnostics.isEmpty {
                VStack(alignment: .leading, spacing: 0) {
                    InspectorSectionLabel("Diagnostics · outside the score")
                    ForEach(diagnostics, id: \.check) { row($0) }
                }
            }
        }
        .onChange(of: inspection.check.locked) { _, picked in
            // A picked segment always has its row on screen.
            guard let check = breakdown.checks.first(where: { $0.check == picked }),
                !inspection.checkFilter.admits(check)
            else { return }
            inspection.checkFilter = .all
        }
    }

    private var score: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            if quality.score != nil {
                Text("\(quality.figure)/100").font(.cubbyTitle.monospacedDigit())
            } else {
                Text(breakdown.exempt > 0 ? "All exempt" : "Not assessed").font(.cubbyTitle)
            }
            if let status = quality.statusLabel {
                Text(status).font(.callout.weight(.medium))
                    .foregroundStyle(
                        breakdown.status == .complete ? CubbyTokens.graphiteSecondary : CubbyTokens.warningInk
                    )
            }
            Spacer(minLength: 0)
            Text([quality.fraction, quality.exemptText].compactMap { $0 }.joined(separator: " · "))
                .font(.callout.monospacedDigit())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(quality.spoken)
    }

    /// The picked check's share, or what any check is worth. One line either way, so picking
    /// never moves the rows beneath.
    private var readout: some View {
        Group {
            if let check = breakdown.checks.first(where: { $0.check == inspection.check.active }) {
                Text("\(check.label) · \(CheckOutcome(check).label) · \(contribution(check))")
                    .foregroundStyle(CubbyTokens.foreground)
            } else if quality.counted > 0 {
                let points = ScorePoints.text(ScorePoints.each(counted: quality.counted))
                Text("\(quality.fraction ?? "") counted checks passed · each is worth \(points)")
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            } else {
                Text("No check counts toward a score.").foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .font(.caption.monospacedDigit())
        .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 1)
    }

    private func contribution(_ check: ExplainedQualityCheck) -> String {
        ScorePoints.contribution(check.counts ? check.scoreState : nil, counted: quality.counted)
    }

    @ViewBuilder private var countedChecks: some View {
        let options = QualityCheckFilter.allCases.map { filter in
            let count = counted.filter(filter.admits).count
            return (value: filter, label: "\(filter.rawValue) \(ValueFormat.count(count))")
        }
        if dynamicTypeSize.isAccessibilitySize {
            // Four counted segments cannot hold their words at these sizes.
            Picker("Filter checks", selection: $inspection.checkFilter) {
                ForEach(options, id: \.value) { Text($0.label).tag($0.value) }
            }
            .pickerStyle(.menu)
        } else {
            ChoiceStrip("Filter checks", selection: $inspection.checkFilter, options: options)
        }
        let visible = counted.filter(inspection.checkFilter.admits)
        if visible.isEmpty {
            Text("No checks in this view.").foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        VStack(alignment: .leading, spacing: 0) {
            ForEach(visible, id: \.check) { row($0) }
        }
    }

    private func row(_ check: ExplainedQualityCheck) -> some View {
        QualityCheckRow(
            check: check, contribution: contribution(check),
            spoken: ScorePoints.spoken(check.counts ? check.scoreState : nil, counted: quality.counted),
            control: control(for: check), inspection: inspection)
    }

    /// Exception actions follow the live check; one that no longer exists offers none.
    private func control(for check: ExplainedQualityCheck) -> ExplainedQualityCheck? {
        guard inspection.allowsActions else { return nil }
        guard let currentControls else { return check }
        return currentControls.first { $0.check == check.check }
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
            InspectorSectionLabel("Current exception controls")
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

/// One check: state and contribution on an aligned line; what it means, its exception and its
/// identifiers once picked. An open check always says what is missing.
private struct QualityCheckRow: View {
    let check: ExplainedQualityCheck
    let contribution: String
    let spoken: String
    let control: ExplainedQualityCheck?
    @Bindable var inspection: FieldInspection

    private var picked: Bool { inspection.check.active == check.check }
    private var isOpen: Bool { inspection.check.locked == check.check }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Button {
                inspection.check.toggle(check.check)
            } label: {
                heading
            }
            .buttonStyle(.plain)
            .accessibilityLabel("\(check.label), \(CheckOutcome(check).label), \(spoken)")
            .accessibilityHint(isOpen ? "Hides the details" : "Shows the details")
            .accessibilityAddTraits(isOpen ? .isSelected : [])
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                if let reading = inspection.explanation?.currentQualityValues?.first(where: {
                    $0.check == check.check
                }) {
                    CurrentCheckValue(reading: reading, inspection: inspection, expanded: isOpen)
                }
                if isOpen {
                    Text(check.description).font(.callout)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if isOpen, let shown = control ?? (check.exception == nil ? nil : check) {
                    QualityExceptionControl(
                        check: shown, allowsActions: control != nil, inspection: inspection)
                }
                if isOpen {
                    Text("\(check.weightLabel) · \(check.facet) · \(check.check)")
                        .font(.caption.monospaced()).textSelection(.enabled)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .padding(.leading, CubbyTokens.Space.xl)
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .padding(.horizontal, CubbyTokens.Space.xs)
        .background(picked ? CubbyTokens.interaction.opacity(0.1) : .clear)
        .overlay(alignment: .bottom) {
            Rectangle().fill(CubbyTokens.hairline).frame(height: CubbyTokens.hairlineWidth)
        }
        .onHover { inside in
            // Reading a row points at its segment, as the segment points at its row.
            inspection.check.preview(inside ? check.check : nil)
        }
        .accessibilityElement(children: .contain)
    }

    private var heading: some View {
        CheckOutcomeRow(label: check.label, outcome: CheckOutcome(check), points: contribution)
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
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
        case .gap: self = .result(check.kind == .defect ? .defect : .gap)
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
                VStack(alignment: .leading, spacing: 2) {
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
                            Button(check.exception == nil ? "Record exception" : "Edit exception") {
                                inspection.exceptionDrafts[check.check] = .init(
                                    reason: check.exception.map(\.reason).flatMap {
                                        permitted.contains($0) ? $0 : nil
                                    },
                                    note: check.exception?.note ?? "")
                            }
                        }
                        if check.exception != nil {
                            Button("Clear exception") {
                                Task { await inspection.clearException(check.check, appModel) }
                            }
                        }
                    }
                    .disabled(saving)
                    .frame(minHeight: CubbyTokens.hitTarget)
                }
            }
            if let error = inspection.exceptionErrors[check.check] {
                ActionFailureNotice(title: "Couldn’t update exception", diagnostic: error)
            }
            if saving { ProgressView().controlSize(.small).accessibilityLabel("Saving exception") }
        }
        .font(.callout)
        .buttonStyle(.borderless)
    }

    private func receipt(_ recorded: ExplainedQualityCheck.Receipt) -> some View {
        VStack(alignment: .leading, spacing: 2) {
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
        Picker("Exception reason", selection: draft.reason) {
            Text("Choose a reason").tag(DataExceptionReason?.none)
            ForEach(permitted, id: \.self) { Text(label($0)).tag(Optional($0)) }
        }
        TextField("Exception note", text: draft.note, axis: .vertical)
            .textFieldStyle(.roundedBorder)
            .accessibilityLabel("Exception note")
        HStack(spacing: CubbyTokens.Space.md) {
            Button("Save exception") {
                Task {
                    await inspection.saveException(check.check, permitted: permitted, appModel)
                }
            }
            .disabled(saving || !draft.wrappedValue.canSave)
            Button("Cancel") { inspection.exceptionDrafts[check.check] = nil }.disabled(saving)
        }
        .frame(minHeight: CubbyTokens.hitTarget)
    }
}

/// The small heading every inspector section uses.
struct InspectorSectionLabel: View {
    private let text: String

    init(_ text: String) { self.text = text }

    var body: some View {
        Text(text.uppercased()).font(.caption2.weight(.semibold)).tracking(0.6)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .accessibilityAddTraits(.isHeader)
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
                Text(FieldEnvelopePresentation.staleLabel).font(.caption)
            }
            if inspection.allowsActions, inspection.subject.entity == .expense,
                reading.field == "spendingCategoryId", case .editable = envelope?.controls,
                expanded || inspection.categoryDraft
            {
                if let expense {
                    SpendingImpactReview(expense: expense, inspection: inspection)
                } else {
                    if let failure { Text(failure).foregroundStyle(CubbyTokens.destructive) }
                    Button(failure == nil ? "Review spending category" : "Retry category") {
                        attempt += 1
                    }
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
