import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// Loads and answers open `NeedsYouQuestion` rows for one record (`workQueue.forRecord`).
@MainActor @Observable
final class RecordNeedsYouModel {
    private(set) var questions: [NeedsYouQuestionWire] = []
    private(set) var answeredIDs: Set<String> = []
    private(set) var answeringID: String?
    private(set) var error: String?
    private(set) var actionError: String?
    private(set) var notice: String?
    private var loadedRecordID: String?

    var openQuestions: [NeedsYouQuestionWire] {
        questions.filter { question in
            guard let id = question.id else { return true }
            return !answeredIDs.contains(id)
        }
    }

    var hasContent: Bool {
        !openQuestions.isEmpty || error != nil || actionError != nil || notice != nil
    }

    /// True only when this question has a non-nil ID matching the in-flight answer request.
    func isAnswering(_ question: NeedsYouQuestionWire) -> Bool {
        guard let id = question.id else { return false }
        return answeringID == id
    }

    /// Unknown question kinds carry no ID and must never offer answer buttons.
    static func canAnswer(_ question: NeedsYouQuestionWire) -> Bool {
        question.id != nil && !question.actions.isEmpty
    }

    func load(recordID: String, descriptor: EntityDescriptor, client: CubbyClient) async {
        guard descriptor.shortcodePrefix != nil else {
            questions = []
            error = nil
            return
        }
        if loadedRecordID != recordID {
            loadedRecordID = recordID
            questions = []
            answeredIDs = []
            error = nil
            actionError = nil
            notice = nil
        }
        do {
            let items = try await client.recordNeedsYou(id: recordID)
            guard !Task.isCancelled else { return }
            questions = items
            error = nil
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            self.error = error.userMessage
            Diagnostics.report(error, context: "recordPage.needsYou.load")
        }
    }

    func answer(
        _ question: NeedsYouQuestionWire,
        with action: NeedsYouAction,
        client: CubbyClient,
        recordID: String,
        descriptor: EntityDescriptor,
        onMutation: (() -> Void)? = nil
    ) async {
        guard Self.canAnswer(question), let questionID = question.id, answeringID == nil else {
            return
        }
        answeringID = questionID
        actionError = nil
        notice = nil
        defer { answeringID = nil }
        do {
            let result = try await client.decideNeedsYou(questionId: questionID, actionId: action.id)
            answeredIDs.insert(questionID)
            let trimmedNotice = result.notice?.trimmingCharacters(in: .whitespacesAndNewlines)
            notice = (trimmedNotice?.isEmpty == false) ? trimmedNotice : nil
            onMutation?()
            await load(recordID: recordID, descriptor: descriptor, client: client)
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            let message = error.userMessage
            Diagnostics.report(error, context: "recordPage.needsYou.decide")
            await load(recordID: recordID, descriptor: descriptor, client: client)
            actionError = message
        }
    }

    func answer(
        _ question: NeedsYouQuestionWire,
        with action: NeedsYouAction,
        appModel: AppModel,
        recordID: String,
        descriptor: EntityDescriptor
    ) async {
        await answer(
            question,
            with: action,
            client: appModel.client,
            recordID: recordID,
            descriptor: descriptor
        ) {
            appModel.recordEntityMutation(keys: [descriptor.key])
        }
    }
}

/// Needs you for one record: open Needs you questions plus failing quality checks, matching web's
/// record page strip. One collapsed row names what waits; opening it lists each item with its own
/// action. Nothing waiting draws nothing.
struct DetailNeedsRow: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var quality: DetailQualityModel?
    var needsYou: RecordNeedsYouModel?
    @Environment(AppModel.self) private var appModel
    @Environment(InspectorDock.self) private var dock: InspectorDock?
    @State private var expanded = false
    @State private var opened: InspectionTrail?

    private var openQuestions: [NeedsYouQuestionWire] { needsYou?.openQuestions ?? [] }
    private var failing: [DetailQualityModel.Check] { quality?.failing ?? [] }
    private var count: Int { openQuestions.count + failing.count }
    private var notice: String? { needsYou?.notice }
    private var errors: [String] {
        [needsYou?.error, needsYou?.actionError, quality?.error].compactMap { $0 }
    }

    /// The first things waiting, by name, so the closed row already says what it holds.
    private var summary: String {
        let names =
            openQuestions.map { $0.prompt ?? $0.kindLabel }
            + failing.map(\.label)
        if !names.isEmpty {
            let shown = names.prefix(2).joined(separator: ", ")
            return names.count > 2 ? "\(shown), +\(names.count - 2)" : shown
        }
        return errors.first ?? notice ?? ""
    }

    var body: some View {
        if count > 0 || !errors.isEmpty || notice != nil {
            DisclosureGroup(isExpanded: $expanded) {
                items
            } label: {
                // A list flattens a disclosure group into separate rows. Anchor
                // the presentation to the persistent label, not the group.
                label
                    #if os(iOS)
                        .sheet(item: $opened) { FieldInspectorPanel(trail: $0) { opened = nil } }
                    #else
                        .popover(item: $opened) { FieldInspectorPanel(trail: $0) { opened = nil } }
                    #endif
            }
            .accessibilityIdentifier("detail.needs")
        }
    }

    /// The quality breakdown opened on this check, where it can be explained or exempted.
    private func open(_ check: DetailQualityModel.Check) {
        guard let field = descriptor.field(DetailQualityModel.fieldKey) else { return }
        let inspection = FieldInspection(
            field: field, subject: EntityRef(entity: descriptor.key, id: row.id),
            displayed: FieldEnvelope.of(row.raw, field: field))
        inspection.pick(check: check.id)
        opened = InspectionTrail.open(inspection, dock: dock)
    }

    // A missing settlement can resolve with the next bank sync; open Needs you questions always lead as Needs you.
    private var heading: String {
        !openQuestions.isEmpty || descriptor.key != .purchase ? "Needs you" : "Purchase checks"
    }

    private var label: some View {
        HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            Image(.task)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .cubbyIconSlot(relativeTo: .footnote)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(heading)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                if !summary.isEmpty {
                    Text(summary)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            if count > 0 { LiveCountBadge(count: count, attention: true) }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
        .frame(minHeight: CubbyTokens.touchTarget)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(heading), \(count): \(summary)")
    }

    @ViewBuilder private var items: some View {
        ForEach(openQuestions.indices, id: \.self) { index in
            let question = openQuestions[index]
            RecordNeedsYouQuestionRow(
                question: question,
                recordID: row.id,
                isAnswering: needsYou?.isAnswering(question) ?? false,
                disabled: needsYou?.answeringID != nil
            ) { action in
                guard let needsYou else { return }
                Task {
                    await needsYou.answer(
                        question,
                        with: action,
                        appModel: appModel,
                        recordID: row.id,
                        descriptor: descriptor)
                }
            }
        }
        if let notice {
            Label(notice, icon: .approve)
                .font(.caption)
                .foregroundStyle(CubbyTokens.foregroundSecondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("detail.needs.notice")
        }
        ForEach(failing) { check in
            Button {
                open(check)
            } label: {
                HStack(alignment: .firstTextBaseline) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Label(check.label, icon: .warning)
                            .font(.subheadline)
                        Text(check.detail)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Image(.info).foregroundStyle(.secondary).accessibilityHidden(true)
                }
                .frame(minHeight: CubbyTokens.hitTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("Shows this check in the quality breakdown")
        }
        ForEach(errors, id: \.self) { error in
            Text(error)
                .font(.caption)
                .foregroundStyle(CubbyTokens.destructive)
                .textSelection(.enabled)
        }
    }
}

/// One open Needs you question rendered inside a record page's Needs you disclosure.
private struct RecordNeedsYouQuestionRow: View {
    let question: NeedsYouQuestionWire
    let recordID: String
    let isAnswering: Bool
    let disabled: Bool
    let onAnswer: (NeedsYouAction) -> Void

    @Environment(AppModel.self) private var appModel

    private var suggestion: NeedsYouAiSuggestion? { question.aiSuggestion }

    private var recommendedActionID: String? {
        suggestion?.actionId
            ?? question.actions.first(where: { $0.kind == .acknowledgeAlert })?.id
    }

    private var counterparts: [NeedsYouEntityRef] {
        guard question.isDuplicateOrConflict else { return [] }
        if let primary = question.primaryRef, primary.id != recordID {
            return [primary]
        }
        return question.candidateRefs.filter { $0.id != recordID }
    }

    private var suggestedAction: NeedsYouAction? {
        guard let id = suggestion?.actionId else { return nil }
        return question.actions.first { $0.id == id }
    }

    private func refName(_ ref: NeedsYouEntityRef) -> String? {
        guard let key = EntityKey(rawValue: ref.entity.rawValue) else { return ref.displayLabel }
        let recordRef = RecordReference(
            entity: key, id: ref.id, title: ref.displayLabel,
            qualifier: ref.qualifier.valueIfPresent ?? nil, fact: ref.displayFact
        ).resolved(in: appModel)
        return recordRef.isNamed ? recordRef.label : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if question.isAlert || question.missingFact != nil {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    if question.isAlert {
                        StatusPill(text: SharedCopy.NeedsYou.alert, tone: .signal)
                        if let anomaly = question.anomaly {
                            StatusPill(text: anomaly.codeLabel, tone: .urgency, symbol: .warning)
                                .symbolVariant(.fill)
                        }
                    } else if question.missingFact != nil {
                        StatusPill(text: SharedCopy.NeedsYou.missingFact, tone: .neutral)
                    }
                }
            }
            Text(question.prompt ?? "Needs your answer")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
            if !counterparts.isEmpty {
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    Text("vs")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    ForEach(counterparts.prefix(3), id: \.id) { ref in
                        if let key = EntityKey(rawValue: ref.entity.rawValue) {
                            RecordReferenceLink(
                                ref: RecordReference(
                                    entity: key, id: ref.id, title: ref.displayLabel,
                                    qualifier: ref.qualifier.valueIfPresent ?? nil, fact: ref.displayFact),
                                style: .chip)
                        } else {
                            Text(ref.displayLabel ?? ref.id).font(.caption)
                        }
                    }
                    if counterparts.count > 3 {
                        Text("+\(ValueFormat.count(counterparts.count - 3)) more")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
            if let anomaly = question.anomaly {
                Text(anomalyText(anomaly))
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else if let fact = question.missingFact {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs / 2) {
                    Text(fact.fact)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                    Text(missingFactDetail(fact))
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            } else if let reason = question.reason, !reason.isEmpty {
                Text(reason)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let suggestion {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs / 2) {
                    WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                        StatusPill(
                            text:
                                "AI · \(suggestion.confidence.formatted(.percent.precision(.fractionLength(0))))",
                            tone: .proposal,
                            symbol: .ai)
                        if let suggestedAction {
                            Text(
                                SharedCopy.NeedsYou.suggests(
                                    action: question.label(for: suggestedAction, naming: refName))
                            )
                            .font(.caption.weight(.medium))
                            .foregroundStyle(CubbyTokens.foreground)
                        }
                    }
                    if !suggestion.rationale.isEmpty {
                        Text(suggestion.rationale)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                if RecordNeedsYouModel.canAnswer(question), let qid = question.id {
                    ForEach(question.actions, id: \.id) { action in
                        let label = question.label(for: action, naming: refName)
                        if action.kind == .uploadEvidence {
                            OpenOnWebButton(
                                target: .route(path: "/work", query: ["question": qid]),
                                label: label)
                        } else if action.id == recommendedActionID {
                            Button(label) { onAnswer(action) }
                                .buttonStyle(.borderedProminent)
                                .controlSize(.small)
                        } else {
                            Button(label) { onAnswer(action) }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                        }
                    }
                } else if question.id == nil {
                    Text("Update Cubby or review on web to answer this question.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                if let qid = question.id {
                    OpenOnWebButton(
                        target: .route(path: "/work", query: ["question": qid]),
                        label: "Review in Work")
                } else {
                    OpenOnWebButton(
                        target: .route(path: "/work"),
                        label: "Review in Work")
                }
            }
            .disabled(isAnswering || disabled)
            .overlay(alignment: .trailing) {
                if isAnswering { LoadingIndicator.spinner(label: "Saving answer") }
            }
        }
        .padding(CubbyTokens.Space.sm)
        .frame(maxWidth: .infinity, alignment: .leading)
        .iridescentProposal(suggestion != nil, cornerRadius: CubbyTokens.Radius.well)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("detail.needs.question.\(question.id ?? "unknown")")
    }

    private func anomalyText(_ anomaly: NeedsYouAnomaly) -> String {
        if let minor = anomaly.amountMinorValue {
            return "\(anomaly.summary) · \(ValueFormat.currency(Double(abs(minor)) / 100))"
        }
        return anomaly.summary
    }

    private func missingFactDetail(_ fact: NeedsYouMissingFact) -> String {
        var parts: [String] = []
        if fact.materialityMinor > 0 {
            parts.append(ValueFormat.currency(Double(fact.materialityMinor) / 100))
        }
        if fact.unblocksCount > 0 {
            parts.append(
                fact.unblocksCount == 1
                    ? SharedCopy.NeedsYou.unblocksOne
                    : SharedCopy.NeedsYou.unblocksMany(count: ValueFormat.count(fact.unblocksCount)))
        }
        parts.append(SharedCopy.NeedsYou.fromSupplier(supplier: fact.supplierLabel))
        return parts.joined(separator: " · ")
    }
}

/// The foot under Properties: the record's quality score, its checks as one proportional strip
/// and, once its breakdown is read, how many checks it is scored on. Opens the check list (Why
/// this value for `dataQuality`).
struct DetailQualityFoot: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var quality: DetailQualityModel?
    var scopesToPurchase = false
    @Environment(InspectorDock.self) private var dock: InspectorDock?
    @State private var opened: InspectionTrail?

    private var field: FieldDescriptor? { descriptor.field(DetailQualityModel.fieldKey) }
    private var subject: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }

    /// Use published counts even before the explanation loads.
    static func label(row: EntityRow, checkCount: Int?, scopesToPurchase: Bool = false) -> String? {
        guard let value = row.raw.recordValue(DetailQualityModel.fieldKey) else { return nil }
        var words: [String]
        if let score = value["score"]?.doubleValue {
            words = ["\(scopesToPurchase ? "Purchase quality" : "Quality") \(ValueFormat.count(score))/100"]
            if let passed = value["passed"]?.doubleValue, let missing = value["missing"]?.doubleValue {
                let fraction = "\(ValueFormat.count(passed)) of \(ValueFormat.count(passed + missing))"
                words.append(scopesToPurchase ? "\(fraction) checks passed" : fraction)
            }
            if value["status"]?.stringValue == "defect" { words.append("Problem") }
        } else if let exempt = value["exempt"]?.doubleValue, exempt > 0 {
            words = ["All exempt"]
        } else if let status = value["status"]?.stringValue {
            words = ["Quality", FieldEnvelopePresentation.dataQualityLabel(status)]
        } else {
            return nil
        }
        if let exempt = value["exempt"]?.doubleValue, exempt > 0 {
            words.append("\(ValueFormat.count(exempt)) exempt")
        } else if value["passed"]?.doubleValue == nil, let checkCount {
            words.append("\(ValueFormat.count(checkCount)) \(checkCount == 1 ? "check" : "checks")")
        }
        return words.joined(separator: " · ")
    }

    var body: some View {
        if let field,
            let label = Self.label(
                row: row, checkCount: quality?.checkCount, scopesToPurchase: scopesToPurchase)
        {
            Button {
                let displayed = scopesToPurchase ? FieldEnvelope.of(row.raw, field: field) : nil
                opened = InspectionTrail.open(
                    FieldInspection(field: field, subject: subject, displayed: displayed), dock: dock)
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack {
                        Text(label).monospacedDigit()
                        Spacer(minLength: CubbyTokens.Space.sm)
                        Image(.info).accessibilityHidden(true)
                    }
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    if let segments = (quality?.score ?? QualityScore(row: row.raw))?.segments,
                        !segments.isEmpty
                    {
                        SegmentedScoreBar(segments: segments, label: "Quality checks")
                    }
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint(scopesToPurchase ? "Shows purchase checks" : "Shows the quality checks")
            .accessibilityIdentifier("detail.quality")
            .popover(item: $opened) { FieldInspectorPanel(trail: $0) { opened = nil } }
        }
    }
}

/// The record's bookkeeping facts, closed until asked for.
struct DetailSystemGroup: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    @State private var expanded = false

    private var created: String? { row.raw["createdAt"]?.stringValue }
    private var updated: String? { row.raw["updatedAt"]?.stringValue }

    var body: some View {
        DisclosureGroup("System", isExpanded: $expanded) {
            LabeledContent {
                Text(row.id).monospaced().textSelection(.enabled)
            } label: {
                AttributeLabel("ID", icon: .identifier)
            }
            if let created {
                LabeledContent {
                    DateDisplay(created)
                } label: {
                    AttributeLabel("Created", icon: descriptor.field("createdAt")?.icon ?? .created)
                }
            }
            if let updated {
                LabeledContent {
                    DateDisplay(updated)
                } label: {
                    AttributeLabel("Updated", icon: descriptor.field("updatedAt")?.icon ?? .history)
                }
            }
        }
        .accessibilityIdentifier("detail.system")
    }
}
