import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

package struct FoodEditUndoSection: View {
    let subject: DiaryHistorySubjectInput
    var refreshToken: Int
    var onChanged: (() -> Void)?

    @Environment(AppModel.self) private var appModel
    @State private var status: FoodEditUndoStatusOut?
    @State private var sessionOutcome: UndoFoodEditOut?
    @State private var sessionReceiptId: String?
    @State private var recalculationOverride: FoodEditUndoRecalculation?
    @State private var errorMessage: String?
    @State private var isMutating = false
    @State private var localRevision = 0

    package init(
        subject: DiaryHistorySubjectInput,
        refreshToken: Int = 0,
        onChanged: (() -> Void)? = nil
    ) {
        self.subject = subject
        self.refreshToken = refreshToken
        self.onChanged = onChanged
    }

    package var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            if let errorMessage {
                InlineLoadFailure(message: errorMessage) { localRevision += 1 }
            } else if let sessionOutcome {
                sessionOutcomeView(sessionOutcome)
            } else if let status {
                statusView(status)
            }
        }
        .font(.footnote)
        .task(id: LoadKey(subject: subject, refreshToken: refreshToken, localRevision: localRevision)) {
            await load()
        }
        .reloadsForEntityChanges(of: [.product, .ingredient, .recipe, .meal]) {
            localRevision += 1
        }
    }

    @ViewBuilder
    private func sessionOutcomeView(_ outcome: UndoFoodEditOut) -> some View {
        switch outcome {
        case .refused(let refused):
            conflictNotice(reason: refused.reason, conflicts: refused.conflicts)
        case .undone(let undone):
            let activeRecalc = recalculationOverride ?? undone.recalculation
            if activeRecalc.status == .pending {
                pendingRecalculationNotice(activeRecalc)
            } else {
                Text("Edit undone · \(undone.summary)")
                    .foregroundStyle(.secondary)
            }
        case .unrecognized:
            EmptyView()
        }
    }

    @ViewBuilder
    private func statusView(_ current: FoodEditUndoStatusOut) -> some View {
        switch current {
        case .none, .unrecognized:
            EmptyView()
        case .alreadyUndone(let undone):
            let activeRecalc = recalculationOverride ?? undone.recalculation
            if activeRecalc.status == .pending {
                pendingRecalculationNotice(activeRecalc)
            } else {
                EmptyView()
            }
        case .blocked(let blocked):
            conflictNotice(reason: blocked.reason, conflicts: blocked.conflicts)
        case .undoable(let undoable):
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text("Last edit · \(undoable.summary)")
                            .font(.footnote.weight(.medium))
                        Text("Restores prior values against current portions.")
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Button(isMutating ? "Undoing…" : "Undo") {
                        Task { await runUndo(receiptId: undoable.receiptId) }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(isMutating)
                }
                let activeRecalc = recalculationOverride ?? undoable.recalculation
                if activeRecalc.status == .pending {
                    pendingRecalculationNotice(activeRecalc)
                }
            }
            .padding(CubbyTokens.Space.sm)
            .background(
                .quaternary.opacity(0.4), in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control))
        }
    }

    private func conflictNotice(reason: String, conflicts: [FoodEditUndoConflict]) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Label(reason, icon: .warning)
                .font(.footnote.weight(.medium))
                .foregroundStyle(CubbyTokens.warning)
            ForEach(
                conflicts.stableKeyed { conflict in
                    "\(conflict.kind.rawValue):\(conflict.entity?.rawValue ?? ""):\(conflict.id ?? ""):\(conflict.detail)"
                }
            ) { item in
                let conflict = item.value
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    if let entity = conflict.entity,
                        let key = entityKey(for: entity),
                        let id = conflict.id
                    {
                        RecordReferenceLink(
                            ref: .init(
                                entity: key,
                                id: id,
                                title: unwrapField(conflict.label) ?? conflict.detail
                            )
                        )
                    }
                    Text(conflict.detail)
                        .foregroundStyle(.secondary)
                    if let changedAt = conflict.changedAt {
                        Text(DatePresentation.timestamp(changedAt).absolute)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .padding(CubbyTokens.Space.sm)
        .background(
            CubbyTokens.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control))
    }

    private func pendingRecalculationNotice(_ recalculation: FoodEditUndoRecalculation) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
                Text(unwrapField(recalculation.message) ?? "Edit undone · Nutrition update pending")
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(CubbyTokens.warning)
                Spacer(minLength: CubbyTokens.Space.sm)
                Button(isMutating ? "Retrying…" : "Retry update") {
                    Task { await runRetry() }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isMutating)
            }
            if let err = unwrapField(recalculation.error), !err.isEmpty {
                Text(err).foregroundStyle(.secondary)
            }
        }
        .padding(CubbyTokens.Space.sm)
        .background(
            CubbyTokens.warning.opacity(0.12), in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.control))
    }

    private func entityKey(for entity: FoodEditUndoConflictEntity) -> EntityKey? {
        switch entity {
        case .product: .product
        case .ingredient: .ingredient
        case .recipe: .recipe
        case .meal: .meal
        case .cookbook: .cookbook
        case .unrecognized: nil
        }
    }

    private func unwrapField(_ field: NativeField<String?>) -> String? {
        switch field {
        case .absent: nil
        case .value(let value): value
        }
    }

    private func receiptId(of current: FoodEditUndoStatusOut) -> String? {
        switch current {
        case .undoable(let value): value.receiptId
        case .alreadyUndone(let value): value.receiptId
        case .blocked(let value): value.receiptId
        case .none, .unrecognized: nil
        }
    }

    private func receiptId(of outcome: UndoFoodEditOut) -> String? {
        switch outcome {
        case .undone(let value): value.receiptId
        case .refused(let value): value.receiptId
        case .unrecognized: nil
        }
    }

    private func load() async {
        errorMessage = nil
        do {
            let latest = try await appModel.client.latestFoodEditUndo(.init(subject: subject))
            guard !Task.isCancelled else { return }
            let latestID = receiptId(of: latest)
            let clearedBlocker: Bool
            if case .refused = sessionOutcome, case .undoable = latest {
                clearedBlocker = true
            } else {
                clearedBlocker = false
            }
            if latestID != sessionReceiptId || clearedBlocker {
                sessionOutcome = nil
                sessionReceiptId = nil
                recalculationOverride = nil
            }
            status = latest
        } catch  where !Task.isCancelled {
            errorMessage = error.userMessage
        } catch { return }
    }

    private func runUndo(receiptId: String) async {
        guard !isMutating else { return }
        isMutating = true
        errorMessage = nil
        defer { isMutating = false }
        do {
            let result = try await appModel.client.undoFoodEdit(
                .init(subject: subject, receiptId: receiptId)
            )
            sessionOutcome = result
            sessionReceiptId = self.receiptId(of: result) ?? receiptId
            if case .undone(let undone) = result {
                recalculationOverride = undone.recalculation
                appModel.recordEntityMutation(keys: [.product, .ingredient, .recipe, .meal])
                onChanged?()
            }
            localRevision += 1
        } catch {
            errorMessage = error.userMessage
        }
    }

    private func runRetry() async {
        guard !isMutating else { return }
        isMutating = true
        errorMessage = nil
        defer { isMutating = false }
        do {
            let result = try await appModel.client.retryFoodEditRecalculation(
                .init(subject: subject)
            )
            recalculationOverride = result.recalculation
            appModel.recordEntityMutation(keys: [.recipe, .meal])
            onChanged?()
            localRevision += 1
        } catch {
            errorMessage = error.userMessage
        }
    }

    private struct LoadKey: Equatable {
        let subject: DiaryHistorySubjectInput
        let refreshToken: Int
        let localRevision: Int
    }
}
