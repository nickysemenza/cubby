import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecords
import Foundation
import Observation
import SwiftUI

/// One Needs you cluster's open questions, loaded a page at a time, answered one card at a time
/// or all at once with an action every open record shares.
@MainActor
@Observable
final class NeedsYouClusterTriageModel {
    /// One answerable question; questions of a kind this build does not know stay on web.
    struct Card: Identifiable {
        let id: String
        let question: NeedsYouQuestionWire

        var reviewTitle: String? {
            guard UUID(uuidString: id) != nil else { return nil }
            if question.clusterKey?.hasPrefix("nutrition-repair:") == true {
                return "Review nutrition repair"
            }
            return question.isDuplicateOrConflict ? "Compare records" : nil
        }
    }

    static let pageSize = 50

    let clusterKey: String
    private let client: CubbyClient

    private(set) var cards: [Card] = []
    /// Open questions in the whole cluster, beyond this page.
    private(set) var openCount = 0
    private(set) var unrecognizedCount = 0
    private(set) var hasLoaded = false
    private(set) var loadError: String?
    private(set) var actionError: String?
    private(set) var notice: String?
    /// Question ids with an answer in flight.
    private(set) var answering: Set<String> = []
    private(set) var isApplyingCluster = false
    private var loading = false

    init(clusterKey: String, client: CubbyClient) {
        self.clusterKey = clusterKey
        self.client = client
    }

    /// The cluster's representative question: names the sheet and offers the bulk answers.
    var sample: NeedsYouQuestionWire? { cards.first?.question }

    /// Answers one tap can apply across every open record in the cluster.
    var clusterActions: [NeedsYouAction] {
        clusterKey.hasPrefix("nutrition-repair:") ? [] : sample?.clusterActions ?? []
    }

    /// The AI's answer for the sample, when it is one the whole cluster can take.
    var suggestedClusterActionID: String? {
        guard let suggested = sample?.aiSuggestion?.actionId,
            clusterActions.contains(where: { $0.id == suggested })
        else { return nil }
        return suggested
    }

    /// The bulk answer to preselect: the AI's pick, else Acknowledge on an alert, else the first.
    var defaultClusterActionID: String? {
        suggestedClusterActionID
            ?? clusterActions.first(where: { $0.kind == .acknowledgeAlert })?.id
            ?? clusterActions.first?.id
    }

    /// One file drop that would clear many open records at once ("Payment-app CSV"), each
    /// named once with the most records it unblocks.
    var suggestedDrops: [SuggestedDrop] {
        var byText: [String: Int] = [:]
        var order: [String] = []
        for card in cards {
            guard let fact = card.question.missingFact, let text = fact.suggestedDropText else {
                continue
            }
            if byText[text] == nil { order.append(text) }
            byText[text] = max(byText[text] ?? 0, fact.unblocksCount)
        }
        return order.map { SuggestedDrop(text: $0, unblocksCount: byText[$0] ?? 0) }
    }

    struct SuggestedDrop: Identifiable {
        let text: String
        let unblocksCount: Int
        var id: String { text }
    }

    var isBusy: Bool { isApplyingCluster || !answering.isEmpty }

    func load() async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await client.needsYouCluster(clusterKey, limit: Self.pageSize)
            cards = page.items.compactMap { question in
                question.id.map { Card(id: $0, question: question) }
            }
            unrecognizedCount = page.items.count - cards.count
            openCount =
                page.groups.first(where: { $0.clusterKey == clusterKey })?.count
                ?? 0
            loadError = nil
            hasLoaded = true
        } catch is CancellationError {
            return
        } catch {
            loadError = error.localizedDescription
            Diagnostics.report(error, context: "machinery.needsYou.cluster")
        }
    }

    /// `label` is the answer as the card drew it, for the confirmation notice.
    func decide(_ card: Card, action: NeedsYouAction, label: String) async {
        guard !answering.contains(card.id), !isApplyingCluster else { return }
        answering.insert(card.id)
        defer { answering.remove(card.id) }
        do {
            let result = try await client.decideNeedsYou(questionId: card.id, actionId: action.id)
            cards.removeAll { $0.id == card.id }
            openCount = max(0, openCount - 1)
            actionError = nil
            notice = result.notice ?? label
            // The page drained but the cluster still has open records: fetch the next page.
            if cards.isEmpty, openCount > 0 { await load() }
        } catch is CancellationError {
            return
        } catch {
            actionError = error.localizedDescription
            Diagnostics.report(error, context: "machinery.decide")
        }
    }

    func decideCluster(
        actionID: String, saveAsStandingRule: Bool, ruleLabel: String?
    ) async {
        guard !isBusy else { return }
        isApplyingCluster = true
        defer { isApplyingCluster = false }
        do {
            let result = try await client.decideNeedsYouCluster(
                clusterKey: clusterKey, actionId: actionID,
                saveAsStandingRule: saveAsStandingRule, ruleLabel: ruleLabel)
            actionError = nil
            notice = Self.summary(result)
            await load()
        } catch is CancellationError {
            return
        } catch {
            actionError = error.localizedDescription
            Diagnostics.report(error, context: "machinery.decideCluster")
        }
    }

    func clearActionError() { actionError = nil }

    static func summary(_ result: MachineryDecideClusterOutput) -> String {
        var parts = ["Applied to \(ValueFormat.count(result.applied))"]
        if result.skipped > 0 { parts.append("\(ValueFormat.count(result.skipped)) skipped") }
        if result.remaining > 0 { parts.append("\(ValueFormat.count(result.remaining)) still open") }
        if let rule = result.ruleShortcode { parts.append("saved \(rule)") }
        return parts.joined(separator: " · ")
    }
}

/// The native Needs you cluster review: one card per open record with its AI suggestion and
/// one-tap answers, and a cluster bar that applies one answer to every open record (and can save
/// it as a StandingRule). Web's Work stays one toolbar tap away.
struct NeedsYouClusterTriageSheet: View {
    @State private var model: NeedsYouClusterTriageModel
    @State private var bulkActionID: String?
    @State private var saveAsRule = false
    @State private var ruleLabel = ""
    @State private var confirmingBulk = false
    @State private var webReview: NeedsYouClusterTriageModel.Card?
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var appModel

    init(clusterKey: String, client: CubbyClient) {
        _model = State(initialValue: NeedsYouClusterTriageModel(clusterKey: clusterKey, client: client))
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    content
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: 720)
                .frame(maxWidth: .infinity)
            }
            .background(CubbyTokens.canvas)
            .navigationTitle(model.sample?.kindLabel ?? "Needs you")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0) }
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    OpenOnWebButton(
                        target: .route(path: "/work", query: ["cluster": model.clusterKey]),
                        label: "Open on web")
                }
            }
            .refreshable { await model.load() }
            .task { await model.load() }
            .onChange(of: model.clusterActions.map(\.id), initial: true) { _, ids in
                // Default the bulk answer to the AI's pick, else Acknowledge, else the first.
                if bulkActionID.map({ !ids.contains($0) }) ?? true {
                    bulkActionID = model.defaultClusterActionID
                }
            }
            .confirmationDialog(
                confirmTitle, isPresented: $confirmingBulk, titleVisibility: .visible
            ) {
                Button(confirmButtonTitle) { applyCluster() }
                Button("Cancel", role: .cancel) {}
            } message: {
                Text(
                    "Every open record in this group gets the same answer. Records that don't offer it are skipped."
                )
            }
        }
        .sheet(item: $webReview, onDismiss: { Task { await model.load() } }) { card in
            NavigationStack {
                HostedWorkspaceView(
                    surface: .work(cluster: model.clusterKey, question: UUID(uuidString: card.id)),
                    title: card.reviewTitle ?? "Review question")
            }
        }
        #if os(macOS)
            .frame(minWidth: 520, idealWidth: 640, minHeight: 520, idealHeight: 720)
        #endif
    }

    @ViewBuilder private var content: some View {
        if let notice = model.notice {
            Label(notice, icon: .approve)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.positive)
                .accessibilityIdentifier("needsYou.cluster.notice")
        }
        if let error = model.actionError {
            ActionFailureNotice(title: "Couldn't answer", message: error, canRetry: false)
        }
        if let error = model.loadError {
            InlineLoadFailure(message: error) { await model.load() }
        }
        if !model.hasLoaded {
            if model.loadError == nil {
                LoadingIndicator(label: "Loading records")
            }
        } else if model.cards.isEmpty {
            ContentUnavailableView(
                "Nothing left in this group",
                systemImage: CubbyIcon.approve.systemName,
                description: Text(
                    model.unrecognizedCount > 0
                        ? "\(ValueFormat.count(model.unrecognizedCount)) need an answer on web."
                        : "Every record here has an answer."))
        } else {
            ForEach(model.suggestedDrops) { drop in
                suggestedDropCallout(drop)
            }
            if !model.clusterActions.isEmpty, model.openCount > 1 {
                clusterBar
            }
            ForEach(model.cards) { card in
                NeedsYouQuestionCard(
                    question: card.question,
                    isAnswering: model.answering.contains(card.id),
                    disabled: model.isApplyingCluster,
                    openReview: card.reviewTitle == nil ? nil : { webReview = card }
                ) { action in
                    let label = card.question.label(for: action, naming: appModel.referenceName)
                    Task { await model.decide(card, action: action, label: label) }
                }
            }
            if model.openCount > model.cards.count || model.unrecognizedCount > 0 {
                Text(moreOpenText)
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    // MARK: Suggested drop

    /// One file that would answer many open records at once. Uploading happens on web, where the
    /// evidence importer lives.
    private func suggestedDropCallout(_ drop: NeedsYouClusterTriageModel.SuggestedDrop) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            Label {
                Text(
                    drop.unblocksCount > 1
                        ? "One file clears \(ValueFormat.count(drop.unblocksCount)) records"
                        : "One file clears this"
                )
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CubbyTokens.foreground)
            } icon: {
                Image(.inbox)
                    .foregroundStyle(CubbyTokens.interaction)
            }
            Text(drop.text)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
            OpenOnWebButton(
                target: .route(path: "/work", query: ["cluster": model.clusterKey]),
                label: "Upload on web")
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .sunroomSurface(.sheet, fill: CubbyTokens.proposalSurface)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("needsYou.cluster.suggestedDrop")
    }

    // MARK: Cluster bar

    private var bulkAction: NeedsYouAction? {
        model.clusterActions.first { $0.id == bulkActionID }
    }

    /// Only a classification answer can become a StandingRule.
    private var canSaveAsRule: Bool { bulkAction?.kind == .classifyKind }

    private var clusterBar: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline) {
                Text("Answer the whole group")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                Text("\(ValueFormat.count(model.openCount)) open")
                    .font(.caption.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Picker("Answer", selection: $bulkActionID) {
                ForEach(model.clusterActions, id: \.id) { action in
                    let label = model.sample?.clusterLabel(for: action) ?? action.label
                    Text(action.id == model.suggestedClusterActionID ? "\(label) (AI pick)" : label)
                        .tag(Optional(action.id))
                }
            }
            .pickerStyle(.menu)
            .accessibilityIdentifier("needsYou.cluster.action")
            if canSaveAsRule {
                Toggle("Save as standing rule", isOn: $saveAsRule)
                    .accessibilityIdentifier("needsYou.cluster.saveRule")
                if saveAsRule {
                    TextField("Rule label (optional)", text: $ruleLabel)
                        .textFieldStyle(.roundedBorder)
                        .accessibilityIdentifier("needsYou.cluster.ruleLabel")
                }
            }
            Button {
                confirmingBulk = true
            } label: {
                HStack(spacing: CubbyTokens.Space.xs) {
                    if model.isApplyingCluster { ProgressView().controlSize(.small) }
                    Text("Apply to cluster")
                }
                .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .disabled(bulkAction == nil || model.isBusy)
            .accessibilityIdentifier("needsYou.cluster.apply")
        }
        .padding(CubbyTokens.Space.md)
        .sunroomSurface(.sheet, fill: CubbyTokens.proposalSurface)
    }

    private var confirmTitle: String {
        let label = bulkAction.map { model.sample?.clusterLabel(for: $0) ?? $0.label } ?? ""
        return "Answer \(ValueFormat.count(model.openCount)) open records “\(label)”?"
    }

    private var confirmButtonTitle: String {
        canSaveAsRule && saveAsRule ? "Apply and save rule" : "Apply to cluster"
    }

    private var moreOpenText: String {
        var parts: [String] = []
        let beyond = model.openCount - model.cards.count - model.unrecognizedCount
        if beyond > 0 { parts.append("\(ValueFormat.count(beyond)) more open after these.") }
        if model.unrecognizedCount > 0 {
            parts.append("\(ValueFormat.count(model.unrecognizedCount)) can only be answered on web.")
        }
        return parts.joined(separator: " ")
    }

    private func applyCluster() {
        guard let actionID = bulkAction?.id else { return }
        let save = canSaveAsRule && saveAsRule
        let label = ruleLabel
        Task {
            await model.decideCluster(
                actionID: actionID, saveAsStandingRule: save, ruleLabel: save ? label : nil)
            saveAsRule = false
            ruleLabel = ""
        }
    }
}

/// One open record's question: prompt, compared records, the AI's suggestion and every answer
/// as a button, the AI's pick drawn prominent.
private struct NeedsYouQuestionCard: View {
    let question: NeedsYouQuestionWire
    let isAnswering: Bool
    let disabled: Bool
    let openReview: (() -> Void)?
    let onAnswer: (NeedsYouAction) -> Void

    @Environment(AppModel.self) private var appModel

    private var suggestion: NeedsYouAiSuggestion? { question.aiSuggestion }

    /// The answer drawn prominent: the AI's pick, else Acknowledge on an alert.
    private var recommendedActionID: String? {
        suggestion?.actionId
            ?? question.actions.first(where: { $0.kind == .acknowledgeAlert })?.id
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(question.prompt ?? "Needs your answer")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let anomaly = question.anomaly {
                    StatusPill(
                        text: anomaly.codeLabel, tone: .warning, symbol: .warning
                    ).symbolVariant(.fill)
                } else if question.isAlert {
                    StatusPill(text: "Alert", tone: .warning, symbol: .warning).symbolVariant(.fill)
                }
                if let suggestion { NeedsYouAIBadge(confidence: suggestion.confidence) }
            }
            if let anomaly = question.anomaly {
                NeedsYouAnomalySummary(anomaly: anomaly)
            }
            if let primary = question.primaryRef {
                NeedsYouRefChip(ref: primary)
            }
            let candidates = question.candidateRefs
            if !candidates.isEmpty {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(
                        candidates.count == 1 ? "Compared with" : "Compared with \(candidates.count) records"
                    )
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    ForEach(candidates, id: \.id) { NeedsYouRefChip(ref: $0) }
                }
            }
            if let fact = question.missingFact {
                NeedsYouMissingFactDetails(fact: fact)
            }
            if let suggestion, !suggestion.rationale.isEmpty {
                Text(suggestion.rationale)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: CubbyTokens.Space.sm) { actionButtons }
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) { actionButtons }
            }
            .disabled(isAnswering || disabled)
            .overlay(alignment: .trailing) {
                if isAnswering { ProgressView().controlSize(.small) }
            }
        }
        .padding(CubbyTokens.Space.md)
        .frame(maxWidth: .infinity, alignment: .leading)
        .sunroomSurface(.sheet)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("needsYou.card.\(question.id ?? "unknown")")
    }

    @ViewBuilder private var actionButtons: some View {
        if let openReview {
            Button("Review on web", systemImage: CubbyIcon.openInBrowser.systemName, action: openReview)
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier(
                    question.clusterKey?.hasPrefix("nutrition-repair:") == true
                        ? "needsYou.card.reviewNutrition" : "needsYou.card.compare"
                )
        }
        ForEach(question.actions, id: \.id) { action in
            let recommended = action.id == recommendedActionID
            if recommended {
                Button {
                    onAnswer(action)
                } label: {
                    actionLabel(action, recommended: true)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityHint(action.id == suggestion?.actionId ? "AI suggestion" : "Recommended")
            } else {
                Button {
                    onAnswer(action)
                } label: {
                    actionLabel(action, recommended: false)
                }
                .buttonStyle(.bordered)
                .tint(action.kind == .dismiss ? CubbyTokens.graphiteSecondary : CubbyTokens.interaction)
            }
        }
    }

    private func actionLabel(_ action: NeedsYouAction, recommended: Bool) -> some View {
        HStack(spacing: 4) {
            if recommended, action.id == suggestion?.actionId {
                Image(.ai).accessibilityHidden(true)
            } else if action.kind == .acknowledgeAlert {
                Image(.security).accessibilityHidden(true)
            } else if action.kind == .uploadEvidence {
                Image(.outbox).accessibilityHidden(true)
            }
            Text(question.label(for: action, naming: appModel.referenceName)).lineLimit(1)
        }
        .font(.subheadline)
    }
}

/// What looked wrong on a world-anomaly alert, with the amount at stake when the server sent one.
private struct NeedsYouAnomalySummary: View {
    let anomaly: NeedsYouAnomaly

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Text(anomaly.summary)
                .font(.subheadline)
                .foregroundStyle(CubbyTokens.foreground)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            if let minor = anomaly.amountMinorValue {
                Text(ValueFormat.currency(Double(minor) / 100))
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(CubbyTokens.warningInk)
            }
        }
        .padding(CubbyTokens.Space.sm)
        .background(
            CubbyTokens.warningSurface,
            in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well, style: .continuous)
        )
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("needsYou.card.anomaly")
    }
}

/// The fact automation could not find: what it is, who can supply it, what it unblocks and where
/// Cubby already looked.
private struct NeedsYouMissingFactDetails: View {
    let fact: NeedsYouMissingFact

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Label {
                Text(fact.fact)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foreground)
                    .fixedSize(horizontal: false, vertical: true)
            } icon: {
                Image(.unfiled)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Text(detailLine)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            if !fact.searchesTried.isEmpty {
                Text("Already searched: \(fact.searchesTried.joined(separator: ", "))")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("needsYou.card.missingFact")
    }

    private var detailLine: String {
        var parts = ["From: \(fact.supplierLabel)"]
        if fact.unblocksCount > 0 {
            parts.append(
                fact.unblocksCount == 1
                    ? "unblocks 1 record" : "unblocks \(ValueFormat.count(fact.unblocksCount)) records")
        }
        if fact.materialityMinor > 0 {
            parts.append("\(ValueFormat.currency(Double(fact.materialityMinor) / 100)) at stake")
        }
        return parts.joined(separator: " · ")
    }
}

/// A subtle "AI · 92%" pill for a suggestion's confidence.
struct NeedsYouAIBadge: View {
    let confidence: Double

    var body: some View {
        StatusPill(
            text: "AI · \(confidence.formatted(.percent.precision(.fractionLength(0))))",
            symbol: .ai
        )
        .accessibilityLabel(
            "AI suggestion, \(confidence.formatted(.percent.precision(.fractionLength(0)))) confident")
    }
}

extension AppModel {
    /// A compared record's name once it is known: the one the server sent, else the resolved one.
    func referenceName(_ ref: NeedsYouEntityRef) -> String? {
        guard let reference = ref.recordReference?.resolved(in: self), reference.isNamed else { return nil }
        return reference.label
    }
}

extension NeedsYouEntityRef {
    /// The compared record as a reference; nil for an entity this build does not know. The
    /// server sends most refs as a bare code, so the pill names them itself.
    var recordReference: RecordReference? {
        EntityKey(rawValue: entity.rawValue).map {
            RecordReference(
                entity: $0, id: id, title: displayLabel, qualifier: qualifier.valueIfPresent ?? nil,
                fact: displayFact)
        }
    }
}

/// One compared record as an openable reference chip, or its plain shortcode when the entity is
/// one this build cannot open.
private struct NeedsYouRefChip: View {
    let ref: NeedsYouEntityRef

    var body: some View {
        HStack(spacing: CubbyTokens.Space.xs) {
            if let reference = ref.recordReference {
                RecordReferenceLink(ref: reference, style: .chip)
            } else {
                Text(ref.displayLabel ?? ref.id)
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.foreground)
            }
            Text(ref.id)
                .font(.caption.monospaced())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .textSelection(.enabled)
        }
    }
}
