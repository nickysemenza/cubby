import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// The compact iPhone task header for `RecordPageContent`: the 44pt completion toggle beside the
/// wrapping title, kind and state pills, and the breadcrumb or linked project with an Edit Project
/// context menu.
struct TaskRecordPageHeader: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let completion: PlacedAction?
    let busy: Bool
    let editProject: PlacedAction?
    let hidesStateReason: Bool
    let perform: ((PlacedAction) -> Void)?

    @Environment(AppModel.self) private var app
    @State private var refusal: String?
    /// Lifts the 44pt control's centre to the title's first line at every text size.
    @ScaledMetric(relativeTo: .title2) private var capHeightOffset: CGFloat = 8

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                if let completion, let perform { completionButton(completion, perform: perform) }
                Text(row.title)
                    .font(.title2.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityAddTraits(.isHeader)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            let kind = descriptor.recordKind(in: row.raw)
            let state = descriptor.recordState(in: row.raw)
            if kind != nil || state != nil {
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    if let kind { StatusPill(kind: kind) }
                    if let state {
                        StatusPill(
                            state: state, size: .header,
                            trailing: hidesStateReason ? .some(nil) : nil)
                    }
                }
                .padding(.vertical, CubbyTokens.Space.xs)
            }
            projectContext
        }
        .alert(
            refusal ?? "",
            isPresented: Binding(get: { refusal != nil }, set: { if !$0 { refusal = nil } })
        ) { Button("OK") {} }
    }

    private func completionButton(_ action: PlacedAction, perform: @escaping (PlacedAction) -> Void)
        -> some View
    {
        Button {
            if action.enabled {
                perform(action)
            } else {
                refusal = action.reason ?? "\(action.label) is unavailable"
            }
        } label: {
            Image(action.isApplied ? .success : .incomplete)
                .font(.title2)
                .foregroundStyle(action.enabled ? CubbyTokens.interaction : Color.secondary)
                .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
                .alignmentGuide(.firstTextBaseline) { [capHeightOffset] in
                    $0[VerticalAlignment.center] + capHeightOffset
                }
        }
        .buttonStyle(.plain)
        .disabled(busy || action.isApplied)
        .accessibilityLabel(action.label)
        .accessibilityValue(action.isApplied ? "Done" : "")
        .accessibilityHint(RowCommandGlyph.hint(action))
        .accessibilityIdentifier("detail.\(descriptor.key.rawValue).complete")
    }

    @ViewBuilder private var projectContext: some View {
        projectLink
            .contextMenu {
                if let editProject, let perform {
                    Button("Edit \(editProject.label)", systemImage: CubbyIcon.edit.systemName) {
                        perform(editProject)
                    }
                }
            }
    }

    @ViewBuilder private var projectLink: some View {
        let crumbs = RecordBreadcrumb(row: row)
        if !crumbs.links.isEmpty {
            crumbs
        } else if let field = descriptor.field("projectId"),
            let project = EntityFieldValue.reference(in: row.raw, field: field)
        {
            let ref = RecordReference(project)
            RecordReferenceLink(ref: ref, style: .field, showsMark: true) {
                app.navigator.push(ref.route)
            }
            .font(.footnote)
        }
    }
}

/// Compact phone quick-edit rows for Due, Status, and Assignee inside `RecordPageContent`.
struct TaskQuickFieldsCard: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let onAction: ((PlacedAction) -> Void)?

    private var placement: ActionPlacement { ActionPlacement(entity: descriptor, row: row) }

    private func editAction(_ key: String) -> PlacedAction? {
        guard onAction != nil, let field = descriptor.field(key) else { return nil }
        return placement.actionBar.first { $0.kind == .quickField(key) }
            ?? PlacedAction(
                id: "field.\(key)", kind: .quickField(key), label: field.label, symbol: .edit)
    }

    var body: some View {
        let fields = TaskChecklistSections.rowKeys.compactMap(descriptor.field)
        if !fields.isEmpty {
            SheetCard(padding: CubbyTokens.Space.md, spacing: 0) {
                ForEach(Array(fields.enumerated()), id: \.element.key) { index, field in
                    if index > 0 { SheetCardDivider(inset: 0) }
                    TaskChecklistFieldRow(
                        descriptor: descriptor,
                        row: row,
                        field: field,
                        edit: editAction(field.key),
                        perform: onAction
                    )
                    .font(.subheadline)
                }
            }
            .accessibilityIdentifier("detail.task.checklist.quickFields")
        }
    }
}

/// Named task dependencies (`blockedByIds` and `blockingIds`) with live states, for
/// `RecordPageSectionView`'s `dependencies` card.
struct TaskDependencyCardContent: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let onAction: ((PlacedAction) -> Void)?

    @Environment(AppModel.self) private var app
    @Environment(\.detailRefreshToken) private var refreshToken
    @State private var names = TaskDependencyNames()

    private var blockedBy: [String] { TaskDependencyNames.codes(row.raw["blockedByIds"]) }
    private var blocking: [String] { TaskDependencyNames.codes(row.raw["blockingIds"]) }

    private var editBlockedBy: PlacedAction? {
        guard onAction != nil, let field = descriptor.field("blockedByIds") else { return nil }
        return PlacedAction(
            id: "field.blockedByIds", kind: .quickField("blockedByIds"), label: field.label,
            symbol: .edit)
    }

    var body: some View {
        let ids = TaskDependencyNames.ids(of: row)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            if !blockedBy.isEmpty {
                dependencyGroup(title: "Prerequisites", ids: blockedBy, editable: true)
            }
            if !blocking.isEmpty {
                dependencyGroup(title: "Blocking", ids: blocking, editable: false)
            }
            if blockedBy.isEmpty && blocking.isEmpty {
                Text("No dependencies yet.")
                    .font(.subheadline)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
        .task(id: [ids.joined(separator: ","), "\(refreshToken)", "\(app.entityMutationRevision)"]) {
            await names.load(ids, client: app.client)
        }
    }

    @ViewBuilder
    private func dependencyGroup(title: String, ids: [String], editable: Bool) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Text(title)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                let done = ids.compactMap { names.rows[$0] }.filter { status($0)?.value == "done" }.count
                Text(done > 0 ? "\(done)/\(ids.count) done" : "\(ids.count)")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                if editable, let edit = editBlockedBy, let onAction {
                    Button("Edit") { onAction(edit) }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(CubbyTokens.interaction)
                        .buttonStyle(.plain)
                        .accessibilityLabel("Edit \(title)")
                        .accessibilityIdentifier("detail.task.checklist.blockedBy.edit")
                }
            }
            let resolved = ids.compactMap { names.rows[$0] }
            VStack(alignment: .leading, spacing: 0) {
                ForEach(Array(resolved.enumerated()), id: \.element.id) { index, task in
                    if index > 0 { SheetCardDivider(inset: 0) }
                    dependencyRow(task)
                }
            }
            let missing = ids.filter { names.rows[$0] == nil }.count
            if let failure = names.failure {
                InlineLoadFailure(message: failure) {
                    await names.load(TaskDependencyNames.ids(of: row), client: app.client)
                }
            } else if names.loadedIDs == nil, missing > 0 {
                LoadingIndicator(label: "Loading \(title.lowercased())")
            } else if missing > 0 {
                HStack {
                    Text(missing == 1 ? "1 task is unavailable" : "\(missing) tasks are unavailable")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Button("Retry") {
                        Task { await names.load(TaskDependencyNames.ids(of: row), client: app.client) }
                    }
                    .font(.caption.weight(.medium))
                    .buttonStyle(.plain)
                    .foregroundStyle(CubbyTokens.interaction)
                }
                .frame(minHeight: CubbyTokens.hitTarget)
            }
        }
    }

    private func status(_ task: EntityRow) -> LabeledOption? {
        EntityCatalog[.task].field("status").flatMap {
            EntityFieldValue.option(in: task.raw, field: $0, surface: "detail")
        }
    }

    private func dependencyRow(_ task: EntityRow) -> some View {
        let state = status(task)
        let finished = state?.value == "done"
        return NavigationLink(value: Route.entityDetail(.task, id: task.id)) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Image(finished ? .success : (state?.glyph ?? .incomplete))
                    .foregroundStyle(finished ? Color.secondary : CubbyTokens.interaction)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(task.title)
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                    if let state, !finished, state.value != "not_started" {
                        Text(state.label)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                Spacer(minLength: 0)
            }
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityValue(state?.label ?? "")
        .accessibilityIdentifier("detail.task.checklist.dependency.\(task.id)")
    }
}

/// The compact iPhone task as one checklist: the completion control beside the wrapping title,
/// the project it belongs to, then Due, Status and Assignee as single tappable rows and the
/// named dependencies with their live states. The rest of the record (More details, Relations,
/// Evidence, Activity) follows in the same list, so there is no separate Summary to switch to.
struct TaskChecklistSections: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var onAction: ((PlacedAction) -> Void)?
    var actionsBusy = false

    @Environment(AppModel.self) private var app
    @Environment(\.detailRefreshToken) private var refreshToken
    @State private var dependencies = TaskDependencyNames()

    private var placement: ActionPlacement { ActionPlacement(entity: descriptor, row: row) }

    /// Quick fields the record declares, keyed by field, so their rows keep the declared action.
    private func editAction(_ key: String) -> PlacedAction? {
        guard onAction != nil, let field = descriptor.field(key) else { return nil }
        return placement.actionBar.first { $0.kind == .quickField(key) }
            ?? PlacedAction(
                id: "field.\(key)", kind: .quickField(key), label: field.label, symbol: .edit)
    }

    /// The `list.rowCommand` (Done), else the first declared quick action.
    private var completion: PlacedAction? {
        placement.rowCommand ?? placement.actionBar.first { $0.prominence == .filled }
    }

    var body: some View {
        let ids = TaskDependencyNames.ids(of: row)
        Section {
            TaskChecklistTitle(
                descriptor: descriptor, row: row, completion: completion, busy: actionsBusy,
                editProject: editAction("projectId"), perform: onAction
            )
            .detailCanvasRow()
            // A mutation elsewhere (a blocker completed from its own screen) re-reads the states.
            .task(id: [ids.joined(separator: ","), "\(refreshToken)", "\(app.entityMutationRevision)"]) {
                await dependencies.load(ids, client: app.client)
            }
        }
        Section {
            ForEach(Self.rowKeys, id: \.self) { key in
                if let field = descriptor.field(key) {
                    TaskChecklistFieldRow(
                        descriptor: descriptor, row: row, field: field, edit: editAction(key),
                        perform: onAction
                    )
                    .font(.subheadline)
                    .listRowInsets(.vertical, 0)
                }
            }
        }
        .sunroomRowOnPhone()
        TaskDependencySections(
            row: row, names: dependencies, edit: editAction("blockedByIds"), perform: onAction
        ) { await dependencies.load(ids, client: app.client) }
        .sunroomRowOnPhone()
    }

    /// The fields this checklist draws itself; More details holds the rest.
    static let rowKeys = ["due", "status", "assigneeId"]
    static let ownedKeys: Set<String> = [
        "name", "projectId", "due", "status", "assigneeId", "blockedByIds", "blockingIds",
    ]
}

// MARK: - Title

/// The completion control and the title, wrapping, then the breadcrumb or the linked project.
private struct TaskChecklistTitle: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let completion: PlacedAction?
    let busy: Bool
    let editProject: PlacedAction?
    let perform: ((PlacedAction) -> Void)?

    @Environment(AppModel.self) private var app
    @State private var refusal: String?
    /// Lifts the 44pt control's centre to the title's first line at every text size.
    @ScaledMetric(relativeTo: .title2) private var capHeightOffset: CGFloat = 8

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                if let completion, let perform { completionButton(completion, perform: perform) }
                Text(row.title)
                    .font(.title2.weight(.semibold))
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
                    .accessibilityAddTraits(.isHeader)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            context
        }
        .alert(
            refusal ?? "",
            isPresented: Binding(get: { refusal != nil }, set: { if !$0 { refusal = nil } })
        ) { Button("OK") {} }
    }

    /// Runs through the detail's presenter, so busy, applied and refusal read as everywhere else.
    private func completionButton(_ action: PlacedAction, perform: @escaping (PlacedAction) -> Void)
        -> some View
    {
        Button {
            if action.enabled {
                perform(action)
            } else {
                refusal = action.reason ?? "\(action.label) is unavailable"
            }
        } label: {
            Image(action.isApplied ? .success : .incomplete)
                .font(.title2)
                .foregroundStyle(action.enabled ? CubbyTokens.interaction : Color.secondary)
                .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
                .alignmentGuide(.firstTextBaseline) { [capHeightOffset] in
                    $0[VerticalAlignment.center] + capHeightOffset
                }
        }
        .buttonStyle(.borderless)
        .disabled(busy || action.isApplied)
        .accessibilityLabel(action.label)
        .accessibilityValue(action.isApplied ? "Done" : "")
        .accessibilityHint(RowCommandGlyph.hint(action))
        .accessibilityIdentifier("detail.\(descriptor.key.rawValue).complete")
    }

    /// The server's breadcrumb (project, parent task) when it sends one, else the project alone.
    @ViewBuilder private var context: some View {
        projectLink
            .contextMenu {
                if let editProject, let perform {
                    Button("Edit \(editProject.label)", systemImage: CubbyIcon.edit.systemName) {
                        perform(editProject)
                    }
                }
            }
    }

    @ViewBuilder private var projectLink: some View {
        let crumbs = RecordBreadcrumb(row: row)
        if !crumbs.links.isEmpty {
            crumbs
        } else if let field = descriptor.field("projectId"),
            let project = EntityFieldValue.reference(in: row.raw, field: field)
        {
            let ref = RecordReference(project)
            RecordReferenceLink(ref: ref, style: .field, showsMark: true) {
                app.navigator.push(ref.route)
            }
            .font(.footnote)
        }
    }
}

// MARK: - Field rows

/// One field as a single row: glyph and label leading, the live value trailing. Tapping edits
/// through the record's quick field; a linked value (the assignee) opens from the row's menu.
private struct TaskChecklistFieldRow: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let field: FieldDescriptor
    let edit: PlacedAction?
    let perform: ((PlacedAction) -> Void)?

    @Environment(AppModel.self) private var app

    private var reference: EntityFieldValue.Reference? {
        EntityFieldValue.reference(in: row.raw, field: field)
    }

    private var option: LabeledOption? {
        EntityFieldValue.option(in: row.raw, field: field, surface: "detail")
    }

    private var symbol: CubbyIcon {
        switch field.key {
        case "due": .calendar
        case "status": option?.glyph ?? .notStarted
        case "assigneeId": .person
        default: .incomplete
        }
    }

    private var value: String? {
        if field.key == "due" { return TaskDueText.short(row.raw, field: field) }
        if let reference {
            return reference.name ?? ReferenceTitleStore.shared.name(for: reference.entity, id: reference.id)
        }
        return EntityFieldValue.text(in: row.raw, field: field, surface: "detail")
            ?? FieldEnvelope.of(row.raw, field: field)?.visibleEmptyLabel(field: field)
    }

    var body: some View {
        let content = HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            Label {
                Text(field.label).foregroundStyle(CubbyTokens.foreground)
            } icon: {
                Image(symbol).foregroundStyle(.secondary)
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Text(value ?? "None")
                    .foregroundStyle(value == nil ? Color.secondary : CubbyTokens.interaction)
                    .multilineTextAlignment(.trailing)
                    .fixedSize(horizontal: false, vertical: true)
                FieldValueStatus(raw: row.raw, field: field)
                if edit != nil {
                    Image(.chevronRight)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
            }
        }
        .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
        .contentShape(Rectangle())
        Group {
            if let edit, let perform {
                Button {
                    perform(edit)
                } label: {
                    content
                }
                .buttonStyle(.plain)
                .accessibilityHint("Edits \(field.label)")
            } else {
                content.accessibilityElement(children: .combine)
            }
        }
        .accessibilityLabel(field.label)
        .accessibilityValue(TaskDueText.spoken(row.raw, field: field) ?? value ?? "None")
        .contextMenu {
            if let edit, let perform {
                Button("Edit \(field.label)", systemImage: CubbyIcon.edit.systemName) { perform(edit) }
            }
            if let reference { RecordReferenceMenuItems(ref: RecordReference(reference)) }
        }
        .modifier(OpenReferenceAction(reference: reference) { app.navigator.push($0.route) })
        .accessibilityIdentifier("detail.\(descriptor.key.rawValue).checklist.\(field.key)")
    }
}

/// VoiceOver reaches the linked record behind an assignment without leaving the edit tap.
private struct OpenReferenceAction: ViewModifier {
    let reference: EntityFieldValue.Reference?
    let open: (RecordReference) -> Void

    func body(content: Content) -> some View {
        if let reference {
            let ref = RecordReference(reference)
            content.accessibilityAction(named: Text("Open \(reference.name ?? "linked record")")) {
                open(ref)
            }
        } else {
            content
        }
    }
}

/// Due as a concise day: "Today, Dec 13", "Dec 20 · in 7d"; spoken in full.
enum TaskDueText {
    private static func days(_ raw: JSONValue, field: FieldDescriptor) -> (start: String?, end: String?) {
        let value = field.surfaceValue(in: raw, surface: "detail")
        let start = value?["start"]?.stringValue ?? raw["dueDate"]?.stringValue
        let end = value?["end"]?.stringValue ?? raw["dueEndDate"]?.stringValue
        return (start, end == start ? nil : end)
    }

    static func short(_ raw: JSONValue, field: FieldDescriptor, now: Date = .now) -> String? {
        let (start, end) = days(raw, field: field)
        guard let start, let day = DatePresentation.plainDate(start, now: now, compact: true) else {
            return EntityFieldValue.text(in: raw, field: field, surface: "detail")
        }
        let near = ["today", "tomorrow", "yesterday"].contains(day.relative)
        var text = near ? "\(day.relative.localizedCapitalized), \(day.absolute)" : day.absolute
        if let end, let last = DatePresentation.plainDate(end, now: now, compact: true) {
            text += " – \(last.absolute)"
        } else if !near {
            text += " · \(day.relative)"
        }
        return text
    }

    static func spoken(_ raw: JSONValue, field: FieldDescriptor, now: Date = .now) -> String? {
        guard field.key == "due" else { return nil }
        let (start, end) = days(raw, field: field)
        guard let start, let day = DatePresentation.plainDate(start, now: now) else { return nil }
        if let end, let last = DatePresentation.plainDate(end, now: now) {
            return "\(day.absolute) to \(last.absolute), \(day.relative)"
        }
        return "\(day.absolute), \(day.relative)"
    }
}

// MARK: - Dependencies

/// The dependency tasks' names and states, read in one batch for Blocked by and Blocking.
@MainActor @Observable
final class TaskDependencyNames {
    private(set) var rows: [String: EntityRow] = [:]
    private(set) var failure: String?
    /// The ids the last successful read answered; nil before the first.
    private(set) var loadedIDs: [String]?

    func load(_ ids: [String], client: CubbyClient) async {
        guard !ids.isEmpty else {
            rows = [:]
            failure = nil
            loadedIDs = []
            return
        }
        do {
            let fetched = try await client.rows(EntityCatalog[.task], ids: ids, fields: ["name", "status"])
            guard !Task.isCancelled else { return }
            rows = Dictionary(fetched.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            failure = nil
            loadedIDs = ids
        } catch  where error.isCancellation {
        } catch {
            failure = error.userMessage
        }
    }

    /// Blocked by then Blocking, in declared order, without repeats.
    static func ids(of row: EntityRow) -> [String] {
        var seen = Set<String>()
        return (codes(row.raw["blockedByIds"]) + codes(row.raw["blockingIds"])).filter {
            seen.insert($0).inserted
        }
    }

    /// A reference list carries bare codes or `{id, name}` items.
    static func codes(_ value: JSONValue?) -> [String] {
        (value?.arrayValue ?? []).compactMap { $0["id"]?.stringValue ?? $0.stringValue }
    }
}

/// Blocked by (edited through its field) and Blocking (the read-only inverse), each task named
/// with its live state in declared order. A failed or partial read says so and retries.
private struct TaskDependencySections: View {
    let row: EntityRow
    let names: TaskDependencyNames
    let edit: PlacedAction?
    let perform: ((PlacedAction) -> Void)?
    let retry: @MainActor () async -> Void

    private var blockedBy: [String] { TaskDependencyNames.codes(row.raw["blockedByIds"]) }
    private var blocking: [String] { TaskDependencyNames.codes(row.raw["blockingIds"]) }

    var body: some View {
        if !blockedBy.isEmpty || edit != nil {
            group(title: "Prerequisites", ids: blockedBy, editable: true)
                .detailContentsAnchor("dependencies")
        }
        if !blocking.isEmpty {
            group(title: "Blocking", ids: blocking, editable: false)
        }
    }

    @ViewBuilder
    private func group(title: String, ids: [String], editable: Bool) -> some View {
        Section {
            ForEach(ids, id: \.self) { id in
                if let task = names.rows[id] { dependencyRow(task) }
            }
            let missing = ids.filter { names.rows[$0] == nil }.count
            if let failure = names.failure {
                InlineLoadFailure(message: failure, retry: retry)
            } else if names.loadedIDs == nil, missing > 0 {
                LoadingIndicator(label: "Loading \(title.lowercased())")
            } else if missing > 0 {
                HStack {
                    Text(missing == 1 ? "1 task is unavailable" : "\(missing) tasks are unavailable")
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Button("Retry") { Task { await retry() } }
                        .buttonStyle(.borderless)
                }
                .frame(minHeight: CubbyTokens.touchTarget)
            }
            if ids.isEmpty {
                Text("No blockers").foregroundStyle(.secondary)
                    .frame(minHeight: CubbyTokens.touchTarget)
            }
        } header: {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Text(title).detailContentsHeader()
                if !ids.isEmpty {
                    let done = ids.compactMap { names.rows[$0] }.filter { status($0)?.value == "done" }.count
                    Text(done > 0 ? "\(done)/\(ids.count) done" : "\(ids.count)")
                        .font(.footnote).foregroundStyle(.primary)
                }
                Spacer(minLength: CubbyTokens.Space.sm)
                if editable, let edit, let perform {
                    Button {
                        perform(edit)
                    } label: {
                        Text("Edit")
                            .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Edit \(title)")
                    .accessibilityIdentifier("detail.task.checklist.blockedBy.edit")
                }
            }
        }
    }

    private func status(_ task: EntityRow) -> LabeledOption? {
        EntityCatalog[.task].field("status").flatMap {
            EntityFieldValue.option(in: task.raw, field: $0, surface: "detail")
        }
    }

    private func dependencyRow(_ task: EntityRow) -> some View {
        let state = status(task)
        let finished = state?.value == "done"
        return NavigationLink(value: Route.entityDetail(.task, id: task.id)) {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Image(finished ? .success : (state?.glyph ?? .incomplete))
                    .foregroundStyle(finished ? Color.secondary : CubbyTokens.interaction)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(task.title)
                        .foregroundStyle(CubbyTokens.foreground)
                        .fixedSize(horizontal: false, vertical: true)
                    if let state, !finished, state.value != "not_started" {
                        Text(state.label).font(.footnote).foregroundStyle(.secondary)
                    }
                }
            }
            .frame(minHeight: CubbyTokens.touchTarget)
        }
        .font(.subheadline)
        .listRowInsets(.vertical, 0)
        .accessibilityElement(children: .combine)
        .accessibilityValue(state?.label ?? "")
        .accessibilityIdentifier("detail.task.checklist.dependency.\(task.id)")
    }
}
