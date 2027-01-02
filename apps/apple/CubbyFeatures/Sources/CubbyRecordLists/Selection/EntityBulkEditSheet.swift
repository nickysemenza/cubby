import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The selected records' current values of one field, read by id through the list projection, and
/// what the pending change does to each. It only describes: the update still sends the whole
/// selection, and the server decides and validates every record.
@MainActor @Observable
final class EntityBulkEditPreview {
    struct Item: Identifiable, Hashable {
        enum Effect: Hashable { case changed, unchanged, notCompared, unknownFallback }

        let id: String
        let title: String
        let from: String
        let to: String
        let effect: Effect
    }

    /// Whether `body` resets `field` to follow its declared source rather than writing an explicit
    /// value or explicit none.
    static func isReset(field: FieldDescriptor, body: [String: JSONValue]) -> Bool {
        guard let resolution = field.resolution, !resolution.reset.isEmpty, !body.isEmpty else {
            return false
        }
        if let none = resolution.none, body == none {
            return false
        }
        for (key, value) in body {
            guard resolution.reset[key] == value else { return false }
        }
        for (key, value) in resolution.reset where body[key] == nil {
            guard value == .null else { return false }
        }
        return true
    }

    /// The field `rows` was read for; another field's values are never compared.
    private(set) var fieldKey: String?
    private(set) var failure: String?
    private(set) var isLoading = false
    private var rows: [String: EntityRow] = [:]
    private var namesByTarget: [EntityKey: RecordSelectionResolver] = [:]

    func names(for target: EntityKey) -> RecordSelectionResolver {
        if let resolver = namesByTarget[target] { return resolver }
        let resolver = RecordSelectionResolver()
        namesByTarget[target] = resolver
        return resolver
    }

    private static let batchSize = 100

    /// Whether the list projection carries the field's own stored value. A nested or
    /// detail-only field has none to compare.
    static func supports(_ field: FieldDescriptor, of descriptor: EntityDescriptor) -> Bool {
        descriptor.key.nativeReadKind == .kernel && descriptor.key.httpActions.contains(.list)
            && field.readKey == field.key && field.readPath == nil && field.collection == nil
    }

    /// Runs inside `.task(id:)`; a superseded read changes nothing.
    func load(_ field: FieldDescriptor?, ids: [String], of descriptor: EntityDescriptor, client: CubbyClient)
        async
    {
        guard !Task.isCancelled else { return }
        failure = nil
        guard let field, Self.supports(field, of: descriptor) else {
            fieldKey = nil
            isLoading = false
            return
        }
        isLoading = true
        do {
            var read: [String: EntityRow] = [:]
            for start in stride(from: 0, to: ids.count, by: Self.batchSize) {
                let batch = Array(ids[start..<min(start + Self.batchSize, ids.count)])
                let found = try await client.rows(
                    descriptor, ids: batch, fields: [descriptor.titleField, field.key])
                guard !Task.isCancelled else { return }
                for row in found { read[row.id] = row }
            }
            guard !Task.isCancelled else { return }
            rows = read
            fieldKey = field.key
        } catch {
            guard !Task.isCancelled else { return }
            Diagnostics.report(error, context: "list.bulkEditPreview")
            fieldKey = nil
            failure = error.userMessage
        }
        isLoading = false
    }

    /// Every record the old and new values link to, so the preview can name them.
    func referenceIDs(_ field: FieldDescriptor, body: [String: JSONValue]) -> [String] {
        guard fieldKey == field.key else { return [] }
        return Self.referenceIDs(field, body: body, rows: rows)
    }

    static func referenceIDs(
        _ field: FieldDescriptor, body: [String: JSONValue], rows: [String: EntityRow]
    ) -> [String] {
        guard let reference = field.reference else { return [] }
        var ids: Set<String> = []
        if reference.multiple {
            ids.formUnion(Self.patch(body[field.key]).compactMap { Self.identity($0.item) })
        } else {
            ids.formUnion([body[field.key]?.stringValue].compactMap(\.self))
            ids.formUnion(
                rows.values.compactMap {
                    FieldEnvelopePresentation.readValue(in: $0.raw, field: field, surface: "list")?
                        .stringValue
                })
            if Self.isReset(field: field, body: body) {
                ids.formUnion(
                    rows.values.compactMap {
                        FieldEnvelope.of($0.raw, field: field)?.resetPreview?.value?.stringValue
                    })
            }
        }
        return ids.filter { !$0.isEmpty }.sorted()
    }

    /// Each selected record in selection order, or nil until this field's values are read.
    func items(
        _ field: FieldDescriptor, body: [String: JSONValue], ids: [String], of descriptor: EntityDescriptor,
        pickedTitles: [String: String]
    ) -> [Item]? {
        guard fieldKey == field.key else { return nil }
        return Self.items(
            field, body: body, ids: ids, of: descriptor, rows: rows, pickedTitles: pickedTitles,
            names: field.reference.flatMap { namesByTarget[$0.entity] } ?? RecordSelectionResolver())
    }

    static func items(
        _ field: FieldDescriptor, body: [String: JSONValue], ids: [String], of descriptor: EntityDescriptor,
        rows: [String: EntityRow], pickedTitles: [String: String],
        names: RecordSelectionResolver = RecordSelectionResolver()
    ) -> [Item] {
        let name = { (id: String) -> String in
            guard let target = field.reference?.entity else { return id }
            if names.rows[id] == nil, let picked = pickedTitles[id] { return picked }
            return names.title(id, descriptor: EntityCatalog[target])
        }
        return ids.map { id in
            guard let row = rows[id] else {
                return Item(
                    id: id, title: "Unavailable \(descriptor.singular.lowercased())",
                    from: "Current value unavailable", to: "", effect: .notCompared)
            }
            let title = row.title == row.id ? "Unnamed \(descriptor.singular.lowercased())" : row.title
            let envelope = FieldEnvelope.of(row.raw, field: field)
            let stored: (value: JSONValue, companions: [String: JSONValue])? =
                envelope.map { $0.storedDraft(field: field) }
                ?? row.raw.recordValue(field.key).map { ($0, [:]) }
            if EntityBulkEditModel.assignment(for: field) == .addRemove {
                return patched(
                    id: id, title: title, field: field, stored: stored?.value, body: body, name: name)
            }
            let from = text(
                FieldEnvelopePresentation.readValue(in: row.raw, field: field, surface: "list"),
                field: field, envelope: envelope, name: name)
            let isReset = Self.isReset(field: field, body: body)
            let to =
                isReset
                ? FieldEnvelopePresentation.resetLabel
                : text(
                    body[field.key], field: field, envelope: nil, name: name)
            guard let stored else {
                return Item(
                    id: id, title: title, from: "Current value unavailable", to: to, effect: .notCompared)
            }
            let same: Bool
            if isReset, case .inherit? = envelope?.assignment {
                same = true
            } else if isReset, case .unsupported? = envelope?.assignment {
                same = false
            } else {
                same = body.allSatisfy { key, next in
                    key == field.key
                        ? Self.same(stored.value, next, field: field) : stored.companions[key] == next
                }
            }
            if isReset {
                return resetItem(
                    id: id, title: title, from: from, same: same, field: field, envelope: envelope,
                    name: name, pickedTitles: pickedTitles, names: names)
            }
            return Item(
                id: id, title: title, from: from, to: !same && from == to ? "New value" : to,
                effect: same ? .unchanged : .changed)
        }
    }

    private static func resetItem(
        id: String, title: String, from: String, same: Bool, field: FieldDescriptor,
        envelope: FieldEnvelope?, name: (String) -> String,
        pickedTitles: [String: String], names: RecordSelectionResolver
    ) -> Item {
        if same {
            return Item(id: id, title: title, from: from, to: from, effect: .unchanged)
        }
        let resetLabel = FieldEnvelopePresentation.resetLabel
        func unknown(_ detail: String) -> Item {
            Item(
                id: id, title: title, from: from, to: "\(resetLabel) · \(detail)",
                effect: .unknownFallback)
        }
        guard let envelope else { return unknown("Fallback unknown") }
        switch envelope.controls {
        case .editable(_, _, .available(.ready(let preview))):
            switch preview {
            case .missing, .unsupported:
                return unknown(FieldEnvelope.label(for: preview, field: field))
            case .live, .cached:
                let source = envelope.resetPreviewSource
                let fallbackText = resetResultText(preview, source: source, field: field, name: name)
                let isStale: Bool = {
                    if case .cached(_, _, .stale) = preview { return true }
                    return false
                }()
                var qualifiers: [String] = []
                if let source {
                    qualifiers.append(
                        "from \(sourceLabel(source, field: field, pickedTitles: pickedTitles, names: names))"
                    )
                }
                if isStale {
                    qualifiers.append(FieldEnvelopePresentation.staleLabel)
                }
                let to =
                    qualifiers.isEmpty
                    ? fallbackText : "\(fallbackText) (\(qualifiers.joined(separator: ", ")))"
                return Item(
                    id: id, title: title, from: from,
                    to: from == to ? "\(resetLabel) (\(to))" : to, effect: .changed)
            }
        case .editable(_, _, .available(.notLoaded)):
            return unknown("Fallback unknown (not loaded)")
        case .editable(_, _, .available(.unsupported(let kind))):
            return unknown("Unsupported preview: \(kind)")
        case .editable(_, _, .unsupported(let kind)), .readonly(.unsupported(let kind)),
            .unsupported(let kind):
            return unknown("Unsupported controls: \(kind)")
        case .editable(_, _, .unavailable), .readonly:
            return unknown("Fallback unknown")
        }
    }

    private static func sourceLabel(
        _ source: FieldEnvelope.Source, field: FieldDescriptor,
        pickedTitles: [String: String], names: RecordSelectionResolver
    ) -> String {
        if let name = source.name?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty {
            return name
        }
        if source.entity == field.reference?.entity {
            if let row = names.rows[source.entityID] {
                let trimmed = row.title.trimmingCharacters(in: .whitespacesAndNewlines)
                if row.title != source.entityID, !trimmed.isEmpty { return row.title }
            } else if let picked = pickedTitles[source.entityID]?
                .trimmingCharacters(in: .whitespacesAndNewlines), !picked.isEmpty
            {
                return picked
            }
        }
        if let entity = source.entity {
            return EntityCatalog[entity].linkedRecordLabel
        }
        return "another record"
    }

    private static func resetResultText(
        _ preview: FieldEnvelope.Result, source: FieldEnvelope.Source?, field: FieldDescriptor,
        name: (String) -> String
    ) -> String {
        guard let value = preview.value else {
            return FieldEnvelope.label(for: preview, field: field)
        }
        if let reference = field.reference, let id = value.stringValue, !id.isEmpty {
            if let source, source.entityID == id, source.entityKind == reference.entity.rawValue,
                let sourceName = source.name, !sourceName.isEmpty
            {
                return sourceName
            }
            return name(id)
        }
        return EntityFieldValue.text(value, field: field) ?? FieldEnvelope.label(for: preview, field: field)
    }

    /// An add/remove patch: only items the record lacks are added and only ones it holds leave.
    private static func patched(
        id: String, title: String, field: FieldDescriptor, stored: JSONValue?, body: [String: JSONValue],
        name: (String) -> String
    ) -> Item {
        let held: [JSONValue]
        switch stored {
        case .array(let items)?: held = items
        case .null?: held = []
        default:
            return Item(
                id: id, title: title, from: "Current value unavailable", to: "", effect: .notCompared)
        }
        func label(_ item: JSONValue) -> String {
            let value = Self.identity(item) ?? ""
            return field.reference == nil ? value : name(value)
        }
        let current = Set(held.compactMap(Self.identity))
        let patch = Self.patch(body[field.key])
        let added = patch.filter { $0.adds && !current.contains(Self.identity($0.item) ?? "") }
        let kept = Set(patch.filter(\.adds).compactMap { Self.identity($0.item) })
        let removed = patch.filter {
            let item = Self.identity($0.item) ?? ""
            return !$0.adds && current.contains(item) && !kept.contains(item)
        }
        let changes = [
            added.isEmpty ? nil : "Adds \(added.map { label($0.item) }.joined(separator: ", "))",
            removed.isEmpty ? nil : "Removes \(removed.map { label($0.item) }.joined(separator: ", "))",
        ].compactMap(\.self)
        return Item(
            id: id, title: title,
            from: held.isEmpty
                ? "None" : "\(ValueFormat.count(held.count)) \(held.count == 1 ? "item" : "items")",
            to: changes.joined(separator: " · "), effect: changes.isEmpty ? .unchanged : .changed)
    }

    /// The `{op, key}` items `EntityBulkEditModel.body` sends for a list.
    private static func patch(_ value: JSONValue?) -> [(adds: Bool, item: JSONValue)] {
        (value?.arrayValue ?? []).compactMap { entry in
            entry["key"].map { (entry["op"]?.stringValue == "add", $0) }
        }
    }

    private static func identity(_ item: JSONValue) -> String? {
        item.stringValue ?? item["id"]?.stringValue
    }

    /// Whether the record already stores `next`, allowing for the wire spelling a kind permits.
    private static func same(_ stored: JSONValue, _ next: JSONValue, field: FieldDescriptor) -> Bool {
        if stored == next { return true }
        switch field.kind {
        case .number:
            guard let left = EntityFieldValue.number(stored), let right = EntityFieldValue.number(next)
            else { return false }
            return left == right
        case .date:
            guard let left = stored.stringValue, let right = next.stringValue else { return false }
            return left.prefix(10) == right.prefix(10)
        case .timestamp:
            guard let left = stored.stringValue.flatMap(DatePresentation.parse),
                let right = next.stringValue.flatMap(DatePresentation.parse)
            else { return false }
            return left == right
        default:
            return false
        }
    }

    private static func text(
        _ value: JSONValue?, field: FieldDescriptor, envelope: FieldEnvelope?, name: (String) -> String
    ) -> String {
        let shown: String?
        if field.reference != nil, let id = value?.stringValue, !id.isEmpty {
            shown = name(id)
        } else {
            shown = EntityFieldValue.text(value, field: field)
        }
        guard let shown else {
            return envelope?.emptyLabel(field: field) ?? field.resolution?.labels?.none ?? "Not set"
        }
        return envelope?.isInherited == true ? "\(shown) (inherited)" : shown
    }
}

/// Bulk edit for a selection, mirroring web's: choose one field, then Set value with the record
/// editor's own control or Clear it; a text list or multi-reference adds and removes items with
/// that same control, and a keyed structured collection opens web's bulk edit. One atomic kernel
/// bulk update carries the change; a refusal shows the raw diagnostic above the preserved choice
/// and the selection is kept. Before that, a preview lists what changes first, with records that
/// already hold the value folded; every selected record is still sent.
struct EntityBulkEditSheet: View {
    @Bindable var model: EntityBulkEditModel
    let onFinished: () -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var pickedTitlesByField: [String: [String: String]] = [:]
    @State private var preview = EntityBulkEditPreview()
    @State private var previewAttempt = 0
    @State private var showsUnchanged = false
    @State private var changedLimit = pageSize
    @State private var unchangedLimit = pageSize

    private static let pageSize = 25

    /// Values are read when the field is chosen, and again after a refused update.
    private struct PreviewKey: Hashable {
        let field: String?
        let failure: String?
        let attempt: Int
    }

    private struct ReferenceRead: Hashable {
        let target: EntityKey
        let ids: [String]
    }

    private var previewItems: [EntityBulkEditPreview.Item]? {
        guard let field = model.field, let body = model.body else { return nil }
        return preview.items(
            field, body: body, ids: model.ids, of: model.descriptor,
            pickedTitles: pickedTitlesByField[field.key, default: [:]])
    }

    private var referenceRead: ReferenceRead? {
        guard let field = model.field, let body = model.body, let target = field.reference?.entity
        else { return nil }
        return ReferenceRead(target: target, ids: preview.referenceIDs(field, body: body))
    }

    private func pickedTitles(for field: FieldDescriptor) -> Binding<[String: String]> {
        Binding(
            get: { pickedTitlesByField[field.key, default: [:]] },
            set: { pickedTitlesByField[field.key] = $0 })
    }

    private var noun: String {
        model.ids.count == 1 ? model.descriptor.singular.lowercased() : model.descriptor.plural.lowercased()
    }

    /// Whether clearing the selected field actually resets it to follow its declared source.
    private var isResetField: Bool {
        guard let field = model.field else { return false }
        return field.resolution.map { !$0.reset.isEmpty && $0.none == nil } ?? false
    }

    /// Whether the currently staged bulk payload is a reset.
    private var isPendingReset: Bool {
        guard let field = model.field, let body = model.body else { return false }
        return EntityBulkEditPreview.isReset(field: field, body: body)
    }

    /// What Update will do with the chosen field; nil until a field this sheet can write is chosen.
    private var pendingOutcome: ActionOutcome? {
        switch model.assignment {
        case .value?:
            isPendingReset || model.mode != .clear ? .change : .remove
        case .addRemove?:
            .change
        case .web?, nil:
            nil
        }
    }

    var body: some View {
        let items = previewItems
        let referenceRead = referenceRead
        NavigationStack {
            Form {
                if let failure = model.failure {
                    Section {
                        ActionFailureNotice(title: "Couldn't update", message: failure, canRetry: false)
                    }
                }
                Section {
                    Picker("Field", selection: $model.fieldKey) {
                        Text("Choose…").tag(String?.none)
                        ForEach(model.fields, id: \.key) { field in
                            Label(field.label, icon: field.icon).tag(Optional(field.key))
                        }
                    }
                    .labelStyle(.titleAndIcon)
                    .accessibilityIdentifier("bulkEdit.field")
                    if model.canClear {
                        ChoiceStrip(
                            "Change", selection: $model.mode,
                            options: [
                                (EntityBulkEditModel.Mode.set, "Set value"),
                                (
                                    .clear,
                                    isResetField
                                        ? FieldEnvelopePresentation.resetLabel
                                        : model.field?.resolution?.labels?.none ?? "Clear"
                                ),
                            ], showsTitle: true
                        )
                        .accessibilityIdentifier("bulkEdit.mode")
                    }
                } footer: {
                    if let outcome = pendingOutcome {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            ActionChip(
                                outcome: outcome,
                                text:
                                    isPendingReset
                                    ? "Resets \(model.field?.label.lowercased() ?? "the field") on \(scope(items)) \(noun)"
                                    : outcome == .remove
                                        ? "Clears \(model.field?.label.lowercased() ?? "the field") on \(scope(items)) \(noun)"
                                        : "Changes \(scope(items)) \(noun)"
                            )
                            Text(
                                isPendingReset
                                    ? "Removes saved overrides so Cubby decides each \(model.descriptor.singular.lowercased()). All together: if any can't take the value, none change."
                                    : "All together: if any can't take the value, none change."
                            )
                        }
                    } else {
                        Text(
                            "Changes \(ValueFormat.count(model.ids.count)) \(noun) together. If any can't take the value, none change."
                        )
                    }
                }
                if let field = model.field {
                    switch model.assignment {
                    case .value?:
                        if model.mode == .set {
                            Section {
                                EntityFieldControl(
                                    field: field, model: model.draft, pickedTitles: pickedTitles(for: field)
                                )
                                .id(field.key)
                            }
                        }
                    case .addRemove?:
                        Section {
                            EntityFieldControl(
                                field: field, model: model.draft, pickedTitles: pickedTitles(for: field)
                            )
                            .id(field.key)
                        } header: {
                            // Referenced records are linked; text items are new values.
                            ActionChip(outcome: field.reference == nil ? .create : .link, text: "Add")
                        }
                        .accessibilityIdentifier("bulkEdit.add")
                        Section {
                            EntityFieldControl(
                                field: field, model: model.removeDraft, pickedTitles: pickedTitles(for: field)
                            )
                            .id(field.key)
                        } header: {
                            ActionChip(outcome: .remove, text: "Remove")
                        } footer: {
                            Text("Each record keeps its other \(field.label.lowercased()).")
                        }
                        .accessibilityIdentifier("bulkEdit.remove")
                    case .web?:
                        Section {
                            OpenOnWebButton(
                                target: .route(path: "/\(model.descriptor.basePath)"),
                                label: "Bulk edit on web")
                        } footer: {
                            Text(
                                "\(field.label) entries are added and removed one by one in web's bulk edit.")
                        }
                        .accessibilityIdentifier("bulkEdit.web")
                    case nil:
                        EmptyView()
                    }
                }
                if let field = model.field, let body = model.body {
                    previewSection(field, body: body, items: items)
                }
                if let validation = model.validation {
                    Section {
                        Text(validation)
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.destructive)
                    }
                }
            }
            .formStyle(.grouped)
            .keyboardDismissBar()
            .navigationTitle("Bulk edit")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .keyboardShortcut(.cancelAction)
                        .disabled(model.isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Update \(ValueFormat.count(model.ids.count))") {
                        Task {
                            if await model.save() != nil {
                                onFinished()
                                dismiss()
                            }
                        }
                    }
                    .disabled(!model.canSave)
                    .accessibilityIdentifier("bulkEdit.save")
                }
            }
            .interactiveDismissDisabled(model.isSaving)
            .task(
                id: PreviewKey(field: model.fieldKey, failure: model.failure, attempt: previewAttempt)
            ) {
                guard !Task.isCancelled else { return }
                changedLimit = Self.pageSize
                unchangedLimit = Self.pageSize
                await preview.load(
                    model.field, ids: model.ids, of: model.descriptor, client: appModel.client)
            }
            .task(id: referenceRead) {
                guard let referenceRead, !Task.isCancelled else { return }
                await preview.names(for: referenceRead.target).resolve(
                    referenceRead.ids, descriptor: EntityCatalog[referenceRead.target],
                    client: appModel.client)
            }
        }
        #if os(macOS)
            .frame(minWidth: 420, idealWidth: 520, minHeight: 320, idealHeight: 560)
        #endif
    }

    /// "9 of 12" once every record's current value is known, else the whole selection.
    private func scope(_ items: [EntityBulkEditPreview.Item]?) -> String {
        let total = ValueFormat.count(model.ids.count)
        guard let items,
            !items.contains(where: { $0.effect == .notCompared || $0.effect == .unknownFallback })
        else { return total }
        let changed = items.count { $0.effect == .changed }
        return changed == items.count ? total : "\(ValueFormat.count(changed)) of \(total)"
    }

    @ViewBuilder
    private func previewSection(
        _ field: FieldDescriptor, body: [String: JSONValue], items: [EntityBulkEditPreview.Item]?
    ) -> some View {
        Section {
            if !EntityBulkEditPreview.supports(field, of: model.descriptor) {
                Text("Current \(field.label.lowercased()) values can't be compared here.")
                    .foregroundStyle(.secondary)
            } else if let failure = preview.failure {
                InlineLoadFailure(message: failure, isRetrying: preview.isLoading) { previewAttempt += 1 }
            } else if let items {
                let isReset = EntityBulkEditPreview.isReset(field: field, body: body)
                let changed =
                    items.filter { $0.effect == .notCompared || $0.effect == .unknownFallback }
                    + items.filter { $0.effect == .changed }
                let unchanged = items.filter { $0.effect == .unchanged }
                let unknownFallbacks = items.count { $0.effect == .unknownFallback }
                if unknownFallbacks > 0 {
                    Label(
                        unknownFallbacks == changed.count
                            ? "Fallback values aren't loaded here. Each reset removes the saved override and lets Cubby re-resolve it."
                            : "\(ValueFormat.count(unknownFallbacks)) \(unknownFallbacks == 1 ? "fallback isn't" : "fallbacks aren't") loaded here. Ready previews show the server's value; others re-resolve after update.",
                        icon: .warning
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .accessibilityIdentifier("bulkEdit.preview.resetNotice")
                }
                if changed.isEmpty {
                    Text(
                        isReset
                            ? "Nothing changes. Every selected record already follows its source."
                            : "Nothing changes. Every selected record already has this."
                    )
                    .foregroundStyle(.secondary)
                }
                previewRows(changed, limit: $changedLimit)
                if !unchanged.isEmpty {
                    DisclosureGroup(isExpanded: $showsUnchanged) {
                        previewRows(unchanged, limit: $unchangedLimit)
                    } label: {
                        Text("Unchanged (\(ValueFormat.count(unchanged.count)))")
                            .monospacedDigit()
                            .foregroundStyle(.secondary)
                    }
                    .accessibilityIdentifier("bulkEdit.preview.unchanged")
                }
            } else {
                LoadingIndicator(label: "Reading current values")
            }
        } header: {
            Text("Preview")
        } footer: {
            Text("The server checks every selected record when you update.")
        }
        .accessibilityIdentifier("bulkEdit.preview")
    }

    @ViewBuilder
    private func previewRows(_ items: [EntityBulkEditPreview.Item], limit: Binding<Int>) -> some View {
        ForEach(items.prefix(limit.wrappedValue)) { previewRow($0) }
        if items.count > limit.wrappedValue {
            Button("Show \(ValueFormat.count(min(100, items.count - limit.wrappedValue))) more") {
                limit.wrappedValue += 100
            }
        }
    }

    private func previewRow(_ item: EntityBulkEditPreview.Item) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(item.title)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(item.effect == .unchanged ? Color.secondary : CubbyTokens.foreground)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
            Group {
                switch item.effect {
                case .unchanged:
                    Text(item.from)
                case .changed:
                    Text("\(item.from) → \(Text(item.to).foregroundStyle(CubbyTokens.foreground))")
                case .notCompared:
                    Label(
                        item.to.isEmpty ? item.from : "\(item.from) → \(item.to), not compared",
                        icon: .warning)
                case .unknownFallback:
                    Label("\(item.from) → \(item.to)", icon: .warning)
                }
            }
            .font(.caption)
            .monospacedDigit()
            .foregroundStyle(.secondary)
            .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(item.title)
        .accessibilityValue(spoken(item))
    }

    private func spoken(_ item: EntityBulkEditPreview.Item) -> String {
        switch item.effect {
        case .unchanged: "Unchanged, \(item.from)"
        case .changed, .unknownFallback: "Changes from \(item.from) to \(item.to)"
        case .notCompared:
            item.to.isEmpty
                ? "\(item.from), not compared"
                : "\(item.from) to \(item.to), not compared"
        }
    }
}
