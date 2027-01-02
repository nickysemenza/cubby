import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// The submitted request stays paired with the fingerprint returned for that exact scope.
package struct SpendingImpactReview: View {
    let expense: EntityRow
    private let inspection: FieldInspection?
    @Environment(AppModel.self) private var appModel
    @State private var open = false
    @State private var picker = false
    @State private var category: EntityPick?
    @State private var purchase: EntityRow?
    @State private var refreshedExpense: EntityRow?
    @State private var savedRevision = 0
    @State private var upstream = false
    private struct Review {
        let input: SpendingClassificationReviewApplyInputRequest
        let result: SpendingClassificationReviewPreview
        let revision: Int
    }

    @State private var reviewRevision = 0
    @State private var review: Review?
    @State private var inverse: SpendingClassificationReviewApplyInputRequest?
    @State private var busyLabel: String?
    @State private var failure: String?
    @State private var saved: String?

    private var busy: Bool { busyLabel != nil }

    package init(expense: EntityRow, inspection: FieldInspection? = nil) {
        self.expense = expense
        self.inspection = inspection
        _open = State(initialValue: inspection != nil)
    }

    private var request: SpendingClassificationReviewInputRequest {
        if upstream, let purchase {
            return .purchase(.init(purchaseId: purchase.id, spendingCategoryId: category?.id))
        }
        return .expenses(.init(expenseIds: [expense.id], spendingCategoryId: .value(category?.id)))
    }

    private var canReset: Bool {
        let target = upstream ? purchase : (savedRevision == 0 ? expense : refreshedExpense)
        guard let target, let field = FieldEnvelope.of(target.raw, key: "spendingCategoryId"),
            case .value = field.assignment, case .editable(_, _, .available) = field.controls
        else { return false }
        return true
    }

    package var body: some View {
        if let field = FieldEnvelope.of(expense.raw, key: "spendingCategoryId"),
            case .editable = field.controls, field.unsupportedKinds.isEmpty,
            expense.raw.recordValue("lineKind")?.stringValue == "principal"
        {
            DisclosureGroup(SharedCopy.Spending.reviewCategory, isExpanded: $open) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    if let purchase {
                        Toggle("Set the purchase default", isOn: $upstream)
                            .onChange(of: upstream) { resetReview() }
                        if upstream {
                            RecordReferenceLink(
                                ref: RecordReference(
                                    entity: .purchase, id: purchase.id, title: purchase.title),
                                hasMenu: false)
                            Text("Explicit line categories stay in place.").font(.caption)
                        }
                    }
                    CubbyButton(category?.title ?? "Choose category", role: .secondary) { picker = true }
                    if canReset {
                        CubbyButton("Preview reset to defaults", role: .secondary) {
                            category = nil
                            resetReview()
                            Task { await preview() }
                        }
                    }
                    if category != nil {
                        CubbyButton("Preview impact", role: .secondary) { Task { await preview() } }
                    }
                    if let review {
                        impact(review.result)
                        CubbyButton("Save reviewed change", role: .primary) {
                            Task {
                                guard review.revision == reviewRevision else { return }
                                await apply(review.input, undo: false)
                            }
                        }
                    }
                    if category != nil || review != nil {
                        CubbyButton("Cancel review", role: .quiet) {
                            category = nil
                            resetReview()
                        }
                    }
                    if let saved { Text(saved).font(.caption) }
                    if let inverse, review == nil {
                        CubbyButton("Undo last change", role: .secondary) {
                            Task { await apply(inverse, undo: true) }
                        }
                    }
                    if let busyLabel { LoadingIndicator.spinner(label: busyLabel) }
                    if let failure { ActionFailureNotice(message: failure) }
                }
                .disabled(busy)
                .sheet(isPresented: $picker) {
                    EntityPickerSheet(target: .spendingCategory, selected: category.map { [$0.id] } ?? []) {
                        category = $0.first
                        resetReview()
                    }
                }
            }
            .onChange(of: saved) { _, next in
                guard let next else { return }
                AccessibilityNotification.Announcement(next).post()
            }
            .onChange(of: busy || category != nil || review != nil, initial: true) { _, dirty in
                inspection?.categoryDraft = dirty
            }
            .onDisappear { inspection?.categoryDraft = false }
            .task(id: savedRevision) {
                guard savedRevision > 0 else { return }
                do {
                    let updated = try await appModel.client.row(EntityCatalog[.expense], id: expense.id)
                    try Task.checkCancellation()
                    refreshedExpense = updated
                    if let id = purchase?.id {
                        let updatedPurchase = try await appModel.client.row(EntityCatalog[.purchase], id: id)
                        try Task.checkCancellation()
                        if let target = editablePurchase(updatedPurchase) {
                            purchase = target
                        } else {
                            purchase = nil
                            if upstream {
                                upstream = false
                                resetReview()
                                failure = "Purchase unavailable. Reopen to choose a new target."
                            }
                        }
                    }
                } catch { if !Task.isCancelled { failure = "Saved. Reopen to refresh the assignments." } }
            }
            .task(id: open) {
                guard open, purchase == nil, let id = expense.raw.recordValue("purchaseId")?.stringValue
                else { return }
                do {
                    let value = try await appModel.client.row(EntityCatalog[.purchase], id: id)
                    guard !Task.isCancelled else { return }
                    purchase = editablePurchase(value)
                } catch {
                    if !Task.isCancelled { failure = error.userMessage }
                }
            }
        }
    }

    private func editablePurchase(_ value: EntityRow?) -> EntityRow? {
        guard let value,
            let origin = value.raw.recordValue("spendingCategoryOrigin")?.stringValue,
            origin == "manual" || origin == "legacy",
            let field = FieldEnvelope.of(value.raw, key: "spendingCategoryId"),
            case .editable = field.controls, field.unsupportedKinds.isEmpty
        else { return nil }
        return value
    }

    private func resetReview() {
        reviewRevision += 1
        review = nil
        saved = nil
        failure = nil
    }

    private func preview() async {
        guard !busy, category != nil || canReset else { return }
        busyLabel = "Previewing impact…"
        defer { busyLabel = nil }
        resetReview()
        let submitted = request
        let revision = reviewRevision
        do {
            let result = try await appModel.client.previewSpendingClassification(.init(request: submitted))
            guard !Task.isCancelled, revision == reviewRevision else { return }
            review = Review(
                input: .init(request: submitted, fingerprint: result.fingerprint),
                result: result, revision: revision)
        } catch {
            guard !Task.isCancelled, revision == reviewRevision else { return }
            failure = error.userMessage
        }
    }

    private func apply(_ input: SpendingClassificationReviewApplyInputRequest, undo: Bool) async {
        guard !busy else { return }
        busyLabel = undo ? "Undoing change…" : "Saving change…"
        defer { busyLabel = nil }
        failure = nil
        do {
            let result = try await appModel.client.applySpendingClassification(input)
            resetReview()
            inverse = undo ? nil : result.undo.flatMap(Self.reverse)
            saved = result.applied ? (undo ? "Change undone" : "Saved") : "No changes"
            category = nil
            refreshedExpense = nil
            savedRevision += 1
            appModel.recordEntityMutation(keys: [
                .expense, .purchase, .financialTransaction, .spendingCategory,
            ])
        } catch {
            failure = error.userMessage
        }
    }

    private static func reverse(_ input: SpendingClassificationReviewApplyInput)
        -> SpendingClassificationReviewApplyInputRequest?
    {
        switch input.request {
        case .expenses(let value):
            .init(
                request: .expenses(
                    .init(expenseIds: value.expenseIds, spendingCategoryId: .value(value.spendingCategoryId))),
                fingerprint: input.fingerprint)
        case .purchase(let value):
            .init(request: .purchase(value), fingerprint: input.fingerprint)
        default: nil
        }
    }

    @ViewBuilder private func impact(_ result: SpendingClassificationReviewPreview) -> some View {
        let records = result.records ?? []
        let overrides = records.filter { $0.outcome == .preserved }
        Text(
            result.expenseCount == 1
                ? "\(result.changedExpenseCount) of 1 expense changes"
                : "\(result.changedExpenseCount) of \(result.expenseCount) expenses change"
        )
        .monospacedDigit()
        if category == nil { Text("Clear the assignment and use eligible defaults.").font(.caption) }
        if result.unpricedExpenseCount > 0 { Text("\(result.unpricedExpenseCount) unpriced").font(.caption) }
        if let counts = result.recordCounts, max(counts.changed, counts.preserved, counts.assignment) > 100 {
            Text(
                "Latest 100 per group · \(counts.changed) changed · \(counts.assignment) assigned · \(counts.preserved) preserved"
            ).font(.caption)
        }
        rows(records.filter { $0.outcome == .changed })
        rows(records.filter { $0.outcome != .changed && $0.outcome != .preserved })
        if !overrides.isEmpty {
            DisclosureGroup("Preserved overrides (\(result.recordCounts?.preserved ?? overrides.count))") {
                rows(overrides)
            }
        }
        SpendingCategoryDeltas(result)
    }

    private func rows(_ records: [SpendingClassificationReviewPreviewRecordsItem]) -> some View {
        LazyVStack(alignment: .leading) {
            ForEach(records, id: \.expenseId) { record in
                Divider()
                RecordReferenceLink(
                    ref: RecordReference(entity: .expense, id: record.expenseId, title: record.name),
                    hasMenu: false)
                let before = SpendingCategoryDeltas.names(record.before)
                let after = SpendingCategoryDeltas.names(record.after)
                Text(before == after ? before : before + " → " + after).font(.caption)
            }
        }
    }
}
