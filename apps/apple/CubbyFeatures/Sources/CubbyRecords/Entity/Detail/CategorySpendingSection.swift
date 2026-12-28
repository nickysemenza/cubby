import CubbyAPI
import CubbyAPISupport
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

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
        .padding(.vertical, CubbyTokens.Space.xs)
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
                case "blocked": "No spending category, kept unresolved here"
                case "direct": "Set on this category"
                default: "None set here or on a category above"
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
        .padding(.vertical, CubbyTokens.Space.xs)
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

    @State private var draft: CategorySpendingDraft
    @State private var pickingCategory = false
    @State private var pickingParent = false
    @State private var confirmingDiscard = false

    init(row: EntityRow, onChanged: @escaping () -> Void) {
        self.row = row
        self.onChanged = onChanged
        _draft = State(initialValue: CategorySpendingDraft(row: row))
    }

    private var currentParentName: String? {
        row.raw.recordValue("parentName")?.stringValue
            ?? (row.raw["breadcrumb"]?.arrayValue?.last?["name"]?.stringValue)
    }

    private var currentParentID: String? {
        row.raw.recordValue("parentId")?.stringValue
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Spending mapping") {
                    Picker(
                        "Rule",
                        selection: Binding(get: { draft.mode }, set: { draft.setMode($0) })
                    ) {
                        Text("Inherit from parent").tag(SpendingCategoryMappingMode.inherit)
                        Text("Set spending category").tag(SpendingCategoryMappingMode.mapped)
                        Text("Keep unresolved").tag(SpendingCategoryMappingMode.blocked)
                    }

                    if draft.mode == .mapped {
                        Button {
                            pickingCategory = true
                        } label: {
                            LabeledContent("Spending category") {
                                Text(draft.selectedCategory?.title ?? "Choose…")
                                    .foregroundStyle(
                                        draft.selectedCategory == nil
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
                .disabled(draft.busy)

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
                        if currentParentID != nil || draft.parentChange != .untouched {
                            Button("Make root") { draft.setParent(.root) }
                                .buttonStyle(.borderless)
                        }
                        if draft.parentChange != .untouched {
                            Button("Keep current") { draft.setParent(.untouched) }
                                .buttonStyle(.borderless)
                        }
                    }
                    .font(.footnote)
                }
                .disabled(draft.busy)

                Section {
                    Button {
                        Task { await draft.loadPreview(client: appModel.client) }
                    } label: {
                        HStack {
                            Text("Preview impact")
                            if draft.work == .previewing {
                                Spacer()
                                LoadingIndicator(label: "Previewing")
                            }
                        }
                    }
                    .disabled(!draft.canPreview)
                    .accessibilityIdentifier("spendingReview.preview")

                    if let failure = draft.failure {
                        ActionFailureNotice(title: "Couldn’t update spending", message: failure)
                    }

                    if let savedMessage = draft.savedMessage {
                        Label(savedMessage, icon: .approve)
                            .font(.subheadline)
                            .foregroundStyle(CubbyTokens.positive)
                    }
                }

                if let review = draft.review {
                    previewSections(review.preview)
                } else if draft.undoReceipt != nil {
                    Section("Last saved change") {
                        Button("Undo last category change") {
                            Task { await finish(draft.undo(client: appModel.client)) }
                        }
                        .disabled(!draft.canUndo)
                        .accessibilityIdentifier("spendingReview.undo")
                        if draft.dirty {
                            Text("Save or discard your edits before undoing the last change.")
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                }
            }
            .formStyle(.grouped)
            .navigationTitle("Change spending")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .interactiveDismissDisabled(draft.hasUnsavedEdits || draft.busy)
            .onChange(of: row) { _, next in draft.follow(next) }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") {
                        if draft.hasUnsavedEdits {
                            confirmingDiscard = true
                        } else {
                            dismiss()
                        }
                    }
                    .disabled(draft.busy)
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
                    selected: draft.selectedCategory.map { [$0.id] } ?? []
                ) { picks in
                    draft.setCategory(picks.first)
                }
            }
            .sheet(isPresented: $pickingParent) {
                EntityPickerSheet(
                    target: .productCategory,
                    selected: currentParentSelection
                ) { picks in
                    if let picked = picks.first { draft.setParent(.parent(picked)) }
                }
            }
        }
        #if os(macOS)
            .frame(minWidth: 460, idealWidth: 520, minHeight: 420, idealHeight: 560)
        #endif
    }

    private var currentParentSelection: [String] {
        switch draft.parentChange {
        case .untouched: currentParentID.map { [$0] } ?? []
        case .root: []
        case .parent(let pick): [pick.id]
        }
    }

    private var parentLabel: String {
        switch draft.parentChange {
        case .untouched: currentParentName ?? "Root category"
        case .root: "Root category (will move)"
        case .parent(let pick): "\(pick.title) (will move)"
        }
    }

    @ViewBuilder
    private func previewSections(_ preview: SpendingClassificationReviewPreview) -> some View {
        Section("Impact preview") {
            if draft.parentChange != .untouched {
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
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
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
                Task { await finish(draft.save(client: appModel.client)) }
            } label: {
                Text("Save reviewed change")
                    .fontWeight(.semibold)
                    .frame(maxWidth: .infinity)
            }
            .buttonStyle(.borderedProminent)
            .tint(CubbyTokens.cta)
            .foregroundStyle(CubbyTokens.onAccent)
            .disabled(draft.busy)
            .accessibilityIdentifier("spendingReview.apply")
        }
    }

    private func finish(_ accepted: Bool) {
        guard accepted else { return }
        appModel.recordEntityMutation(keys: [
            .productCategory, .expense, .purchase, .financialTransaction, .spendingCategory,
        ])
        onChanged()
    }
}
