import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

#if os(macOS)
    import AppKit
#endif

/// One editor control for one catalog field, chosen by `controlKind` × `kind`. Errors from the last save render as the row's footer.
package struct EntityFieldControl: View {
    package let field: FieldDescriptor
    @Bindable package var model: GenericEntityEditModel
    /// Titles of picked references, so a row shows a name rather than a shortcode.
    @Binding package var pickedTitles: [String: String]
    @Environment(\.dynamicTypeSize) private var textSize
    enum Placement { case standalone, form, sources }
    private let stackedNumber: Bool
    private var placement: Placement = .standalone
    @State private var picking = false
    @State private var newToken = ""
    @State private var explaining: InspectionTrail?
    @State private var editingRange = false
    @State private var selectionResolution = RecordSelectionResolver()
    @Environment(AppModel.self) private var appModel

    package init(
        field: FieldDescriptor,
        model: GenericEntityEditModel,
        pickedTitles: Binding<[String: String]>,
        expandRange: Bool = false,
        stackedNumber: Bool = false
    ) {
        self.field = field
        self.model = model
        self._pickedTitles = pickedTitles
        self.stackedNumber = stackedNumber
        self._editingRange = State(initialValue: expandRange)
    }

    func placed(_ placement: Placement) -> Self {
        var copy = self
        copy.placement = placement
        return copy
    }

    private var key: String { field.key }
    private var value: JSONValue { model.draft[key] ?? .null }
    private var pickerScope: EntityPickerScope? {
        EntityReferenceScope.pickerScope(field: field, draft: model.draft)
    }

    /// A structured value draws one Form row per input (see `StructuredValueControl`), so its
    /// footer follows as sibling rows rather than wrapping the field in one tall cell.
    @ViewBuilder
    package var body: some View {
        let current = model.resolutionForEditor(field)
        let envelope = current ?? model.original.flatMap { FieldEnvelope.of($0, field: field) }
        let stale = current == nil
        if placement == .sources {
            LabeledContent {
                HStack(spacing: 0) {
                    if let envelope {
                        Text(stale ? "Updates on save" : envelope.state(field: field).label)
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                    }
                    resolution(envelope, stale: stale, inline: true)
                }
            } label: {
                AttributeLabel(field.label, icon: field.icon)
            }
        } else if field.controlKind == .specialized, field.valueSchema != nil {
            control
            resolution(envelope, stale: stale, inline: false)
            validation
        } else {
            let ordinary = Self.ordinarySource(field, model: model, envelope: envelope, stale: stale)
            let inline = ordinary && placement == .standalone && !textSize.isAccessibilitySize
            // Preserve the control's focus and picker state when a draft changes its caption.
            let layout =
                inline
                ? AnyLayout(HStackLayout(spacing: 0))
                : AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.xs))
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                layout {
                    control
                    if placement != .form || !ordinary {
                        resolution(envelope, stale: stale, inline: inline)
                    }
                }
                validation
            }
        }
    }

    /// Only move menus for values fully described by their control. Explicit None, inherited
    /// values and draft changes keep their explanation at the point of use.
    static func ordinarySource(
        _ field: FieldDescriptor, model: GenericEntityEditModel, envelope: FieldEnvelope?, stale: Bool
    ) -> Bool {
        #if os(iOS)
            guard field.valueSchema == nil else { return false }
            let key = field.key
            let value = model.draft[key] ?? .null
            guard let envelope else { return model.isCreate && field.resolution?.none != nil }
            // Editing a sibling invalidates every saved resolution. Keep ordinary rows stable,
            // but always show a staged assignment or a changed field's pending state.
            if stale {
                guard value == (model.original?[key] ?? .null),
                    !envelope.actions(field: field).contains(where: { isStaged($0, model: model) })
                else { return false }
            }
            switch envelope.state(field: field).tone {
            case .set: return true
            case .none: return envelope.visibleEmptyLabel(field: field) == nil
            default: return false
            }
        #else
            return false
        #endif
    }

    @ViewBuilder
    private func resolution(_ envelope: FieldEnvelope?, stale: Bool, inline: Bool) -> some View {
        if let envelope {
            resolutionLine(envelope, stale: stale, inline: inline)
        } else if model.isCreate, let policy = field.resolution, policy.none != nil {
            // A new record inherits by default; an explicit None must stay reachable before save.
            HStack {
                if !inline { Spacer() }
                resolutionMenu {
                    Button(FieldAssignmentAction.setNoneLabel(policy)) { model.stageResolutionNone(key) }
                        .accessibilityIdentifier("editor.\(model.descriptor.key.rawValue).\(key).none")
                }
            }
        }
    }

    @ViewBuilder
    private var validation: some View {
        if let error = model.dateRangeErrors[key] ?? model.fieldErrors[key] {
            Text(error)
                .font(.caption)
                .foregroundStyle(CubbyTokens.destructive)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("\(field.label) error: \(error)")
                .accessibilityIdentifier("editor.\(model.descriptor.key.rawValue).\(key).error")
        }
    }

    // MARK: - Resolution

    private static func isStaged(_ action: FieldAssignmentAction, model: GenericEntityEditModel) -> Bool {
        action.kind != .keepValue && action.payload.allSatisfy { (model.draft[$0.key] ?? .null) == $0.value }
    }

    /// An inline menu for ordinary choices, or a secondary line when the source matters.
    /// A staged action is an ordinary draft edit, so Save needs no separate notice.
    ///
    /// `stale`: the draft differs from the saved record, so the saved result may no longer hold
    /// (a reparent changes the source). Use inherited and Set to none stay offered from the saved
    /// controls, staged as their plain patches; Keep this value is withheld because it pins the
    /// saved effective value.
    @ViewBuilder
    private func resolutionLine(_ envelope: FieldEnvelope, stale: Bool, inline: Bool) -> some View {
        let state = envelope.state(field: field)
        let offered = envelope.actions(field: field).filter { !stale || $0.kind != .keepValue }
        let staged = stale ? offered.first(where: { Self.isStaged($0, model: model) }) : nil
        let actions = offered.filter { $0 != staged }
        let caption =
            stale
            ? staged.map(stagedCaption) ?? "Inheritance updates when saved"
            : resolutionCaption(envelope, hasActions: !actions.isEmpty)
        let explains = field.explanation != nil && model.recordID != nil
        if (!inline && caption != nil) || !actions.isEmpty || explains {
            HStack(spacing: CubbyTokens.Space.xs) {
                if !inline {
                    Image(state.icon).imageScale(.small).accessibilityHidden(true)
                    if let caption {
                        Text(caption).fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: CubbyTokens.Space.sm)
                }
                if !actions.isEmpty || explains {
                    resolutionMenu {
                        if inline { Text(caption ?? state.label) }
                        ForEach(actions) { action in
                            Button(actionLabel(action, envelope: envelope)) {
                                if stale {
                                    model.stage(action.payload)
                                } else {
                                    model.stageResolution(action.kind, for: key)
                                }
                            }
                            .accessibilityIdentifier(
                                "editor.\(model.descriptor.key.rawValue).\(key).\(actionIdentifier(action.kind))"
                            )
                        }
                        if explains {
                            Button("Why this value") { explain() }
                                .accessibilityIdentifier(
                                    "editor.\(model.descriptor.key.rawValue).\(key).explain")
                        }
                    }
                }
            }
            .font(.caption)
            .foregroundStyle(.secondary)
            .sheet(item: $explaining) { trail in
                FieldInspectorPanel(trail: trail) { explaining = nil }
            }
        }
    }

    private func explain() {
        guard let id = model.recordID else { return }
        explaining = InspectionTrail(
            FieldInspection(
                field: field, subject: EntityRef(entity: model.descriptor.key, id: id),
                allowsActions: false))
    }

    /// A staged Use inherited shows only the server's ready preview; otherwise it is updating.
    /// The removed own value is never presented as the inherited fallback.
    private func stagedCaption(_ action: FieldAssignmentAction) -> String {
        guard action.kind == .useInherited else { return "\(action.label) on save" }
        guard let original = model.original, let saved = FieldEnvelope.of(original, field: field),
            let preview = saved.resetPreview
        else { return "Use inherited on save · \(FieldEnvelope.missingLabel)" }
        let text = preview.value.flatMap(valueText) ?? FieldEnvelope.label(for: preview, field: field)
        return "Use inherited on save · \(text)"
    }

    /// The control shows the stored choice, so the effective value is named here with its source.
    /// A plain Set here value with nothing to change needs no caption.
    private func resolutionCaption(_ envelope: FieldEnvelope, hasActions: Bool) -> String? {
        let state = envelope.state(field: field)
        let shown = envelope.effectiveValue.flatMap(valueText) ?? envelope.emptyLabel(field: field)
        switch state.tone {
        case .allocated:
            return "\(state.label) · \(shown)"
        case .unsupported, .missing, .none, .redundant:
            return state.label
        case .inherit, .fallback:
            switch envelope.decision?.provenance {
            case .inherited(let source)?:
                return "\(shown), inherited from \(source.name ?? source.entityID)"
            case .default(let source?)?:
                return "\(shown), default from \(source.name ?? source.entityID)"
            default:
                return shown
            }
        case .computed:
            return nil
        case .set:
            return hasActions ? state.label : nil
        }
    }

    /// Use inherited names the value it brings back only from the server's ready preview.
    private func actionLabel(_ action: FieldAssignmentAction, envelope: FieldEnvelope) -> String {
        guard action.kind == .useInherited, let preview = envelope.resetPreview else { return action.label }
        let text = preview.value.flatMap(valueText) ?? FieldEnvelope.label(for: preview, field: field)
        return "\(action.label) (\(text))"
    }

    private func actionIdentifier(_ kind: FieldAssignmentAction.Kind) -> String {
        switch kind {
        case .useInherited: "reset"
        case .setNone: "none"
        case .keepValue: "keep"
        }
    }

    private func valueText(_ value: JSONValue) -> String? {
        if let reference = field.reference, let id = value.stringValue {
            return model.original.flatMap {
                FieldEnvelopePresentation.referenceName(in: $0, field: field, effectiveID: id)
            } ?? pickedTitles[id] ?? selectionResolution.rows[id].map { _ in
                selectionResolution.title(id, descriptor: EntityCatalog[reference.entity])
            } ?? "Selection unavailable"
        }
        return EntityFieldValue.text(value, field: field)
    }

    private func resolutionMenu(@ViewBuilder content: () -> some View) -> some View {
        Menu(content: content) {
            Image(.more)
                .imageScale(.large)
                .frame(minWidth: CubbyTokens.touchTarget, minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
        }
        .menuIndicator(.hidden)
        .buttonStyle(.borderless)
        .accessibilityLabel("\(field.label) inheritance")
    }

    private var label: String {
        model.isRequired(field) ? "\(field.label) *" : field.label
    }

    private var attributeTitle: some View {
        AttributeLabel(label, icon: field.icon)
    }

    private func labeledField<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        LabeledContent(content: content) { attributeTitle }
    }

    /// The prompt an empty input shows. "None" is reserved for a value that may stay empty; a
    /// required input says so, and a number never shows "0", which reads as a saved zero.
    private var emptyPrompt: String {
        field.placeholder ?? (model.isRequired(field) ? "Required" : "None")
    }

    /// A select's choices: the declared `controlOptions`, else the same-named list filter's
    /// (declared, or the route's enum), else at least the current value so it is not blank.
    private var selectOptions: [(value: String, label: String)] {
        if let options = field.controlOptions { return options.map { ($0.value, $0.label) } }
        let descriptor = model.descriptor
        if let filter = descriptor.filters.first(where: { $0.columnId == key }) {
            if let options = filter.options { return options.map { ($0.value, $0.label) } }
            if case .param(let name) = filter.wire, let values = descriptor.filterValues(for: name) {
                return values.map { ($0, EntityFieldValue.enumLabel($0, field: field)) }
            }
        }
        guard let current = value.stringValue, !current.isEmpty else { return [] }
        return [(current, EntityFieldValue.enumLabel(current, field: field))]
    }

    @ViewBuilder
    private var control: some View {
        switch field.controlKind {
        case .text:
            if key == model.descriptor.recordEmojiField {
                emojiControl
            } else if placement == .form && key == model.descriptor.titleField {
                HStack(spacing: CubbyTokens.Space.xs) {
                    Image(field.icon)
                        .imageScale(.small)
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    TextField(label, text: stringBinding, prompt: Text(label), axis: .vertical)
                        .font(.headline)
                        .lineLimit(1...6)
                        .labelsHidden()
                        .accessibilityLabel(label)
                }
                .padding(.vertical, CubbyTokens.Space.xs)
            } else {
                textControl
            }
        case .textarea:
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                attributeTitle.font(.cubbyLabel).foregroundStyle(.secondary)
                TextField(
                    label, text: stringBinding, prompt: Text(emptyPrompt), axis: .vertical
                )
                // An empty note starts as one line and grows while typing, so optional prose does
                // not push later fields below the fold.
                .lineLimit(1...8)
                .labelsHidden()
            }
        case .checkbox:
            Toggle(
                isOn: Binding(get: { value.boolValue ?? false }, set: { model.draft[key] = .bool($0) })
            ) {
                attributeTitle
            }
        case .select:
            Picker(selection: stringBinding) {
                // A non-nullable enum can only be unset before the record exists.
                if field.nullable || (model.isCreate && value == .null) { Text("None").tag("") }
                ForEach(selectOptions, id: \.value) { option in
                    Text(option.label).tag(option.value)
                }
            } label: {
                attributeTitle
            }
        case .date:
            dateControl
        case .dateRange:
            dateRangeControl
        case .number:
            inputRow(stacked: stackedNumber) { numberField }
        case .specialized:
            specialized
        case nil:
            EmptyView()
        }
    }

    private var numberField: some View {
        TextField(
            label,
            value: Binding(
                get: { value.doubleValue },
                set: { model.draft[key] = $0.map(JSONValue.number) ?? .null }),
            format: .number,
            prompt: Text(emptyPrompt)
        )
        .labelsHidden()
        .accessibilityLabel(label)
        .accessibilityIdentifier("editor.\(model.descriptor.key.rawValue).\(key)")
        #if os(iOS)
            .keyboardType(.decimalPad)
        #endif
    }

    // MARK: - Specialized

    /// The native control a specialized renderer draws. Each renderer `native-coverage.ts` marks
    /// `implemented` draws one and each `generic` one may; any other renderer (one only web draws,
    /// such as the image block's `.imageOrder`) draws nothing. The generated per-status enums make
    /// the compiler hold these switches to the declarations. A field with a declared `valueSchema`
    /// (the structured renderers) is drawn by `StructuredValueControl` whatever its renderer.
    package enum Drawing {
        case entityReference, entityMultiReference, amount, tokens, productTags, text, money,
            ledgerAttributions
    }

    package static func drawing(for renderer: ControlRendererID) -> Drawing? {
        if let implemented = ImplementedControlRendererID(rawValue: renderer.rawValue) {
            return drawing(for: implemented)
        }
        return GenericControlRendererID(rawValue: renderer.rawValue).flatMap(drawing(for:))
    }

    private static func drawing(for renderer: ImplementedControlRendererID) -> Drawing {
        switch renderer {
        case .entityMultiSelect: .entityMultiReference
        case .amount: .amount
        case .tagList: .tokens
        case .productTags: .productTags
        case .vendorName: .text
        case .ledgerAttributions: .ledgerAttributions
        }
    }

    /// nil: drawn as the primitive of its `controlKind`, or from its `valueSchema`.
    private static func drawing(for renderer: GenericControlRendererID) -> Drawing? {
        switch renderer {
        case .entitySelect: .entityReference
        case .money: .money
        case .url, .upcLookup: .text
        case .externalIds, .labelNutrition, .sourceAliases, .sourceRefs, .structuredField, .unitMappings,
            .usdaFood:
            nil
        }
    }

    @ViewBuilder
    private var specialized: some View {
        if let schema = field.valueSchema {
            StructuredValueControl(field: field, schema: schema, model: model, pickedTitles: $pickedTitles)
        } else if let renderer = field.controlRenderer, let drawing = Self.drawing(for: renderer) {
            switch drawing {
            case .entityReference:
                if let reference = field.reference {
                    if reference.multiple { multiReference(reference) } else { singleReference(reference) }
                }
            case .entityMultiReference:
                if let reference = field.reference { multiReference(reference) }
            case .amount:
                amountControl
            case .tokens:
                tokenControl
            case .productTags:
                productTagsControl
            case .text:
                textControl
            case .money:
                moneyControl
            case .ledgerAttributions:
                LedgerAttributionsControl(field: field, model: model)
            }
        } else {
            EmptyView()
        }
    }

    private var textControl: some View {
        inputRow {
            TextField(label, text: stringBinding, prompt: Text(emptyPrompt))
                .labelsHidden()
                .accessibilityLabel(label)
                .accessibilityIdentifier("editor.\(model.descriptor.key.rawValue).\(key)")
        }
    }

    @ViewBuilder
    private func inputRow<Content: View>(
        stacked: Bool = false, @ViewBuilder content: () -> Content
    ) -> some View {
        if stacked || textSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                attributeTitle
                    .font(.cubbyLabel)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityHidden(true)
                content()
            }
        } else {
            labeledField {
                content().multilineTextAlignment(.trailing)
            }
        }
    }

    /// The record emoji: one large glyph, keeping only the last character typed or picked, so a
    /// replacement needs no deleting first. Mac opens the system Emoji & Symbols palette.
    private var emojiControl: some View {
        labeledField {
            HStack(spacing: CubbyTokens.Space.sm) {
                #if os(macOS)
                    Button("Emoji & Symbols", systemImage: CubbyIcon.emoji.systemName) {
                        NSApp.orderFrontCharacterPalette(nil)
                    }
                    .labelStyle(.iconOnly)
                    .buttonStyle(.borderless)
                #endif
                TextField(
                    label,
                    text: Binding(
                        get: { value.stringValue ?? "" },
                        set: { entry in
                            model.draft[key] = entry.last.map { .string(String($0)) } ?? .null
                        }),
                    prompt: Text(emptyPrompt).font(.body)
                )
                .font(value.stringValue?.isEmpty == false ? .largeTitle : .body)
                .multilineTextAlignment(.trailing)
                .labelsHidden()
                .accessibilityIdentifier("editor.\(model.descriptor.key.rawValue).\(key)")
            }
        }
    }

    private var moneyControl: some View {
        labeledField {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(verbatim: "$").foregroundStyle(.secondary).accessibilityHidden(true)
                moneyField
            }
        }
    }

    private var moneyField: some View {
        TextField(
            label,
            value: Binding(
                get: { value.doubleValue },
                set: { model.draft[key] = $0.map(JSONValue.number) ?? .null }),
            // Entry parses a plain amount; the stored dollars display through `ValueFormat`.
            format: .number.precision(.fractionLength(0...2)).locale(Locale(identifier: "en_US")),
            prompt: Text(emptyPrompt)
        )
        .multilineTextAlignment(.trailing)
        .labelsHidden()
        .accessibilityIdentifier("editor.\(model.descriptor.key.rawValue).\(key)")
        #if os(iOS)
            .keyboardType(.decimalPad)
        #endif
    }

    private func singleReference(_ reference: FieldReference) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            HStack(spacing: 0) {
                Button {
                    picking = true
                } label: {
                    labeledField {
                        if let id = value.stringValue, !id.isEmpty {
                            referenceIdentity(id, reference: reference)
                                .foregroundStyle(CubbyTokens.foreground)
                        } else {
                            Text("None").foregroundStyle(.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(pickerScope?.ready == false)
                if let id = value.stringValue, !id.isEmpty, field.nullable {
                    Button {
                        model.stageReferenceSelection(key, value: .null)
                    } label: {
                        Image(.clear)
                            .frame(minWidth: referenceActionTarget, minHeight: referenceActionTarget)
                            .contentShape(Rectangle())
                    }
                    .foregroundStyle(.secondary)
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Clear \(field.label)")
                    .accessibilityHidden(id.isEmpty)
                }
            }
            if let id = value.stringValue, let message = selectionResolution.errors[id] {
                InlineLoadFailure(message: message) {
                    await resolveReference([id], reference: reference, retry: true)
                }
            }
            referenceScopeNotice(reference)
        }
        .task(id: value) {
            await resolveReference([value.stringValue].compactMap { $0 }, reference: reference)
        }
        .sheet(isPresented: $picking) {
            EntityPickerSheet(
                target: reference.entity,
                selected: [value.stringValue].compactMap { $0 },
                scope: pickerScope
            ) {
                picks in
                guard let pick = picks.first else { return }
                model.stageReferenceSelection(key, value: .string(pick.id))
                pickedTitles[pick.id] = pick.title
            }
        }
    }

    private func multiReference(_ reference: FieldReference) -> some View {
        let ids = value.arrayValue?.compactMap(\.stringValue) ?? []
        return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Button {
                picking = true
            } label: {
                labeledField {
                    Text(ids.isEmpty ? "None" : "\(ids.count) selected").foregroundStyle(.secondary)
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(pickerScope?.ready == false)
            ForEach(ids, id: \.self) { id in
                HStack {
                    if let message = selectionResolution.errors[id] {
                        InlineLoadFailure(message: message) {
                            await resolveReference([id], reference: reference, retry: true)
                        }
                    } else if placement == .form, reference.entity == .task,
                        selectionResolution.rows[id] != nil
                    {
                        Text(selectionResolution.title(id, descriptor: EntityCatalog[reference.entity]))
                            .fixedSize(horizontal: false, vertical: true)
                    } else {
                        referenceIdentity(id, reference: reference).font(.cubbyLabel)
                    }
                    Spacer()
                    Button {
                        model.draft[key] = .array(ids.filter { $0 != id }.map(JSONValue.string))
                    } label: {
                        Image(.clear)
                            .frame(minWidth: referenceActionTarget, minHeight: referenceActionTarget)
                            .contentShape(Rectangle())
                    }
                    .foregroundStyle(.secondary)
                    .buttonStyle(.borderless)
                    .accessibilityLabel(
                        "Remove \(selectionResolution.title(id, descriptor: EntityCatalog[reference.entity]))"
                    )
                }
            }
            referenceScopeNotice(reference)
        }
        .task(id: ids) { await resolveReference(ids, reference: reference) }
        .sheet(isPresented: $picking) {
            EntityPickerSheet(
                target: reference.entity,
                multiple: true,
                selected: ids,
                scope: pickerScope
            ) { picks in
                model.draft[key] = .array(picks.map { .string($0.id) })
                for pick in picks { pickedTitles[pick.id] = pick.title }
            }
        }
    }

    private var referenceActionTarget: CGFloat {
        #if os(iOS)
            CubbyTokens.touchTarget
        #else
            24
        #endif
    }

    @ViewBuilder
    private func referenceScopeNotice(_ reference: FieldReference) -> some View {
        if pickerScope?.ready == false {
            let labels = reference.scope.compactMap { binding in
                model.descriptor.field(binding.sourceField)?.label
            }
            Text("Choose \(labels.joined(separator: ", ")) first")
                .font(.caption).foregroundStyle(.secondary)
        }
    }

    @ViewBuilder
    private func referenceIdentity(_ id: String, reference: FieldReference) -> some View {
        if selectionResolution.errors[id] != nil {
            Label("Selection unavailable", icon: .warning)
        } else {
            RecordSelectionIdentity(
                id: id, descriptor: EntityCatalog[reference.entity], resolver: selectionResolution
            ) {
                await resolveReference([id], reference: reference, retry: true)
            }
        }
    }

    private func resolveReference(_ ids: [String], reference: FieldReference, retry: Bool = false) async {
        let descriptor = EntityCatalog[reference.entity]
        await selectionResolution.resolve(ids, descriptor: descriptor, client: appModel.client, retry: retry)
        guard !Task.isCancelled else { return }
        for id in ids where selectionResolution.rows[id] != nil {
            pickedTitles[id] = selectionResolution.title(id, descriptor: descriptor)
        }
    }

    private var amountControl: some View {
        labeledField {
            HStack {
                TextField(
                    "0",
                    value: Binding(
                        get: { value["value"]?.doubleValue },
                        set: { quantity in
                            var object = value.objectValue ?? [:]
                            object["value"] = quantity.map(JSONValue.number) ?? .null
                            model.draft[key] =
                                quantity == nil && object["unit"] == nil ? .null : .object(object)
                        }),
                    format: .number
                )
                .multilineTextAlignment(.trailing)
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
                TextField(
                    "unit",
                    text: Binding(
                        get: { value["unit"]?.stringValue ?? "" },
                        set: { unit in
                            var object = value.objectValue ?? [:]
                            object["unit"] = unit.isEmpty ? nil : .string(unit)
                            model.draft[key] = .object(object)
                        })
                )
                .frame(maxWidth: 96)
            }
        }
    }

    private var tokenControl: some View {
        TokenListRow(
            title: label, icon: field.icon, singular: field.label.lowercased(),
            entryID: "editor.\(model.descriptor.key.rawValue).\(key).add",
            tokens: value.arrayValue?.compactMap(\.stringValue) ?? [],
            draft: $newToken, normalize: { $0.trimmingCharacters(in: .whitespaces) }
        ) { model.draft[key] = .array($0.map(JSONValue.string)) }
    }

    /// Compatibility tags share the ordinary token editor; a tag that only restates the brand,
    /// category or an alias carries the same warning web draws on its chip.
    private var productTagsControl: some View {
        let tokens = value.arrayValue?.compactMap(\.stringValue) ?? []
        let redundant = Dictionary(
            RedundantTokens.matches(values: tokens, restating: productTagRestating).map { ($0.value, $0) },
            uniquingKeysWith: { first, _ in first })
        return TokenListRow(
            title: "Tags", icon: field.icon, singular: "tag",
            entryID: "editor.\(model.descriptor.key.rawValue).\(key).add",
            tokens: tokens, draft: $newToken,
            normalize: { $0.trimmingCharacters(in: .whitespaces) },
            warning: { redundant[$0].map(RedundantTokens.warning) }
        ) { model.draft[key] = .array($0.map(JSONValue.string)) }
    }

    /// What a Product tag may restate, read from the draft: the chosen brand's and category's
    /// names (the saved record's when unchanged, else the picker's), the category's path and
    /// family, and the aliases.
    private var productTagRestating: [(reason: String, values: [String])] {
        let original = model.original
        func unchanged(_ key: String) -> Bool {
            model.draft[key]?.stringValue == original?[key]?.stringValue
        }
        let brandID = model.draft["brandId"]?.stringValue
        let brand = brandID.flatMap { id in
            (unchanged("brandId") ? original?.pathText("brandName") : nil) ?? pickedTitles[id]
        }
        var classification: [String] = []
        var feature: String?
        if let categoryID = model.draft["categoryId"]?.stringValue {
            if unchanged("categoryId"), let category = original?["category"], category != .null {
                let path =
                    category["path"]?.arrayValue
                    ?? FieldEnvelope.of(category, key: "path")?.effectiveValue?.arrayValue ?? []
                classification = path.compactMap { $0["name"]?.stringValue }
                if classification.isEmpty, let name = category["name"]?.stringValue {
                    classification = [name]
                }
                feature =
                    original.flatMap {
                        FieldEnvelope.of($0, key: "categoryFeature")?.effectiveValue?.stringValue
                    }
                    ?? original?["categoryFeature"]?.stringValue
            } else if let title = pickedTitles[categoryID] {
                classification = [title]
            }
        }
        return [
            ("brandName", brand.map { [$0] } ?? []),
            ("classification", classification),
            ("feature", feature.map { [$0] } ?? []),
            ("alias", model.draft["aliases"]?.arrayValue?.compactMap(\.stringValue) ?? []),
        ]
    }

    // MARK: - Dates

    /// A `date` control writes `yyyy-MM-dd` for a `date` field and an ISO instant for a
    /// `timestamp`; a nullable one has an on/off toggle so it can be cleared.
    @ViewBuilder
    private var dateControl: some View {
        let isSet = value.stringValue.map { !$0.isEmpty } ?? false
        if field.nullable {
            Toggle(
                isOn: Binding(
                    get: { isSet },
                    set: {
                        model.draft[key] = $0 ? encode(.now) : .null
                        model.markEdited(key)
                    })
            ) {
                attributeTitle
            }
        }
        if isSet || !field.nullable {
            DatePicker(
                selection: Binding(
                    get: { decode(value) ?? .now },
                    set: {
                        model.draft[key] = encode($0)
                        model.markEdited(key)
                    }),
                displayedComponents: field.kind == .timestamp ? [.date, .hourAndMinute] : .date
            ) {
                attributeTitle
            }
            .labelsVisibility(field.nullable ? .hidden : .automatic)
        }
    }

    @ViewBuilder private var dateRangeControl: some View {
        if placement == .form {
            VStack(spacing: 0) {
                Button {
                    editingRange.toggle()
                } label: {
                    HStack {
                        labeledField {
                            Text(EntityFieldValue.text(value, field: field) ?? "None")
                        }
                        Image(editingRange ? .chevronDown : .chevronRight)
                            .font(.footnote.weight(.semibold)).foregroundStyle(.secondary)
                    }
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint(editingRange ? "Hide dates" : "Show dates")
                if editingRange { dateRangeEndpoints }
            }
            .onChange(of: model.dateRangeErrors[key] ?? model.fieldErrors[key], initial: true) {
                if model.dateRangeErrors[key] != nil || model.fieldErrors[key] != nil { editingRange = true }
            }
        } else {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                attributeTitle.font(.cubbyLabel).foregroundStyle(.secondary)
                dateRangeEndpoints
            }
        }
    }

    @ViewBuilder private var dateRangeEndpoints: some View {
        dateRangeEndpoint("start", title: "Start")
        dateRangeEndpoint("end", title: "End")
    }

    @ViewBuilder
    private func dateRangeEndpoint(_ endpoint: String, title: String) -> some View {
        let day = value[endpoint]?.stringValue
        let layout =
            textSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading))
            : AnyLayout(HStackLayout())
        layout {
            Text(title)
            if !textSize.isAccessibilitySize { Spacer() }
            if let day {
                DatePicker(
                    title,
                    selection: Binding(
                        get: { PlainDate(rawValue: day).date() ?? .now },
                        set: { setDateRangeEndpoint(endpoint, day: PlainDate($0).rawValue) }),
                    displayedComponents: .date
                )
                .labelsHidden()
                .accessibilityLabel("\(field.label) \(title.lowercased())")
                .accessibilityIdentifier("editor.\(model.descriptor.key.rawValue).\(key).\(endpoint)")
            }
            Toggle(
                title,
                isOn: Binding(
                    get: { day != nil },
                    set: { enabled in
                        let other = endpoint == "start" ? "end" : "start"
                        setDateRangeEndpoint(
                            endpoint,
                            day: enabled ? value[other]?.stringValue ?? PlainDate(.now).rawValue : nil)
                    })
            )
            .labelsHidden()
            .accessibilityLabel("\(field.label) \(title.lowercased()) enabled")
            .accessibilityIdentifier("editor.\(model.descriptor.key.rawValue).\(key).\(endpoint).enabled")
        }
        .frame(minHeight: CubbyTokens.touchTarget)

    }

    private func setDateRangeEndpoint(_ endpoint: String, day: String?) {
        var range = value.objectValue ?? [:]
        range[endpoint] = day.map(JSONValue.string) ?? .null
        // Empty ranges clear the field; every edit replaces the complete public value.
        model.draft[key] =
            range["start"]?.stringValue == nil && range["end"]?.stringValue == nil
            ? .null : .object(["start": range["start"] ?? .null, "end": range["end"] ?? .null])
        model.markEdited(key)
    }

    private func decode(_ value: JSONValue) -> Date? {
        guard let string = value.stringValue else { return nil }
        if field.kind == .timestamp, let date = DatePresentation.parse(string) { return date }
        return PlainDate(rawValue: string).date()
    }

    private func encode(_ date: Date) -> JSONValue {
        if field.kind == .timestamp { return .string(date.ISO8601Format()) }
        return .string(PlainDate(date).rawValue)
    }

    private var stringBinding: Binding<String> {
        Binding(
            get: { value.stringValue ?? "" },
            set: { model.draft[key] = $0.isEmpty ? .null : .string($0) })
    }
}

/// A token list as one standard labelled row (the names, or None) that discloses its removable
/// tokens and entry field, so it lines up with the editor's other `LabeledContent` rows.
private struct TokenListRow: View {
    let title: String
    let icon: CubbyIcon
    let singular: String
    let entryID: String
    let tokens: [String]
    @Binding var draft: String
    let normalize: (String) -> String
    /// Why a token deserves a second look (a tag restating the brand), or nil.
    var warning: (String) -> String? = { _ in nil }
    let commit: ([String]) -> Void
    @State private var expanded = false

    var body: some View {
        DisclosureGroup(isExpanded: $expanded) {
            ForEach(tokens, id: \.self) { token in
                let note = warning(token)
                HStack {
                    if let note {
                        // The whole token takes the warning tone, glyph and reason, never color alone.
                        VStack(alignment: .leading, spacing: 2) {
                            Label(token, icon: .warning).symbolVariant(.fill)
                                .foregroundStyle(CubbyTokens.warningInk)
                            Text(note).font(.caption).foregroundStyle(.secondary)
                        }
                        .accessibilityElement(children: .combine)
                    } else {
                        Text(token)
                    }
                    Spacer()
                    Button("Remove", systemImage: CubbyIcon.clear.systemName) {
                        commit(tokens.filter { $0 != token })
                    }
                    .labelStyle(.iconOnly)
                    .foregroundStyle(.secondary)
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Remove \(token)")
                    .accessibilityHint(note ?? "")
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .padding(.horizontal, note == nil ? 0 : CubbyTokens.Space.xs)
                .background {
                    if note != nil {
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.control)
                            .fill(CubbyTokens.warningSurface)
                    }
                }
            }
            TextField("Add \(singular)", text: $draft)
                .accessibilityIdentifier(entryID)
                .onSubmit {
                    let entry = normalize(draft)
                    guard !entry.isEmpty, !tokens.contains(entry) else { return }
                    commit(tokens + [entry])
                    draft = ""
                }
        } label: {
            LabeledContent {
                Text(tokens.isEmpty ? "None" : tokens.joined(separator: ", "))
                    .foregroundStyle(tokens.isEmpty ? .secondary : CubbyTokens.foreground)
                    .lineLimit(2)
            } label: {
                AttributeLabel(title, icon: icon)
            }
        }
    }
}
