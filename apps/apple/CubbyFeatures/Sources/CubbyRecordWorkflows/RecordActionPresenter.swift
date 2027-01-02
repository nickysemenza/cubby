import CubbyAPISupport
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

#if os(macOS)
    import AppKit
#endif

// MARK: - Running a record's actions

/// Runs one record's declared actions (`HeroActionPlan`s): one-tap writes directly, forms in
/// `HeroActionSheet`, Delete and other input-free destructive verbs behind one native
/// confirmation, native flows in their own screens, and web handoffs in the browser. It is the
/// one router for plans: the detail screen, nested relation-row commands and list rows (swipes,
/// context menu, row command) all start plans here, so a verb behaves the same everywhere.
@MainActor
@Observable
package final class RecordActionPresenter {
    struct Confirmation: Identifiable {
        let id = UUID()
        let plan: HeroActionPlan
        let row: EntityRow
    }

    struct EditorRequest: Identifiable {
        let id = UUID()
        let entity: EntityKey
        let prefill: [String: JSONValue]
        let context: HeroEditorContext?
    }

    package let entity: EntityKey
    /// Row commands stay quiet; the detail screen confirms a write with its message.
    let showsNotice: Bool
    /// Where a native flow's screen opens; nil pushes onto the app navigator's stack. A list
    /// passes its own destination so the flow opens in the stack (or sheet) that hosts it.
    private let navigate: (@MainActor (Route) -> Void)?
    var form: HeroActionModel?
    var receiving: ReceivingModel?
    var groupPicker: ProductGroupPickerRequest?
    var confirmation: Confirmation?
    var editor: EditorRequest?
    var notice: String?
    package private(set) var isBusy = false

    package init(
        entity: EntityKey, showsNotice: Bool = true, navigate: (@MainActor (Route) -> Void)? = nil
    ) {
        self.entity = entity
        self.showsNotice = showsNotice
        self.navigate = navigate
    }

    package func start(
        _ plan: HeroActionPlan, row: EntityRow, appModel: AppModel,
        onFinished: @escaping @MainActor (HeroActionPlan, HeroActionOutcome) -> Void
    ) {
        let runner = HeroActionRunner(client: appModel.client)
        switch plan.kind {
        case .delete:
            confirmation = Confirmation(plan: plan, row: row)
        case .operation(let operation)
        where plan.confirmation == .destructive && operation.fields.isEmpty && operation.preview == nil:
            confirmation = Confirmation(plan: plan, row: row)
        case .flow(let flow, let requires):
            switch flow {
            case .receiveExpense:
                // The flow's declared requirement names the linked Product it receives into.
                let path = requires?.path ?? "productId"
                guard let productID = (row.raw.recordValue(path) ?? row.raw.pathValue(path))?.stringValue
                else { return }
                receiving = ReceivingModel(
                    expenseID: row.id, productID: ProductCode(productID), service: appModel.client)
            case .locationPhotoPass:
                let route = Route.locationPhotoPass(scope: LocationCode(row.id))
                if let navigate { navigate(route) } else { appModel.navigator.push(route) }
            case .groupWithProduct:
                let path = requires?.path ?? "brandId"
                guard let brandID = (row.raw.recordValue(path) ?? row.raw.pathValue(path))?.stringValue,
                    !brandID.isEmpty
                else { return }
                groupPicker = ProductGroupPickerRequest(
                    productID: ProductCode(row.id),
                    productName: row.title,
                    brandID: brandID,
                    mode: .groupWith
                )
            }
        case .handoff(let section, _):
            Self.open(
                appModel.webHandoff.url(
                    .record(
                        key: entity, id: row.id,
                        section: RecordSectionKey(entity: entity, rawValue: section))))
        case .toggleField, .create:
            run(plan, row: row, appModel: appModel, confirmed: false, onFinished: onFinished)
        case .operation, .setField, .editField:
            // No input and nothing destructive (a preset field write, a form-less operation):
            // one explicit tap runs it. Anything else asks in the form.
            if plan.runsOnTap {
                run(plan, row: row, appModel: appModel, confirmed: false, onFinished: onFinished)
            } else {
                form = HeroActionModel(plan: plan, entity: entity, row: row, runner: runner)
            }
        }
    }

    func run(
        _ plan: HeroActionPlan, row: EntityRow, appModel: AppModel, confirmed: Bool,
        onFinished: @escaping @MainActor (HeroActionPlan, HeroActionOutcome) -> Void
    ) {
        // The flag flips before the task is scheduled so a second tap cannot start a second write.
        guard !isBusy else { return }
        isBusy = true
        let runner = HeroActionRunner(client: appModel.client)
        Task {
            defer { isBusy = false }
            do {
                let outcome = try await runner.perform(
                    plan, on: entity, row: row, values: [:], confirmed: confirmed)
                finish(plan, outcome, appModel: appModel, onFinished: onFinished)
            } catch {
                appModel.handle(error, context: "detail.heroAction")
            }
        }
    }

    func finish(
        _ plan: HeroActionPlan, _ outcome: HeroActionOutcome, appModel: AppModel,
        onFinished: @MainActor (HeroActionPlan, HeroActionOutcome) -> Void
    ) {
        switch outcome {
        case .completed(let message, let changed):
            appModel.recordEntityMutation(keys: changed)
            if showsNotice, plan.kind != .delete { notice = message }
        case .editor(let entity, let prefill, let context):
            editor = EditorRequest(entity: entity, prefill: prefill, context: context)
        case .editRecord, .review:
            // Only a report `records` verb stages an edit or an AI review (`RecordsBlockView`
            // opens them); no record verb has such a plan.
            break
        }
        onFinished(plan, outcome)
    }

    package static func open(_ url: URL) {
        #if os(iOS)
            UIApplication.shared.open(url)
        #else
            NSWorkspace.shared.open(url)
        #endif
    }
}

extension View {
    /// The sheets, confirmation and notice a `RecordActionPresenter` drives. The presenter may
    /// arrive after the host appears; the modifiers stay in place so the host keeps its identity.
    package func recordActionPresentation(
        _ presenter: RecordActionPresenter?,
        onFinished: @escaping @MainActor (HeroActionPlan, HeroActionOutcome) -> Void,
        onEditorSaved: @escaping () -> Void = {}
    ) -> some View {
        modifier(
            RecordActionPresentation(
                presenter: presenter, onFinished: onFinished, onEditorSaved: onEditorSaved))
    }
}

private struct RecordActionPresentation: ViewModifier {
    let presenter: RecordActionPresenter?
    let onFinished: @MainActor (HeroActionPlan, HeroActionOutcome) -> Void
    let onEditorSaved: () -> Void
    @Environment(AppModel.self) private var appModel
    @State private var lastConfirmationTitle = ""
    @State private var lastNoticeTitle = ""

    private func binding<Value>(_ path: ReferenceWritableKeyPath<RecordActionPresenter, Value?>) -> Binding<
        Value?
    > {
        Binding(get: { presenter?[keyPath: path] }, set: { presenter?[keyPath: path] = $0 })
    }

    private func isPresented<Value>(_ path: ReferenceWritableKeyPath<RecordActionPresenter, Value?>)
        -> Binding<Bool>
    {
        Binding(
            get: { presenter?[keyPath: path] != nil }, set: { if !$0 { presenter?[keyPath: path] = nil } })
    }

    func body(content: Content) -> some View {
        let confirmationTitle = presenter?.confirmation.map { "\($0.plan.label) \($0.row.title)?" }
        let noticeTitle = presenter?.notice
        content
            .onChange(of: confirmationTitle) { _, next in
                if let next { lastConfirmationTitle = next }
            }
            .onChange(of: noticeTitle) { _, next in
                if let next { lastNoticeTitle = next }
            }
            .sheet(item: binding(\.form)) { form in
                HeroActionSheet(model: form) { outcome in
                    presenter?.finish(form.plan, outcome, appModel: appModel, onFinished: onFinished)
                }
                .environment(appModel)
            }
            .sheet(item: binding(\.receiving)) { receiving in
                ReceiveExpenseSheet(model: receiving).environment(appModel)
            }
            .sheet(item: binding(\.groupPicker)) { request in
                SameBrandProductPickerSheet(request: request)
                    .environment(appModel)
                    .nativeSheet(.picker)
            }
            .sheet(item: binding(\.editor)) { request in
                EntityEditorSheet(
                    key: request.entity, mode: .create(prefill: request.prefill), context: request.context
                ) { _ in onEditorSaved() }
                .environment(appModel)
            }
            .confirmationDialog(
                confirmationTitle ?? lastConfirmationTitle,
                isPresented: isPresented(\.confirmation), titleVisibility: .visible,
                presenting: presenter?.confirmation
            ) { confirmation in
                Button(confirmation.plan.label, role: .destructive) {
                    presenter?.run(
                        confirmation.plan, row: confirmation.row, appModel: appModel, confirmed: true,
                        onFinished: onFinished)
                }
                .accessibilityIdentifier("detail.\(confirmation.row.id).confirm")
            } message: { confirmation in
                // No undo: confirming costs one tap, and nothing can restore a deleted record.
                Text(
                    confirmation.plan.kind == .delete
                        ? "This cannot be undone." : "This records the change now.")
            }
            .alert(noticeTitle ?? lastNoticeTitle, isPresented: isPresented(\.notice)) { Button("OK") {} }
    }
}
