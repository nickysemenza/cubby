import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// The one editor for every structured field (`externalIds`, `unitMappings`, `labelNutrition`,
/// `sourceAliases`, `sourceRefs`): it draws the field's declared `ValueSchema`,
/// recursively, into `GenericEntityEditModel.draft`. There is no per-entity or per-field view;
/// validation stays on the server and its issues arrive at `model.nestedError` by position.
///
/// Every input is its own Form row: the editor emits sibling rows rather than one stacked cell,
/// because keyboard avoidance scrolls a whole row into view, and a tall cell left a lower input
/// (an external ID's id under its source) behind the keyboard. Keep composites flat — no VStack.
struct StructuredValueControl: View {
    let field: FieldDescriptor
    let schema: ValueSchema
    @Bindable var model: GenericEntityEditModel
    /// Titles of records the value references, so a row names a record rather than its code.
    @Binding var pickedTitles: [String: String]

    var body: some View {
        if field.collection?.primary != nil {
            AttributeLabel(field.label, icon: field.icon).font(.cubbyLabel).foregroundStyle(.secondary)
            CollectionValueControl(field: field, schema: schema, model: model, pickedTitles: $pickedTitles)
        } else {
            StructuredSchemaView(
                context: StructuredEditorContext(field: field, model: model, pickedTitles: $pickedTitles),
                schema: schema,
                title: model.isRequired(field) ? "\(field.label) *" : field.label,
                path: []
            )
        }
    }
}

private struct CollectionValueControl: View {
    let field: FieldDescriptor
    let schema: ValueSchema
    @Bindable var model: GenericEntityEditModel
    @Binding var pickedTitles: [String: String]

    private var context: StructuredEditorContext {
        StructuredEditorContext(field: field, model: model, pickedTitles: $pickedTitles)
    }

    var body: some View {
        if let collection = field.collection, let state = CollectionEdit.decode(model.draft[field.key]),
            case .array(let item) = schema.node, case .object(let fields) = item.node
        {
            ForEach(
                state.rows.stableKeyed { row in
                    row.baseline.map { summary($0, collection: collection) } ?? "new"
                }
            ) { entry in
                let index = entry.position
                let row = entry.value
                let path = ["collectionEdit", "rows", String(index), "value"]
                let noun = "\(field.label) \(index + 1)"
                if index > 0 { Separator() }
                if let baseline = row.baseline {
                    Text(
                        "\(row.value == nil ? "Remove" : row.replacing ? "Replace" : "Saved"): \(summary(baseline, collection: collection))"
                    )
                    .font(.caption).textSelection(.enabled)
                }
                if let value = row.value {
                    if row.baseline == nil || row.replacing {
                        ForEach(
                            fields.filter { $0.schema.isEdited && $0.key != collection.primary?.key },
                            id: \.key
                        ) { child in
                            StructuredSchemaView(
                                context: context, schema: child.schema, title: child.label,
                                path: path + [child.key])
                        }
                        if row.baseline != nil {
                            Text("With: \(summary(value, collection: collection))").font(.caption)
                                .textSelection(.enabled)
                        }
                    }
                    if row.baseline != nil && !row.replacing {
                        Button("Replace \(noun)") { change(state) { $0.rows[index].replacing = true } }
                            .accessibilityIdentifier(context.identifier([String(index), "replace"]))
                    }
                    if let primary = collection.primary {
                        Text(
                            row.primaryIntent
                                ? "Make primary on Save"
                                : row.baseline?[primary.key]?.boolValue == true
                                    ? "Primary"
                                    : row.baseline == nil ? "Add preserves the saved primary" : "Secondary"
                        )
                        .font(.caption).foregroundStyle(.secondary)
                        Button("Make \(noun) primary") {
                            change(state) { next in
                                for otherIndex in next.rows.indices {
                                    if let other = next.rows[otherIndex].value,
                                        primary.scope.allSatisfy({ other[$0] == value[$0] })
                                    {
                                        next.rows[otherIndex].primaryIntent = otherIndex == index
                                    }
                                }
                            }
                        }
                        .disabled(row.primaryIntent)
                        .accessibilityIdentifier(context.identifier([String(index), "primary"]))
                    }
                    Button("Remove \(noun)", role: .destructive) {
                        change(state) { $0.rows[index].value = nil }
                    }
                    .accessibilityIdentifier(context.identifier([String(index), "remove"]))
                } else {
                    Text(
                        "Removal will be applied on Save. If this is primary, the saved result selects a survivor."
                    )
                    .font(.caption).foregroundStyle(.secondary)
                }
            }
            Button("Add \(StructuredValue.rowNoun(field.label))", systemImage: CubbyIcon.add.systemName) {
                var blank = StructuredValue.blank(item, populated: true).objectValue ?? [:]
                if field.controlRenderer == .externalIds { blank["kind"] = "" }
                change(state) { $0.rows.append(CollectionEdit.Row(baseline: nil, value: blank)) }
            }
            .accessibilityIdentifier(context.identifier(["add"]))
        } else {
            Text("Load the saved \(StructuredValue.inSentence(field.label)) before editing them.")
                .foregroundStyle(.secondary)
        }
    }

    private func summary(_ row: [String: JSONValue], collection: FieldCollection) -> String {
        if field.controlRenderer == .externalIds,
            let presentation = IdentifierPresentation(.object(row))
        {
            return presentation.text
        }
        return collection.key.compactMap { row[$0]?.stringValue }.joined(separator: " · ")
    }

    private func change(_ state: CollectionEdit, _ update: (inout CollectionEdit) -> Void) {
        var next = state
        update(&next)
        model.draft[field.key] = next.json
        model.markEdited(field.key)
    }
}

/// Where the editor reads and writes: one field's draft value, addressed by path.
struct StructuredEditorContext {
    let field: FieldDescriptor
    let model: GenericEntityEditModel
    let pickedTitles: Binding<[String: String]>

    /// A referenced record's resolved name, once a reference row or picker has named it.
    func title(_ reference: StructuredValue.RowReference) -> String? {
        pickedTitles.wrappedValue[reference.id]
    }

    func value(_ path: [String]) -> JSONValue {
        StructuredValue.value(at: path, in: model.draft[field.key] ?? .null)
    }

    func set(_ path: [String], _ new: JSONValue) {
        model.draft[field.key] = StructuredValue.setting(
            new, at: path[...], in: model.draft[field.key] ?? .null)
        model.markEdited(field.key)
    }

    func error(_ path: [String]) -> String? { model.nestedError(field.key, path: path) }

    func identifier(_ path: [String]) -> String {
        (["editor", model.descriptor.key.rawValue, field.key] + path).joined(separator: ".")
    }
}

private struct StructuredSchemaView: View {
    let context: StructuredEditorContext
    let schema: ValueSchema
    let title: String
    let path: [String]

    private var value: JSONValue { context.value(path) }
    private var icon: CubbyIcon? { path.isEmpty ? context.field.icon : nil }
    @ViewBuilder private var attributeTitle: some View {
        if let icon {
            AttributeLabel(title, icon: icon)
        } else {
            Text(title)
        }
    }
    @State private var showsUpper = false

    var body: some View {
        if let notice = schema.notice {
            Text(notice).font(.caption).foregroundStyle(.secondary)
        }
        // A variant's own picker offers None, so it is never added or removed as a whole.
        if schema.nullable && schema.isComposite && !schema.isVariant {
            nullableComposite
        } else {
            content
        }
        ForEach(errors, id: \.self) { message in
            Text(message)
                .font(.caption)
                .foregroundStyle(CubbyTokens.destructive)
                .accessibilityLabel("\(title) error: \(message)")
        }
    }

    /// An amount draws two controls on one path, so it also shows its parts' messages.
    private var errors: [String] {
        var paths = [path]
        if case .amount = schema.node { paths += [path + ["value"], path + ["unit"], path + ["upperValue"]] }
        // An unchosen required variant is refused at its tag.
        if case .variant(let discriminator, _) = schema.node { paths.append(path + [discriminator]) }
        return paths.compactMap(context.error)
    }

    @ViewBuilder
    private var nullableComposite: some View {
        if value == .null {
            Button {
                context.set(path, StructuredValue.blank(schema, populated: true))
            } label: {
                AttributeLabel("Add \(addNoun)", icon: icon ?? .add)
            }
            .accessibilityIdentifier(context.identifier(path + ["add"]))
        } else {
            content
            Button("Remove \(addNoun)", systemImage: CubbyIcon.excluded.systemName) {
                context.set(path, .null)
            }
            .foregroundStyle(CubbyTokens.destructive)
            .accessibilityIdentifier(context.identifier(path + ["remove"]))
        }
    }

    private var addNoun: String {
        (title.isEmpty ? "value" : title.replacingOccurrences(of: " *", with: "")).lowercased()
    }

    @ViewBuilder
    private var content: some View {
        switch schema.node {
        case .text(let format): textRow(format: format)
        case .number(let integer): numberRow(integer: integer)
        case .boolean:
            Toggle(
                isOn: Binding(
                    get: { value.boolValue ?? false }, set: { context.set(path, .bool($0)) })
            ) {
                attributeTitle
            }
        case .enum(let options): enumRow(options)
        case .amount(let upper): amountRow(upper: upper)
        case .constant: EmptyView()
        case .object(let fields): fieldRows(fields)
        case .array(let item): arrayRows(item)
        case .map(let keys, let item): mapRows(keys, item)
        case .reference(let entity):
            StructuredReferenceRow(
                context: context, entity: entity, title: title, path: path,
                clearable: schema.nullable || !title.hasSuffix(" *"))
        case .variant(let discriminator, let cases): variantRows(discriminator, cases)
        }
    }

    // MARK: - Scalars

    private func textRow(format: String?) -> some View {
        LabeledContent {
            TextField(
                title,
                text: Binding(
                    get: { value.stringValue ?? "" },
                    set: { context.set(path, .string($0)) }),
                prompt: Text(format == "date" ? "YYYY-MM-DD" : "None")
            )
            .multilineTextAlignment(.trailing)
            .labelsHidden()
            // A structured value's text is mostly a key or code (a source, an alias, an external
            // id); autocorrect rewrote "synthetic-shop" to "synthetic-shoptalk" as it was typed.
            .autocorrectionDisabled()
            #if os(iOS)
                .textInputAutocapitalization(.never)
                .keyboardType(format == "uri" ? .URL : format == "email" ? .emailAddress : .default)
            #endif
        } label: {
            attributeTitle
        }
        .accessibilityIdentifier(context.identifier(path))
    }

    /// The field's own label names the input for VoiceOver; the visible label is the row's, so
    /// Mac never draws a second caption beside it. An empty number is null, so it never prompts 0.
    private func numberRow(integer: Bool) -> some View {
        LabeledContent {
            TextField(
                title,
                value: Binding(
                    get: { value.doubleValue },
                    set: { context.set(path, $0.map(JSONValue.number) ?? .null) }),
                format: .number,
                prompt: Text(schema.nullable ? "None" : "Required")
            )
            .multilineTextAlignment(.trailing)
            .labelsHidden()
            #if os(iOS)
                .keyboardType(integer ? .numberPad : .decimalPad)
            #endif
        } label: {
            attributeTitle
        }
        .accessibilityIdentifier(context.identifier(path))
    }

    private func enumRow(_ options: [LabeledOption]) -> some View {
        Picker(
            selection: Binding(
                get: { value.stringValue ?? "" },
                set: { context.set(path, $0.isEmpty ? .null : .string($0)) })
        ) {
            if schema.nullable || value == .null || value.stringValue == "" {
                Text("Choose \(title.lowercased())").tag("")
            }
            ForEach(options, id: \.value) { option in
                Text(
                    context.field.controlRenderer == .externalIds && path.last == "kind"
                        ? IdentifierKind(rawValue: option.value)?.label ?? option.label : option.label
                ).tag(option.value)
            }
        } label: {
            attributeTitle
        }
        .accessibilityIdentifier(context.identifier(path))
    }

    @ViewBuilder
    private func amountRow(upper: Bool) -> some View {
        if !title.isEmpty {
            attributeTitle.font(.cubbyLabel.weight(.semibold))
        }
        scalarAmountField(label: "Amount", key: "value", prompt: "Required")
        if upper && (showsUpper || context.value(path + ["upperValue"]) != .null) {
            scalarAmountField(label: "Upper amount", key: "upperValue", prompt: "Optional")
        } else if upper {
            // A range end is optional and rarely used; it stays one tap away instead of an
            // empty row under every amount. A saved upper value always shows.
            Button("Add upper amount", systemImage: CubbyIcon.add.systemName) { showsUpper = true }
                .buttonStyle(.borderless)
                .accessibilityIdentifier(context.identifier(path + ["upperValue", "add"]))
        }
        LabeledContent("Unit") {
            TextField(
                "Unit",
                text: Binding(
                    get: { context.value(path + ["unit"]).stringValue ?? "" },
                    set: { context.set(path + ["unit"], .string($0)) }),
                prompt: Text("unit")
            )
            .multilineTextAlignment(.trailing)
            .labelsHidden()
            .textFieldStyle(.roundedBorder)
            .autocorrectionDisabled()
            .accessibilityIdentifier(context.identifier(path + ["unit"]))
            #if os(iOS)
                .textInputAutocapitalization(.never)
            #endif
        }
    }

    private func scalarAmountField(label: String, key: String, prompt: String) -> some View {
        LabeledContent(label) {
            TextField(
                label,
                value: Binding(
                    get: { context.value(path + [key]).doubleValue },
                    set: { context.set(path + [key], $0.map(JSONValue.number) ?? .null) }),
                format: .number,
                prompt: Text(prompt)
            )
            .multilineTextAlignment(.trailing)
            .labelsHidden()
            .textFieldStyle(.roundedBorder)
            .accessibilityIdentifier(context.identifier(path + [key]))
            #if os(iOS)
                .keyboardType(.decimalPad)
            #endif
        }
    }

    // MARK: - Composites

    @ViewBuilder
    private func fieldRows(_ fields: [ValueSchema.Field]) -> some View {
        if !title.isEmpty {
            attributeTitle.font(.cubbyLabel).foregroundStyle(.secondary)
        }
        childRows(fields)
    }

    private func childRows(_ fields: [ValueSchema.Field]) -> some View {
        ForEach(fields.filter(\.schema.isEdited), id: \.key) { child in
            StructuredSchemaView(
                context: context, schema: child.schema,
                title: child.required ? "\(child.label) *" : child.label,
                path: path + [child.key])
        }
    }

    /// A variant is a case picker (titled by the value's own label) followed by the chosen
    /// case's inputs. Choosing another case starts that case over; a create-only variant is
    /// locked once the record exists.
    @ViewBuilder
    private func variantRows(_ discriminator: String, _ cases: [ValueSchema.Case]) -> some View {
        let tag = value[discriminator]?.stringValue
        let selected = cases.first { $0.value == tag }
        let label = title.isEmpty ? discriminator : title
        Picker(
            selection: Binding(
                get: { selected?.value ?? "" },
                set: { chosen in
                    guard chosen != selected?.value else { return }
                    guard let next = cases.first(where: { $0.value == chosen }) else {
                        context.set(path, .null)
                        return
                    }
                    context.set(path, StructuredValue.blankCase(discriminator: discriminator, next))
                })
        ) {
            if selected == nil || schema.nullable {
                Text(selected == nil ? "Choose \(addNoun)" : "None").tag("")
            }
            ForEach(cases, id: \.value) { option in
                Text(option.label).tag(option.value)
            }
        } label: {
            if let icon {
                AttributeLabel(label, icon: icon)
            } else {
                Text(label)
            }
        }
        .disabled(schema.createOnly == true && !context.model.isCreate)
        .accessibilityIdentifier(context.identifier(path + [discriminator]))
        if let selected {
            childRows(selected.fields)
        }
    }

    /// A composite item is a heading row, one row per input, and its own Remove row; a scalar
    /// item keeps its Remove beside the one input. The heading is the row's own content (a
    /// line's ingredient name, a conversion's `1 cup = 120 g`), else its number.
    @ViewBuilder
    private func arrayRows(_ item: ValueSchema) -> some View {
        StructuredArrayRows(
            context: context, item: item, title: title, path: path,
            items: value.arrayValue ?? [], attributeTitle: attributeTitle
        )
    }

    private func removeButton(
        label: String, identifier: [String], iconOnly: Bool = false, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Label(label, icon: .remove)
                .frame(
                    minWidth: iconOnly ? CubbyTokens.hitTarget : nil,
                    minHeight: CubbyTokens.hitTarget
                )
                .contentShape(Rectangle())
        }
        .foregroundStyle(CubbyTokens.destructive)
        .buttonStyle(.borderless)
        .accessibilityIdentifier(context.identifier(identifier))
    }

    @ViewBuilder
    private func mapRows(_ keys: [LabeledOption], _ item: ValueSchema) -> some View {
        let entries = value.objectValue ?? [:]
        let present = keys.filter { entries[$0.value] != nil }
        let absent = keys.filter { entries[$0.value] == nil }
        attributeTitle.font(.cubbyLabel).foregroundStyle(.secondary)
        ForEach(present, id: \.value) { option in
            let remove = removeButton(
                label: "Remove \(option.label)", identifier: path + [option.value, "remove"],
                iconOnly: !item.isComposite
            ) {
                var next = entries
                next.removeValue(forKey: option.value)
                context.set(path, .object(next))
            }
            if item.isComposite {
                StructuredSchemaView(
                    context: context, schema: item, title: option.label, path: path + [option.value])
                remove.labelStyle(.titleAndIcon)
            } else {
                HStack {
                    StructuredSchemaView(
                        context: context, schema: item, title: option.label, path: path + [option.value])
                    remove.labelStyle(.iconOnly)
                }
            }
        }
        if !absent.isEmpty {
            Menu {
                ForEach(absent, id: \.value) { option in
                    Button(option.label) {
                        var next = entries
                        next[option.value] = StructuredValue.blank(item, populated: true)
                        context.set(path, .object(next))
                    }
                }
            } label: {
                Label("Add", icon: .add)
            }
            .accessibilityIdentifier(context.identifier(path + ["add"]))
        }
    }

}

extension ValueSchema {
    /// An object, list or other value drawn as a titled group rather than one row.
    fileprivate var isComposite: Bool {
        switch node {
        case .object, .array, .map, .variant, .amount: true
        default: false
        }
    }

    fileprivate var isVariant: Bool {
        if case .variant = node { return true }
        return false
    }
}

/// A reference inside a structured value (a recipe line's ingredient): the record's name, never
/// its code, tapped to choose another from the target's own picker, and cleared where the value
/// may be empty. Its resolved name is shared through `pickedTitles`, so the row's heading can
/// name the record too.
private struct StructuredReferenceRow: View {
    let context: StructuredEditorContext
    let entity: EntityKey
    let title: String
    let path: [String]
    let clearable: Bool
    @State private var picking = false
    @State private var resolution = RecordSelectionResolver()
    @Environment(AppModel.self) private var appModel

    private var id: String? {
        guard let id = context.value(path).stringValue, !id.isEmpty else { return nil }
        return id
    }

    private var descriptor: EntityDescriptor { EntityCatalog[entity] }

    var body: some View {
        HStack {
            Button {
                picking = true
            } label: {
                LabeledContent {
                    if let id {
                        RecordSelectionIdentity(id: id, descriptor: descriptor, resolver: resolution)
                            .foregroundStyle(CubbyTokens.foreground)
                    } else {
                        Text("None").foregroundStyle(.secondary)
                    }
                } label: {
                    if path.isEmpty {
                        AttributeLabel(title, icon: context.field.icon)
                    } else {
                        Text(title)
                    }
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier(context.identifier(path))
            if id != nil && clearable {
                let name = title.replacingOccurrences(of: " *", with: "")
                Button("Clear \(name)", systemImage: CubbyIcon.clear.systemName) {
                    context.set(path, .null)
                }
                .labelStyle(.iconOnly)
                .foregroundStyle(.secondary)
                .buttonStyle(.borderless)
                .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                .accessibilityIdentifier(context.identifier(path + ["clear"]))
            }
        }
        .task(id: id) { await resolve() }
        .sheet(isPresented: $picking) {
            EntityPickerSheet(target: entity, selected: [id].compactMap { $0 }) { picks in
                guard let pick = picks.first else { return }
                context.set(path, .string(pick.id))
                context.pickedTitles.wrappedValue[pick.id] = pick.title
            }
        }
    }

    private func resolve() async {
        guard let id else { return }
        await resolution.resolve([id], descriptor: descriptor, client: appModel.client)
        guard !Task.isCancelled, resolution.rows[id] != nil else { return }
        context.pickedTitles.wrappedValue[id] = resolution.title(id, descriptor: descriptor)
    }
}

private struct StructuredArrayRows<Header: View>: View {
    let context: StructuredEditorContext
    let item: ValueSchema
    let title: String
    let path: [String]
    let items: [JSONValue]
    let attributeTitle: Header

    @State private var rowIDs: [UUID] = []

    private var rowTitle: String { title.replacingOccurrences(of: " *", with: "") }

    private var keyedItems: [(id: UUID, index: Int, value: JSONValue)] {
        items.enumerated().map { index, value in
            let id = rowIDs.indices.contains(index) ? rowIDs[index] : UUID()
            return (id: id, index: index, value: value)
        }
    }

    var body: some View {
        attributeTitle.font(.cubbyLabel).foregroundStyle(.secondary)
        ForEach(keyedItems, id: \.id) { entry in
            let index = entry.index
            let itemTitle = "\(rowTitle) \(index + 1)"
            if index > 0 { Separator() }
            let remove = Button {
                var next = items
                next.remove(at: index)
                if rowIDs.indices.contains(index) { rowIDs.remove(at: index) }
                context.set(path, .array(next))
            } label: {
                Label("Remove \(itemTitle)", icon: .remove)
                    .frame(
                        minWidth: item.isComposite ? nil : CubbyTokens.hitTarget,
                        minHeight: CubbyTokens.hitTarget
                    )
                    .contentShape(Rectangle())
            }
            .foregroundStyle(CubbyTokens.destructive)
            .buttonStyle(.borderless)
            .accessibilityIdentifier(context.identifier(path + [String(index), "remove"]))

            if item.isComposite {
                if let heading = StructuredValue.rowTitle(
                    entry.value, schema: item, referenceTitle: context.title)
                {
                    Text(heading).font(.cubbyLabel.weight(.semibold)).lineLimit(2)
                } else if items.count > 1 {
                    Text(itemTitle).font(.cubbyLabel.weight(.semibold))
                }
                StructuredSchemaView(
                    context: context, schema: item, title: "", path: path + [String(index)])
                remove.labelStyle(.titleAndIcon)
            } else {
                HStack {
                    StructuredSchemaView(
                        context: context, schema: item, title: itemTitle, path: path + [String(index)])
                    remove.labelStyle(.iconOnly)
                }
            }
        }
        Button("Add \(rowTitle.lowercased())", systemImage: CubbyIcon.add.systemName) {
            syncRowIDs(count: items.count)
            rowIDs.append(UUID())
            context.set(path, .array(items + [StructuredValue.blank(item, populated: true)]))
        }
        .accessibilityIdentifier(context.identifier(path + ["add"]))
        .onAppear { syncRowIDs(count: items.count) }
        .onChange(of: items.count) { _, newCount in syncRowIDs(count: newCount) }
    }

    private func syncRowIDs(count: Int) {
        if rowIDs.count < count {
            rowIDs.append(contentsOf: (0..<(count - rowIDs.count)).map { _ in UUID() })
        } else if rowIDs.count > count {
            rowIDs.removeLast(rowIDs.count - count)
        }
    }
}
