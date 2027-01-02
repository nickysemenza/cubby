import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// A list's multi-selection and the actions `ActionPlacement.selectionBar` offers on it: Bulk
/// edit, Merge (two or more), declared bulk verbs and Delete. A refused write keeps the selection
/// and shows the server's raw diagnostic; a finished one clears it and refreshes the list.
@MainActor @Observable
final class EntitySelectionController {
    struct DeleteRequest: Identifiable {
        let ids: [String]
        var id: String { ids.joined(separator: ",") }
    }

    var isSelecting = false
    var selectedIDs = Set<String>()
    var bulkEdit: EntityBulkEditModel?
    var merge: EntityMergeModel?
    var confirmingDelete: DeleteRequest?
    /// An unavailable bar action's reason, shown when the dimmed action is tapped.
    var blockedReason: String?
    var failure: String?
    private(set) var busy = false

    func begin(with id: String? = nil) {
        isSelecting = true
        if let id { selectedIDs.insert(id) }
    }

    func end() {
        isSelecting = false
        selectedIDs = []
    }

    /// True while a newer search is debouncing or loading over retained previous rows.
    static func isReplacingSearchRows(in model: GenericEntityListModel?) -> Bool {
        guard let model, model.isSearching else { return false }
        return model.searchModel?.isShowingPreviousRows == true
    }

    /// Rows currently eligible for selection, copy, context-menu, or bulk actions.
    /// Returns empty while `searchModel.isShowingPreviousRows` is true so retained rows from an
    /// older query can never be selected or bulk-edited.
    static func actionableRows(in model: GenericEntityListModel) -> [EntityRow] {
        if model.isSearching {
            guard let search = model.searchModel, !search.isShowingPreviousRows else { return [] }
            return search.rows
        }
        if model.nests {
            let nodes =
                model.visibleSections.map { sections in
                    sections.filter { !$0.isParentGroup && !model.isCollapsed($0) }.flatMap {
                        model.treeNodes(roots: $0.rows, batches: model.rootBatches(in: $0))
                    }
                }
                ?? model.treeNodes(roots: model.rows, batches: model.rootBatches(in: nil))
            var seen = Set<String>()
            return nodes.compactMap { node in
                guard case .record(let row) = node.content, seen.insert(row.id).inserted else { return nil }
                return row
            }
        }
        let hidden = model.collapsedRowIDs
        let base = hidden.isEmpty ? model.rows : model.rows.filter { !hidden.contains($0.id) }
        return model.selectableRows(in: base)
    }

    /// Selected rows resolved strictly against currently actionable rows.
    func selectedRows(in model: GenericEntityListModel?) -> [EntityRow] {
        guard let model else { return [] }
        let actionable = Self.actionableRows(in: model)
        guard !actionable.isEmpty else { return [] }
        return actionable.filter { selectedIDs.contains($0.id) }
    }

    /// Toggles select-all across actionable rows only; does nothing while replacing search rows.
    func toggleSelectAll(in model: GenericEntityListModel?) {
        guard let model, !Self.isReplacingSearchRows(in: model) else { return }
        let all = Set(Self.actionableRows(in: model).map(\.id))
        guard !all.isEmpty else { return }
        selectedIDs = selectedIDs == all ? [] : all
    }

    /// Updates `selectedIDs` using only actionable record IDs; ignores updates while replacing
    /// search rows so keyboard commands (such as Select All) cannot select retained previous rows.
    @discardableResult
    func applySelection(_ ids: Set<String>, in model: GenericEntityListModel?) -> Set<String> {
        guard let model, !Self.isReplacingSearchRows(in: model) else { return [] }
        let allowed = Set(Self.actionableRows(in: model).map(\.id))
        let filtered = ids.filter {
            EntityTreeNode.isRecordID($0) && FoldedGroupRowID.isRecordID($0) && allowed.contains($0)
        }
        selectedIDs = filtered
        return filtered
    }

    /// Dispatches a selection action strictly against `model`'s currently actionable selected rows.
    func run(
        _ action: PlacedAction, descriptor: EntityDescriptor, in model: GenericEntityListModel?,
        appModel: AppModel
    ) {
        guard !Self.isReplacingSearchRows(in: model) else { return }
        let rows = selectedRows(in: model)
        run(action, descriptor: descriptor, rows: rows, appModel: appModel, allowsActions: true)
    }

    func run(
        _ action: PlacedAction, descriptor: EntityDescriptor, rows: [EntityRow], appModel: AppModel,
        allowsActions: Bool = true
    ) {
        guard allowsActions else { return }
        guard action.enabled else {
            blockedReason = action.reason ?? "\(action.label) isn't available for this selection."
            return
        }
        guard !rows.isEmpty else {
            blockedReason = action.reason ?? "Select records first."
            return
        }
        let ids = rows.map(\.id)
        switch action.kind {
        case .bulkEdit:
            bulkEdit = EntityBulkEditModel(descriptor: descriptor, ids: ids, client: appModel.client)
        case .merge:
            merge = EntityMergeModel(descriptor: descriptor, ids: ids, client: appModel.client)
        case .openOnWeb:
            // A specialized merge: web's list runs its own reviewed flow over the selection.
            RecordActionPresenter.open(appModel.webHandoff.url(.route(path: "/\(descriptor.basePath)")))
        case .plan(let plan):
            switch plan.kind {
            case .delete:
                confirmingDelete = DeleteRequest(ids: ids)
            case .setField(let field, let value?):
                write(descriptor: descriptor, appModel: appModel) {
                    _ = try await appModel.client.bulkUpdate(
                        descriptor, ids: ids, data: [field: .string(value)])
                }
            case .setField(let field, nil):
                let model = EntityBulkEditModel(descriptor: descriptor, ids: ids, client: appModel.client)
                model.fieldKey = field
                bulkEdit = model
            default:
                blockedReason = "\(plan.label) runs on one record at a time."
            }
        default:
            break
        }
    }

    func delete(_ request: DeleteRequest, descriptor: EntityDescriptor, appModel: AppModel) {
        write(descriptor: descriptor, appModel: appModel) {
            try await appModel.client.delete(descriptor, ids: request.ids)
        }
    }

    /// A sheet's write finished: refresh the entity's lists and leave selection.
    func finished(_ descriptor: EntityDescriptor, appModel: AppModel) {
        appModel.recordEntityMutation(keys: [descriptor.key])
        end()
    }

    private func write(
        descriptor: EntityDescriptor, appModel: AppModel, _ body: @escaping @MainActor () async throws -> Void
    ) {
        guard !busy else { return }
        busy = true
        Task {
            defer { busy = false }
            do {
                try await body()
                finished(descriptor, appModel: appModel)
            } catch {
                Diagnostics.report(error, context: "list.selection")
                failure = error.userMessage
            }
        }
    }
}

/// The bottom bar while selecting: the count, then every selection action. An unavailable action
/// stays visible and dimmed; tapping it says why. iPhone and iPad spread equal 44-point targets
/// across the bar; Mac keeps one compact status-bar row of content-sized native buttons beside
/// the count, matching the table's density (the multi-row context menu repeats the actions).
struct BulkActionBar: View {
    let descriptor: EntityDescriptor
    let rows: [EntityRow]
    let controller: EntitySelectionController
    var listActions: [String]? = nil
    var isDisabled = false

    @Environment(AppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let actionableRows = isDisabled ? [] : rows
        let actions = ActionPlacement.selectionBar(
            entity: descriptor, rows: actionableRows, listActions: listActions)
        #if os(macOS)
            HStack(spacing: CubbyTokens.Space.sm) {
                count(rows: actionableRows)
                Spacer(minLength: CubbyTokens.Space.md)
                ForEach(actions) { action in
                    actionButton(action, rows: actionableRows) {
                        Label(action.label, icon: action.symbol)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.xs)
            .frame(maxWidth: .infinity)
            .background(.bar)
            .overlay(alignment: .top) { Divider() }
        #else
            let visibleActions =
                dynamicTypeSize.isAccessibilitySize && actions.count > 3
                ? Array(actions.prefix(2)) : actions
            let overflowActions =
                dynamicTypeSize.isAccessibilitySize && actions.count > 3
                ? Array(actions.dropFirst(2)) : []
            VStack(spacing: CubbyTokens.Space.xs) {
                count(rows: actionableRows)
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(visibleActions) { action in
                        actionButton(action, rows: actionableRows) {
                            VStack(spacing: CubbyTokens.Space.xs) {
                                Image(action.symbol).font(.body)
                                Text(action.label)
                                    .font(.caption2)
                                    .lineLimit(2)
                                    .minimumScaleFactor(0.8)
                                    .multilineTextAlignment(.center)
                            }
                            .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                    }
                    if !overflowActions.isEmpty {
                        Menu {
                            ForEach(overflowActions) { action in
                                actionButton(action, rows: actionableRows) {
                                    Label(action.label, icon: action.symbol)
                                }
                            }
                        } label: {
                            VStack(spacing: CubbyTokens.Space.xs) {
                                Image(.more).font(.body)
                                Text("More")
                                    .font(.caption2)
                                    .lineLimit(2)
                                    .minimumScaleFactor(0.8)
                            }
                            .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("More actions")
                    }
                }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .frame(maxWidth: .infinity)
            .background(.bar)
            .overlay(alignment: .top) { Divider() }
        #endif
    }

    private func count(rows: [EntityRow]) -> some View {
        Text(
            rows.isEmpty
                ? "Select \(descriptor.plural.lowercased())" : "\(ValueFormat.count(rows.count)) selected"
        )
        .font(.caption)
        .monospacedDigit()
        .foregroundStyle(.secondary)
        .accessibilityIdentifier("browse.\(descriptor.key.rawValue).selection.count")
    }

    private func actionButton<ButtonLabel: View>(
        _ action: PlacedAction, rows: [EntityRow], @ViewBuilder label: () -> ButtonLabel
    ) -> some View {
        Button {
            controller.run(
                action, descriptor: descriptor, rows: rows, appModel: appModel,
                allowsActions: !isDisabled)
        } label: {
            label()
        }
        .foregroundStyle(
            !action.enabled || isDisabled
                ? AnyShapeStyle(.tertiary)
                : action.isDestructive
                    ? AnyShapeStyle(CubbyTokens.destructive)
                    : AnyShapeStyle(CubbyTokens.interaction)
        )
        .disabled(controller.busy || isDisabled)
        .accessibilityLabel(action.label)
        .accessibilityHint(action.enabled && !isDisabled ? "" : (action.reason ?? "Unavailable"))
        .help(action.reason ?? action.label)
        .accessibilityIdentifier("browse.\(descriptor.key.rawValue).selection.\(action.id)")
    }
}

extension View {
    /// Presents a selection controller's sheets, delete confirmation and messages.
    func entitySelectionHost(_ controller: EntitySelectionController, descriptor: EntityDescriptor)
        -> some View
    {
        modifier(EntitySelectionHost(controller: controller, descriptor: descriptor))
    }
}

private struct EntitySelectionHost: ViewModifier {
    @Bindable var controller: EntitySelectionController
    let descriptor: EntityDescriptor
    @Environment(AppModel.self) private var appModel
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    func body(content: Content) -> some View {
        content
            .sheet(item: $controller.bulkEdit) { model in
                EntityBulkEditSheet(model: model) { controller.finished(descriptor, appModel: appModel) }
                    .environment(appModel)
            }
            .sheet(item: $controller.merge) { model in
                EntityMergeSheet(model: model) { controller.finished(descriptor, appModel: appModel) }
                    .environment(appModel)
            }
            .confirmationDialog(
                controller.confirmingDelete.map {
                    "Delete \($0.ids.count) \($0.ids.count == 1 ? descriptor.singular : descriptor.plural)?"
                } ?? "",
                isPresented: Binding(
                    get: { controller.confirmingDelete != nil },
                    set: { if !$0 { controller.confirmingDelete = nil } }),
                titleVisibility: .visible, presenting: controller.confirmingDelete
            ) { request in
                Button("Delete", role: .destructive) {
                    controller.delete(request, descriptor: descriptor, appModel: appModel)
                }
                .accessibilityIdentifier("browse.\(descriptor.key.rawValue).selection.confirm-delete")
            } message: { _ in
                Text("This can't be undone.")
            }
            .alert(
                "Unavailable",
                isPresented: Binding(
                    get: { controller.blockedReason != nil },
                    set: { if !$0 { controller.blockedReason = nil } }),
                presenting: controller.blockedReason
            ) { _ in
                Button("OK") {}
            } message: { reason in
                Text(reason)
            }
            .alert(
                "Couldn't finish",
                isPresented: Binding(
                    get: { controller.failure != nil }, set: { if !$0 { controller.failure = nil } }),
                presenting: controller.failure
            ) { _ in
                Button("OK") {}
            } message: { failure in
                Text(failure)
            }
    }
}
