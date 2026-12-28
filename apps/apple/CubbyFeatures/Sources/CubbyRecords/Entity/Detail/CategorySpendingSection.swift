import CubbyAPI
import CubbyAPISupport
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// Keeps the last applied spending-classification undo receipt per Product Category so closing
/// and reopening the review sheet still offers Undo.
@MainActor
private enum CategorySpendingUndoCache {
    static var receipts: [String: SpendingClassificationReviewApplyInputRequest] = [:]
}

/// Native Spending section for an Item category (`productCategory.spending-classification`),
/// matching web's `CategorySpending` + `Change…` reviewed preview-then-apply dialog.
struct CategorySpendingSection: View {
    let row: EntityRow
    let onChanged: () -> Void

    @State private var showingChange = false

    private struct MappingView {
        let state: String?
        let categoryID: String?
        let categoryName: String?
        let categoryEmoji: String?
        let sourceID: String?
        let sourceName: String?
    }

    private var mapping: MappingView {
        let raw = row.raw["spendingCategoryMapping"]
        let category = raw?["category"]
        let source = raw?["source"]
        return MappingView(
            state: raw?["state"]?.stringValue,
            categoryID: category?["id"]?.stringValue,
            categoryName: category?["name"]?.stringValue,
            categoryEmoji: category?["emoji"]?.stringValue,
            sourceID: source?["id"]?.stringValue,
            sourceName: source?["name"]?.stringValue
        )
    }

    var body: some View {
        let mapping = mapping
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let categoryID = mapping.categoryID {
                RecordReferenceLink(
                    ref: RecordReference(
                        entity: .spendingCategory,
                        id: categoryID,
                        title: mapping.categoryName,
                        emoji: mapping.categoryEmoji
                    ),
                    style: .chip
                )
            } else {
                Text("No spending category")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }

            provenanceLine(mapping)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .sheet(isPresented: $showingChange) {
            CategorySpendingReviewSheet(row: row) {
                onChanged()
            }
        }
    }

    /// The trailing header control (`Change…`) placed beside `Why` on the Spending section header.
    var changeButton: some View {
        Button("Change…") {
            showingChange = true
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(CubbyTokens.interaction)
        .buttonStyle(.plain)
        .frame(minHeight: CubbyTokens.hitTarget)
        .contentShape(Rectangle())
        .accessibilityLabel("Change spending")
        .accessibilityIdentifier("detail.productCategory.spending.change")
    }

    @ViewBuilder
    private func provenanceLine(_ mapping: MappingView) -> some View {
        if mapping.state == "inherited", let sourceID = mapping.sourceID {
            HStack(spacing: CubbyTokens.Space.xs) {
                InheritedMarker()
                Text("Inherited from")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                RecordReferenceLink(
                    ref: RecordReference(
                        entity: .productCategory,
                        id: sourceID,
                        title: mapping.sourceName
                    ),
                    style: .inline
                )
                .font(.caption)
                .lineLimit(1)
            }
        } else {
            let text: String =
                switch mapping.state {
                case "blocked": "Kept unresolved on this category"
                case "direct": "Set on this category"
                default: "No category above this one sets it"
                }
            Text(text)
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

/// Wrapper that pairs `CategorySpendingSection`'s body and `Change…` sheet state cleanly so
/// `RecordPageSectionFrame` can mount the `Change…` button in the section header.
struct CategorySpendingHeaderAction: View {
    let row: EntityRow
    let onChanged: () -> Void
    @State private var showingChange = false

    var body: some View {
        Button("Change…") {
            showingChange = true
        }
        .font(.caption.weight(.medium))
        .foregroundStyle(CubbyTokens.interaction)
        .buttonStyle(.plain)
        .frame(minHeight: CubbyTokens.hitTarget)
        .contentShape(Rectangle())
        .accessibilityLabel("Change spending")
        .accessibilityIdentifier("detail.productCategory.spending.change")
        .sheet(isPresented: $showingChange) {
            CategorySpendingReviewSheet(row: row, onChanged: onChanged)
        }
    }
}

/// Preview-then-apply spending classification review for a `ProductCategory`: preserves
/// untouched vs cleared parent category, resets preview on edit, confirms discard on dirty close,
/// and retains Undo after apply/reopen.
private struct CategorySpendingReviewSheet: View {
    let row: EntityRow
    let onChanged: () -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss

    @State private var mode: SpendingCategoryMappingMode
    @State private var selectedCategory: EntityPick?
    /// Tracks whether the member explicitly changed the parent category; untouched stays `.absent`.
    @State private var parentChange: ParentChange = .untouched
    @State private var pickingCategory = false
    @State private var pickingParent = false
    @State private var dirty = false
    @State private var confirmingDiscard = false
    @State private var review: SpendingClassificationReviewPreview?
    @State private var busy = false
    @State private var failure: String?
    @State private var savedMessage: String?
    @State private var undoReceipt: SpendingClassificationReviewApplyInputRequest?

    private enum ParentChange: Equatable {
        case untouched
        case root
        case parent(EntityPick)
    }

    init(row: EntityRow, onChanged: @escaping () -> Void) {
        self.row = row
        self.onChanged = onChanged
        let rawMode = row.raw.recordValue("spendingCategoryMode")?.stringValue ?? "inherit"
        let parsedMode = SpendingCategoryMappingMode(rawValue: rawMode)
        _mode = State(initialValue: parsedMode)
        let mappedID = row.raw.recordValue("spendingCategoryId")?.stringValue
        let mappedName = row.raw.recordValue("spendingCategoryName")?.stringValue
        if parsedMode == .mapped, let mappedID {
            _selectedCategory = State(
                initialValue: EntityPick(id: mappedID, title: mappedName ?? mappedID))
        } else {
            _selectedCategory = State(initialValue: nil)
        }
        _undoReceipt = State(initialValue: CategorySpendingUndoCache.receipts[row.id])
    }

    private var currentParentName: String? {
        row.raw.recordValue("parentName")?.stringValue
            ?? (row.raw["breadcrumb"]?.arrayValue?.last?["name"]?.stringValue)
    }

    private var currentParentID: String? {
        row.raw.recordValue("parentId")?.stringValue
    }

    private var parentFieldValue: NativeField<ProductCategoryShortcode?> {
        switch parentChange {
        case .untouched: .absent
        case .root: .value(nil)
        case .parent(let pick): .value(ProductCategoryShortcode(pick.id))
        }
    }

    private var canPreview: Bool {
        if mode == .mapped && selectedCategory == nil { return false }
        return true
    }

    private var request: SpendingClassificationReviewInputRequest {
        .productCategory(
            SpendingClassificationReviewInputProductCategoryInput(
                productCategoryId: ProductCategoryShortcode(row.id),
                parentId: parentFieldValue,
                spendingCategoryMode: mode,
                spendingCategoryId: mode == .mapped
                    ? .value(selectedCategory.map { SpendingCategoryShortcode($0.id) })
                    : .value(nil)
            ))
    }

    private var hasUnsavedDraft: Bool {
        savedMessage == nil && (dirty || review != nil)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Spending mapping") {
                    Picker("Rule", selection: $mode) {
                        Text("Inherit from parent").tag(SpendingCategoryMappingMode.inherit)
                        Text("Set spending category").tag(SpendingCategoryMappingMode.mapped)
                        Text("Keep unresolved").tag(SpendingCategoryMappingMode.blocked)
                    }
                    .onChange(of: mode) { _, next in
                        if next != .mapped { selectedCategory = nil }
                        markDraftChanged()
                    }

                    if mode == .mapped {
                        Button {
                            pickingCategory = true
                        } label: {
                            LabeledContent("Spending category") {
                                Text(selectedCategory?.title ?? "Choose…")
                                    .foregroundStyle(
                                        selectedCategory == nil
                                            ? CubbyTokens.graphiteSecondary
                                            : CubbyTokens.interaction)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier("spendingReview.pickCategory")
                    }

                    Text(
                        "Defaults update past and future Expenses. Explicit Expense categories stay in place."
                    )
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                }

                Section("Parent category") {
                    LabeledContent("Parent") {
                        Text(parentLabel)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    HStack(spacing: CubbyTokens.Space.md) {
                        Button("Choose parent…") {
                            pickingParent = true
                        }
                        .buttonStyle(.borderless)
                        if currentParentID != nil || parentChange != .untouched {
                            Button("Make root") {
                                parentChange = .root
                                markDraftChanged()
                            }
                            .buttonStyle(.borderless)
                        }
                        if parentChange != .untouched {
                            Button("Keep current") {
                                parentChange = .untouched
                                markDraftChanged()
                            }
                            .buttonStyle(.borderless)
                        }
                    }
                    .font(.footnote)
                }

                Section {
                    Button {
                        Task { await loadPreview() }
                    } label: {
                        HStack {
                            Text("Preview impact")
                            if busy {
                                Spacer()
                                LoadingIndicator(label: "Previewing")
                            }
                        }
                    }
                    .disabled(busy || !canPreview)
                    .accessibilityIdentifier("spendingReview.preview")

                    if let failure {
                        ActionFailureNotice(title: "Couldn’t update spending", message: failure)
                    }

                    if let savedMessage {
                        Label(savedMessage, icon: .approve)
                            .font(.subheadline)
                            .foregroundStyle(CubbyTokens.positive)
                    }
                }

                if let review {
                    previewSections(review)
                }

                if let undoReceipt, review == nil {
                    Section("Last saved change") {
                        Button("Undo last category change") {
                            Task { await applyChange(undoReceipt, isUndo: true) }
                        }
                        .disabled(busy)
                        .accessibilityIdentifier("spendingReview.undo")
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Change spending")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .interactiveDismissDisabled(hasUnsavedDraft || busy)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        if hasUnsavedDraft {
                            confirmingDiscard = true
                        } else {
                            dismiss()
                        }
                    }
                    .disabled(busy)
                }
            }
            .confirmationDialog(
                "Discard unsaved edits?",
                isPresented: $confirmingDiscard,
                titleVisibility: .visible
            ) {
                Button("Discard edits", role: .destructive) {
                    dismiss()
                }
                Button("Keep editing", role: .cancel) {}
            } message: {
                Text("Your changes will be lost.")
            }
            .sheet(isPresented: $pickingCategory) {
                EntityPickerSheet(
                    target: .spendingCategory,
                    selected: selectedCategory.map { [$0.id] } ?? []
                ) { picks in
                    selectedCategory = picks.first
                    markDraftChanged()
                }
            }
            .sheet(isPresented: $pickingParent) {
                EntityPickerSheet(
                    target: .productCategory,
                    selected: currentParentSelection
                ) { picks in
                    if let picked = picks.first, picked.id != row.id {
                        parentChange = .parent(picked)
                        markDraftChanged()
                    }
                }
            }
        }
        #if os(macOS)
            .frame(minWidth: 460, idealWidth: 520, minHeight: 420, idealHeight: 560)
        #endif
    }

    private var currentParentSelection: [String] {
        switch parentChange {
        case .untouched: currentParentID.map { [$0] } ?? []
        case .root: []
        case .parent(let pick): [pick.id]
        }
    }

    private var parentLabel: String {
        switch parentChange {
        case .untouched: currentParentName ?? "Root category"
        case .root: "Root category (will move)"
        case .parent(let pick): "\(pick.title) (will move)"
        }
    }

    private func markDraftChanged() {
        dirty = true
        review = nil
        savedMessage = nil
        failure = nil
    }

    @ViewBuilder
    private func previewSections(_ preview: SpendingClassificationReviewPreview) -> some View {
        Section("Impact preview") {
            if parentChange != .untouched {
                Text("Requested parent: \(parentLabel). This move applies with the reviewed mapping.")
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            Text(
                "\(ValueFormat.count(preview.changedExpenseCount)) of \(ValueFormat.count(preview.expenseCount)) Expenses change classification."
            )
            .font(.subheadline.weight(.medium))
            .monospacedDigit()
            Text(
                "Uncategorized or incomplete: \(ValueFormat.count(preview.beforeUncategorizedExpenseCount)) → \(ValueFormat.count(preview.afterUncategorizedExpenseCount))"
            )
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .monospacedDigit()
            if preview.unpricedExpenseCount > 0 {
                Text(
                    "\(ValueFormat.count(preview.unpricedExpenseCount)) unpriced Expenses are excluded from dollar totals."
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            }

            let deltas = preview.categoryDeltas.filter { $0.deltaCents != "0" }
            if !deltas.isEmpty {
                ForEach(deltas, id: \.spendingCategoryId) { delta in
                    if let before = Decimal(string: delta.beforeCents),
                        let after = Decimal(string: delta.afterCents)
                    {
                        LabeledContent(
                            delta.spendingCategoryName ?? "Unclassified",
                            value: (before / 100).usdColumn + " → " + (after / 100).usdColumn
                        )
                        .font(.caption.monospacedDigit())
                    }
                }
            }

            let records = preview.records ?? []
            let preserved = records.filter { $0.outcome == .preserved }
            let changed = records.filter { $0.outcome == .changed }
            if !changed.isEmpty {
                ForEach(changed.prefix(10), id: \.expenseId) { item in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.name ?? item.expenseId).font(.subheadline)
                        let before = item.before.map { $0 ?? "Unclassified" }.joined(separator: ", ")
                        let after = item.after.map { $0 ?? "Unclassified" }.joined(separator: ", ")
                        Text(before == after ? before : "\(before) → \(after)")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
            if !preserved.isEmpty {
                DisclosureGroup(
                    "Preserved overrides (\(preview.recordCounts?.preserved ?? preserved.count))"
                ) {
                    ForEach(preserved.prefix(20), id: \.expenseId) { item in
                        Text(item.name ?? item.expenseId).font(.caption)
                    }
                }
                .font(.caption)
            }

            Button {
                Task {
                    await applyChange(
                        .init(request: request, fingerprint: preview.fingerprint),
                        isUndo: false)
                }
            } label: {
                Text("Save reviewed change")
                    .fontWeight(.semibold)
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(CubbyTokens.cta)
            .foregroundStyle(CubbyTokens.onAccent)
            .disabled(busy)
            .accessibilityIdentifier("spendingReview.apply")
        }
    }

    private func loadPreview() async {
        guard !busy, canPreview else { return }
        busy = true
        failure = nil
        savedMessage = nil
        defer { busy = false }
        do {
            review = try await appModel.client.previewSpendingClassification(.init(request: request))
        } catch {
            if !Task.isCancelled { failure = error.userMessage }
        }
    }

    private func applyChange(
        _ input: SpendingClassificationReviewApplyInputRequest,
        isUndo: Bool
    ) async {
        guard !busy else { return }
        busy = true
        failure = nil
        defer { busy = false }
        do {
            let result = try await appModel.client.applySpendingClassification(input)
            review = nil
            dirty = false
            if isUndo {
                CategorySpendingUndoCache.receipts[row.id] = nil
                undoReceipt = nil
                savedMessage = result.applied ? "Change undone" : "No changes"
            } else {
                let inverse = result.undo.flatMap(Self.reverse)
                CategorySpendingUndoCache.receipts[row.id] = inverse
                undoReceipt = inverse
                savedMessage = result.applied ? "Saved" : "No changes"
            }
            appModel.recordEntityMutation(keys: [
                .productCategory, .expense, .purchase, .financialTransaction, .spendingCategory,
            ])
            onChanged()
        } catch {
            if !Task.isCancelled { failure = error.userMessage }
        }
    }

    private static func reverse(_ input: SpendingClassificationReviewApplyInput)
        -> SpendingClassificationReviewApplyInputRequest?
    {
        switch input.request {
        case .productCategory(let value):
            .init(
                request: .productCategory(
                    SpendingClassificationReviewInputProductCategoryInput(
                        productCategoryId: value.productCategoryId,
                        parentId: value.parentId,
                        spendingCategoryMode: value.spendingCategoryMode,
                        spendingCategoryId: .value(value.spendingCategoryId)
                    )),
                fingerprint: input.fingerprint)
        default:
            nil
        }
    }
}
