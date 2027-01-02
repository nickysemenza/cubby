import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import Network
import SwiftUI

/// Generic create/update fields follow the catalog's editor sections. Native structured controls
/// edit identifiers, aliases, source references, unit mappings and label nutrition; structured-field
/// editors retain a read-only summary and a named web handoff. Required web-only fields keep create
/// on web. DraftDismissalState and inline validation preserve edits until Save or explicit discard.
/// A detail assignment action is staged only when the fresh record still offers it.
extension View {
    /// Inline navigation title and Cancel / Confirm toolbar shared by draft-dismissal sheets.
    func draftSheetToolbar(
        title: String,
        confirmTitle: String,
        confirmDisabled: Bool,
        confirmAccessibilityID: String,
        isSaving: Bool,
        onCancel: @escaping () -> Void,
        onConfirm: @escaping () -> Void
    ) -> some View {
        navigationTitle(title)
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                        .keyboardShortcut(.cancelAction)
                        .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(confirmTitle, action: onConfirm)
                        .disabled(confirmDisabled)
                        .accessibilityIdentifier(confirmAccessibilityID)
                }
            }
    }
}

package struct ResolutionActionRequest: Hashable, Identifiable {
    package let field: String
    package let kind: FieldAssignmentAction.Kind
    package var id: String { "\(field):\(kind.rawValue)" }

    package init(field: String, kind: FieldAssignmentAction.Kind) {
        self.field = field
        self.kind = kind
    }
}

package struct EntityEditorSheet: View {
    package let key: EntityKey
    package let mode: GenericEntityEditModel.Mode
    /// Compiled create-intent roster for a scoped relation action.
    package var createFields: [String]? = nil
    private let negotiateCreate: Bool
    /// Initial values for a detail-originated editor while it reads the edit baseline.
    package var original: JSONValue? = nil
    private let initialField: String?
    /// A detail assignment action (Use inherited, Keep this value, Set to …) staged for review;
    /// Save remains the only write.
    package var resolutionAction: ResolutionActionRequest? = nil
    /// A server-composed `StagePatchAction` staged into the draft for review; Save remains the
    /// only write.
    package var stagePatch: StagePatchAction? = nil
    /// Values a detail action derived (a detected nutrition panel) staged for review as the
    /// person's own edits; Save remains the only write.
    package var stagedValues: [String: JSONValue] = [:]
    /// A create the hero action opened with its own title and guidance (record sale).
    package var context: HeroEditorContext? = nil
    package let onSaved: (String) -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var model: GenericEntityEditModel?
    @State private var networkAvailable: Bool?
    @State private var openedSession: Int?
    @State private var initializedIdentity: EditorIdentity?
    @State private var selections: [PhotoSelectionItem] = []
    @State private var pickedTitles: [String: String] = [:]
    @State private var uploadStatus: String?
    @State private var uploadError: String?
    @State private var showingSources = false
    @State private var revealedSections: Set<String> = []
    @State private var resolutionNotice: String?
    @State private var isUploading = false
    @State private var draftDismissal = DraftDismissalState()
    @State private var allowsDismissal = false
    @State private var saveTask: Task<Void, Never>?

    package init(
        key: EntityKey,
        mode: GenericEntityEditModel.Mode,
        createFields: [String]? = nil,
        negotiateCreate: Bool = false,
        original: JSONValue? = nil,
        initialField: String? = nil,
        resolutionAction: ResolutionActionRequest? = nil,
        stagePatch: StagePatchAction? = nil,
        stagedValues: [String: JSONValue] = [:],
        context: HeroEditorContext? = nil,
        onSaved: @escaping (String) -> Void
    ) {
        self.key = key
        self.mode = mode
        self.createFields = createFields
        self.negotiateCreate = negotiateCreate
        self.original = original
        self.initialField = initialField
        self.resolutionAction = resolutionAction
        self.stagePatch = stagePatch
        self.stagedValues = stagedValues
        self.context = context
        self.onSaved = onSaved
    }

    private struct EditorIdentity: Hashable {
        let key: EntityKey
        let mode: GenericEntityEditModel.Mode
        let resolutionAction: ResolutionActionRequest?
        let stagePatch: StagePatchAction?
        let createFields: [String]?
        let negotiateCreate: Bool
    }

    private var descriptor: EntityDescriptor { EntityCatalog[key] }
    private var editorIdentity: EditorIdentity {
        EditorIdentity(
            key: key, mode: mode, resolutionAction: resolutionAction, stagePatch: stagePatch,
            createFields: createFields, negotiateCreate: negotiateCreate)
    }

    private var isCreate: Bool {
        if case .create = mode { return true }
        return false
    }

    private var handoffFields: [FieldDescriptor] {
        descriptor.fields.filter { field in
            let participates =
                isCreate
                ? field.inCreate && (model?.createFields?.contains(field.key) ?? true)
                : field.inUpdate && (model?.updateFields?.contains(field.key) ?? true)
            return participates && NativePresentationCoverage.controlHandoff(field, entity: key) != nil
        }
    }

    private var plannedWebFields: [String] {
        (model?.updateFields ?? []).compactMap { key in
            guard let field = descriptor.field(key), !Self.imageKeys.contains(key),
                !renders(field) || field.controlKind == nil
            else { return nil }
            return field.label
        }
    }

    private var handoffRequiredFields: [FieldDescriptor] {
        guard isCreate else { return [] }
        return handoffFields.filter(\.requiredOnCreate)
    }

    /// Keys the photo block owns; they never render as field controls. Derived from
    /// `image-policy.gen.ts`'s `updateInputImages` (see `PhotoImportCatalog.imageFieldKeys`)
    /// so this can't drift from the wire schema's own list.
    private static let imageKeys = PhotoImportCatalog.imageFieldKeys

    package var body: some View {
        NavigationStack {
            Group {
                if isCreate, model == nil, networkAvailable == false {
                    ContentUnavailableView(
                        "Connect to create a record", systemImage: CubbyIcon.offline.systemName)
                } else if let model, let failure = loadFailure(model) {
                    LoadFailureView(title: descriptor.singular, message: failure) {
                        await retryLoad(model)
                    }
                } else if let model, !isCreate || model.canEditDraft {
                    form(model)
                } else {
                    LoadingIndicator.screen()
                }
            }
            .draftSheetToolbar(
                title: title,
                confirmTitle: "Save",
                confirmDisabled: !(model?.canSave(addingPhotos: !selections.isEmpty) ?? false)
                    || !handoffRequiredFields.isEmpty
                    || isSaving || !canSendEdits,
                confirmAccessibilityID: "editor.\(key.rawValue).save",
                isSaving: isSaving,
                onCancel: {
                    draftDismissal.request(isDirty: isDirty, isSaving: isSaving, dismiss: dismiss)
                },
                onConfirm: startSave
            )
        }
        .nativeSheet(.editor)
        .draftDismissal(
            $draftDismissal, isDirty: isDirty && !allowsDismissal, isSaving: isSaving,
            title: "Discard changes?", confirmInteractiveDismissal: true,
            onDiscard: { allowsDismissal = true }
        )
        .onChange(of: allowsDismissal) { _, allowed in
            if allowed { dismiss() }
        }
        .onDisappear {
            saveTask?.cancel()
        }
        .task(id: editorIdentity) { await setup() }
        .task {
            for await path in NWPathMonitor() {
                networkAvailable = path.status == .satisfied
                if isCreate, networkAvailable == true, model == nil { await setup() }
            }
        }
    }

    /// An opening read failure gets a retry before the member can edit the form.
    private func loadFailure(_ model: GenericEntityEditModel) -> String? {
        model.isLoading ? nil : model.loadError
    }

    private var title: String {
        if let context { return context.title }
        switch mode {
        case .create: return "New \(descriptor.singular)"
        case .update: return "Edit \(descriptor.singular)"
        }
    }

    private var canSendEdits: Bool {
        appModel.phase == .signedIn && openedSession == appModel.sessionGeneration && networkAvailable == true
    }

    private var isSaving: Bool {
        isUploading || (model?.isSaving ?? false)
    }

    private var isDirty: Bool {
        guard let model else { return false }
        return model.isDirty || !selections.isEmpty
    }

    private static let saveFailureID = "editor.saveFailure"

    private func form(_ model: GenericEntityEditModel) -> some View {
        ScrollViewReader { proxy in
            formContent(model)
                .onChange(of: model.isLoading, initial: true) { _, loading in
                    if !loading, let target = initialField ?? resolutionAction?.field ?? stagePatch?.field {
                        scrollToField(target, model: model, proxy: proxy)
                    }
                }
                // Save lives in the toolbar, so a refusal can arrive while the banner is
                // scrolled out of view above the field being edited.
                .onChange(of: saveFailure(model)) { _, banner in
                    guard banner != nil else { return }
                    proxy.scrollTo(Self.saveFailureID, anchor: .top)
                }
                .onChange(of: model.fieldErrors) { _, _ in scrollToInvalidField(model, proxy: proxy) }
                .onChange(of: model.nestedErrors) { _, _ in scrollToInvalidField(model, proxy: proxy) }
        }
    }

    private func scrollToInvalidField(_ model: GenericEntityEditModel, proxy: ScrollViewProxy) {
        guard saveFailure(model) == nil,
            let field = model.presentedFields.first(where: {
                renders($0) && (model.fieldErrors[$0.key] != nil || model.nestedErrors[$0.key] != nil)
            })
        else { return }
        scrollToField(field.key, model: model, proxy: proxy)
    }

    private func scrollToField(
        _ key: String, model: GenericEntityEditModel, proxy: ScrollViewProxy
    ) {
        for section in model.sections {
            if let row = fieldRows(section).first(where: { $0.fields.contains { $0.key == key } }) {
                proxy.scrollTo(row.id, anchor: .center)
                return
            }
        }
    }

    /// Validation for an image key or web-only control has no input row here. Keep it visible
    /// with non-field failures, without duplicating errors that the native controls draw inline.
    private func saveFailure(_ model: GenericEntityEditModel) -> String? {
        let hiddenErrors = model.visibleFields.filter { !renders($0) }.flatMap { field in
            let fieldError = model.fieldErrors[field.key].map { "\(field.label): \($0)" }
            let nested = (model.nestedErrors[field.key] ?? [:])
                .sorted { $0.key.lexicographicallyPrecedes($1.key) }
                .map { "\(field.label).\($0.key.joined(separator: ".")): \($0.value)" }
            return [fieldError].compactMap { $0 } + nested
        }
        let messages = [model.bannerError].compactMap { $0 } + hiddenErrors
        return messages.isEmpty ? nil : messages.joined(separator: "\n")
    }

    private func formContent(_ model: GenericEntityEditModel) -> some View {
        Form {
            if let context {
                Section { Text(context.description).foregroundStyle(.secondary) }
            }
            if let resolutionNotice {
                Section {
                    Text(resolutionNotice).foregroundStyle(.secondary)
                        .accessibilityIdentifier("editor.resolution.notice")
                }
            }
            if !handoffRequiredFields.isEmpty {
                Section {
                    Text("This record needs additional fields available on web to create it.")
                        .foregroundStyle(.secondary)
                }
            }
            if let policy = model.updatePolicyError {
                Section {
                    Text(policy).foregroundStyle(.secondary)
                    if let id = model.recordID {
                        OpenOnWebButton(target: .record(key: key, id: id), label: "Open on web")
                    }
                }
            }
            if let id = model.recordID, !plannedWebFields.isEmpty, model.updatePolicyError == nil {
                Section {
                    Text(plannedWebFields.joined(separator: ", ")).foregroundStyle(.secondary)
                    OpenOnWebButton(target: .record(key: key, id: id), label: "Edit these fields on web")
                }
            }
            if !canSendEdits && networkAvailable == false {
                Section { Text("Connect to Cubby to save your edits.").foregroundStyle(.secondary) }
            }
            if let banner = saveFailure(model) {
                Section {
                    ActionFailureNotice(
                        message: banner,
                        canRetry: model.canSave(addingPhotos: !selections.isEmpty) && !isSaving
                            && canSendEdits
                    ) {
                        startSave()
                    }
                    EditorConflictReview(model: model)
                }
                .id(Self.saveFailureID)
            }
            if model.isLoading {
                LoadingIndicator(label: "Loading \(descriptor.singular)")
            }
            catalogFields(model).disabled(!model.canEditDraft)
            #if os(iOS)
                sourceOptions(model).disabled(!model.canEditDraft)
            #endif
            if descriptor.acceptsImages, model.canEditDraft,
                model.canAddImages || model.canRemoveImages || model.canReorderImages
            {
                if let suggestion = photoDaySuggestion(model) {
                    Section {
                        let dayString = PlainDate(suggestion, in: HouseholdDay.timeZone).rawValue
                        Button(
                            "Use photo date: \(DatePresentation.format(day: dayString, as: .dateShort) ?? dayString)"
                        ) {
                            model.draft["observedOn"] = .string(dayString)
                        }
                    }
                }
                EntityImageBlock(
                    model: model, selections: Self.photoSelectionBinding($selections, model: model),
                    uploadStatus: uploadStatus, uploadError: uploadError,
                    onRetryUpload: { startSave() }, disabled: isSaving)
            }
        }
        .formStyle(.grouped)
        #if os(iOS)
            .contentMargins(.top, 8, for: .scrollContent)
            .listSectionSpacing(.compact)
            .compactRecordRows()
        #endif
        .keyboardDismissBar()
        .disabled(isSaving || model.isLoading)
        .accessibilityIdentifier("editor.\(key.rawValue)")
    }

    @ViewBuilder
    private func catalogFields(_ model: GenericEntityEditModel) -> some View {
        ForEach(model.sections) { section in
            let fieldRows = fieldRows(section)
            let fields = fieldRows.flatMap(\.fields)
            if !fields.isEmpty {
                let rows = ForEach(fieldRows) { row in
                    if row.fields.count == 2 {
                        let layout =
                            dynamicTypeSize.isAccessibilitySize
                            ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.sm))
                            : AnyLayout(HStackLayout(alignment: .top, spacing: CubbyTokens.Space.md))
                        layout {
                            ForEach(row.fields, id: \.key) { field in
                                editorField(field, model: model, stackedNumber: true)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }
                        }
                        .id(row.id)
                    } else if let field = row.fields.first {
                        editorField(field, model: model).id(row.id)
                    }
                }
                if let title = section.title {
                    if !revealedSections.contains(section.id),
                        fields.allSatisfy({ canFold($0, model: model) })
                    {
                        let labels = fields.map(\.label).filter {
                            $0.caseInsensitiveCompare(title) != .orderedSame
                        }
                        Section {
                            Button {
                                revealedSections.insert(section.id)
                            } label: {
                                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                    Label(title, systemImage: CubbyIcon.add.systemName)
                                    if !labels.isEmpty {
                                        Text(labels.joined(separator: ", "))
                                            .font(.caption)
                                            .foregroundStyle(.secondary)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .contentShape(Rectangle())
                            }
                            .accessibilityHint("Show optional fields")
                        }
                    } else {
                        Section(title) { rows }
                            .onAppear { revealedSections.insert(section.id) }
                    }
                } else {
                    rows
                }
            }
        }
    }

    private struct FieldRow: Identifiable {
        let id: String
        var fields: [FieldDescriptor]
    }

    private func fieldRows(_ section: EditSection) -> [FieldRow] {
        var rows: [FieldRow] = []
        for field in section.fields.compactMap(descriptor.field) {
            guard renders(field) || NativePresentationCoverage.controlHandoff(field, entity: key) != nil
            else { continue }
            if field.controlWidth == "half", field.controlKind == .number,
                let previous = rows.last, previous.fields.count == 1,
                previous.fields[0].controlWidth == "half", previous.fields[0].controlKind == .number
            {
                rows[rows.count - 1].fields.append(field)
            } else {
                rows.append(FieldRow(id: field.key, fields: [field]))
            }
        }
        return rows
    }

    private func canFold(_ field: FieldDescriptor, model: GenericEntityEditModel) -> Bool {
        let name = field.key
        guard initialField != name, name != descriptor.titleField,
            !model.isRequired(field), model.fieldErrors[name] == nil,
            model.nestedErrors[name] == nil, model.dateRangeErrors[name] == nil,
            isEmpty(model.draft[name]), isEmpty(model.original?[name]),
            stagedValues[name] == nil, resolutionAction?.field != name, stagePatch?.field != name
        else { return false }
        guard let original = model.original, let envelope = FieldEnvelope.of(original, field: field)
        else { return true }
        return EntityFieldControl.ordinarySource(
            field, model: model, envelope: envelope,
            stale: model.resolutionForEditor(field) == nil)
    }

    private func isEmpty(_ value: JSONValue?) -> Bool {
        value == nil || value == .null || value == .string("") || value == .array([])
            || CollectionEdit.decode(value)?.rows.isEmpty == true
    }

    #if os(iOS)
        @ViewBuilder private func sourceOptions(_ model: GenericEntityEditModel) -> some View {
            let fields = model.presentedFields.filter { field in
                guard renders(field) else { return false }
                let current = model.resolutionForEditor(field)
                let saved = current ?? model.original.flatMap { FieldEnvelope.of($0, field: field) }
                guard
                    EntityFieldControl.ordinarySource(
                        field, model: model, envelope: saved,
                        stale: current == nil)
                else { return false }
                guard let saved else { return true }
                return (field.explanation != nil && model.recordID != nil)
                    || saved.actions(field: field).contains { current != nil || $0.kind != .keepValue }
            }
            if !fields.isEmpty {
                Section {
                    DisclosureGroup("Sources & defaults", isExpanded: $showingSources) {
                        ForEach(fields, id: \.key) { field in
                            EntityFieldControl(field: field, model: model, pickedTitles: $pickedTitles)
                                .placed(.sources)
                                .listRowInsets(.vertical, 0)
                        }
                    }
                }
            }
        }
    #endif

    @ViewBuilder
    private func editorField(
        _ field: FieldDescriptor, model: GenericEntityEditModel, stackedNumber: Bool = false
    ) -> some View {
        if let handoff = NativePresentationCoverage.controlHandoff(field, entity: key) {
            let raw = model.original ?? .object(model.draft)
            let value = raw[field.key]
            let summary =
                EntityFieldValue.text(in: raw, field: field, surface: "detail")
                ?? EntityFieldValue.text(value, field: field)
                ?? (value == nil || value == .null || value?.arrayValue?.isEmpty == true
                    ? "None" : "Value saved")
            LabeledContent {
                Text(summary).foregroundStyle(.secondary).textSelection(.enabled)
            } label: {
                AttributeLabel(field.label, icon: field.icon)
            }
            OpenOnWebButton(
                target: model.recordID.map { handoff.target(key: key, id: $0) }
                    ?? .route(path: "/\(descriptor.basePath)/new"),
                label: handoff.label
            )
            .accessibilityIdentifier("editor.\(key.rawValue).\(field.key).openOnWeb")
        } else {
            EntityFieldControl(
                field: field, model: model, pickedTitles: $pickedTitles,
                expandRange: initialField == field.key, stackedNumber: stackedNumber
            )
            #if os(iOS)
                .placed(.form)
                .listRowInsets(.vertical, 0)
            #endif
        }
    }

    /// Image keys belong to the photo block; web-only fields have summaries rather than inputs.
    private func renders(_ field: FieldDescriptor) -> Bool {
        if Self.imageKeys.contains(field.key)
            || NativePresentationCoverage.controlHandoff(field, entity: key) != nil
        {
            return false
        }
        guard field.controlKind == .specialized else { return true }
        guard let renderer = field.controlRenderer else { return false }
        switch NativePresentationCoverage.control(renderer) {
        case .implemented, .generic: return true
        case .ownedElsewhere, .handoff: return false
        }
    }

    /// When the entity records an `observedOn` day and every picked photo was captured on one
    /// other day, offer that day (the garden journal's EXIF-date rule).
    private func photoDaySuggestion(_ model: GenericEntityEditModel) -> Date? {
        guard let field = model.visibleFields.first(where: { $0.key == "observedOn" }), field.kind == .date,
            let first = selections.first?.capturedAt
        else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = HouseholdDay.timeZone
        guard
            selections.allSatisfy({ $0.capturedAt.map { calendar.isDate($0, inSameDayAs: first) } ?? false })
        else { return nil }
        let day = calendar.startOfDay(for: first)
        if let current = model.draft["observedOn"]?.stringValue,
            current == PlainDate(day, in: HouseholdDay.timeZone).rawValue
        {
            return nil
        }
        return day
    }

    private func setup() async {
        if initializedIdentity == editorIdentity, model != nil { return }
        guard appModel.phase == .signedIn, !isCreate || networkAvailable == true else { return }
        openedSession = appModel.sessionGeneration
        initializedIdentity = editorIdentity
        selections = []
        revealedSections.removeAll()
        showingSources = false
        allowsDismissal = false
        pickedTitles = [:]
        let identity = editorIdentity
        let created = GenericEntityEditModel(
            descriptor: descriptor, mode: mode, client: appModel.client, original: original,
            createFields: createFields, nativePresentation: !isCreate || negotiateCreate)
        model = created
        await created.load()
        finishLoad(created, identity: identity)
    }

    /// Retries the opening read on the same model and identity.
    private func retryLoad(_ model: GenericEntityEditModel) async {
        let identity = editorIdentity
        await model.load()
        finishLoad(model, identity: identity)
    }

    /// Applies staged values after the model has baselined its loaded draft.
    private func finishLoad(_ loaded: GenericEntityEditModel, identity: EditorIdentity) {
        guard !Task.isCancelled, initializedIdentity == identity, model === loaded, loaded.canEditDraft
        else { return }
        resolutionNotice = nil
        if let resolutionAction, !loaded.stageResolution(resolutionAction.kind, for: resolutionAction.field) {
            // The fresh read is the authority: the action may no longer be offered.
            let label = descriptor.field(resolutionAction.field)?.label ?? resolutionAction.field
            resolutionNotice = "That choice is no longer available for \(label). Review the current value."
        }
        if let stagePatch {
            // `setValue` without an explicit wire value opens the editor focused on the field so
            // the person picks the value and taps Save. Every other mode stages into `draft` only.
            let isPromptOnlySetValue: Bool = {
                guard stagePatch.mode == .setValue else { return false }
                if case .absent = stagePatch.value { return true }
                return false
            }()
            if !isPromptOnlySetValue, !loaded.stagePatch(stagePatch), resolutionNotice == nil {
                let label = descriptor.field(stagePatch.field)?.label ?? stagePatch.field
                resolutionNotice =
                    "That choice is no longer available for \(label). Review the current value."
            }
        }
        if !stagedValues.isEmpty, !loaded.stage(stagedValues), resolutionNotice == nil {
            resolutionNotice = "Review the current fields. This editor couldn’t apply the suggested values."
        }
        seedPickedTitles(loaded)
    }

    /// Names the server projected beside reference ids (`<stem>Name` / `<stem>.name`), so an
    /// update editor opens showing names, not shortcodes.
    private func seedPickedTitles(_ model: GenericEntityEditModel) {
        guard let original = model.original else { return }
        for field in descriptor.fields where field.reference != nil {
            if let reference = EntityFieldValue.reference(in: original, field: field),
                let name = reference.name
            {
                pickedTitles[reference.id] = name
            }
        }
    }

    private func startSave() {
        guard saveTask == nil else { return }
        saveTask = Task {
            await save()
            saveTask = nil
        }
    }

    private func save() async {
        guard let model, model.canSave(addingPhotos: !selections.isEmpty),
            handoffRequiredFields.isEmpty, canSendEdits
        else { return }
        if !selections.isEmpty {
            isUploading = true
            uploadError = nil
            defer { isUploading = false }
            do {
                try await uploadSelections(into: model)
            } catch is CancellationError {
                uploadStatus = nil
                return
            } catch {
                uploadStatus = nil
                uploadError = error.userMessage
                Diagnostics.report(error, context: "editor.upload")
                return
            }
        }
        guard !Task.isCancelled, canSendEdits, await model.save(), let id = model.savedID else { return }
        Self.recordSavedMutation(for: descriptor, in: appModel)
        onSaved(id)
        guard !Task.isCancelled else { return }
        allowsDismissal = true
    }

    static func photoSelectionBinding(
        _ selections: Binding<[PhotoSelectionItem]>, model: GenericEntityEditModel
    ) -> Binding<[PhotoSelectionItem]> {
        Binding(
            get: { selections.wrappedValue },
            set: { items in
                // A later picker session can return the same asset. Keep its first upload receipt.
                var assets: Set<String> = []
                let unique = items.filter { assets.insert($0.id).inserted }
                selections.wrappedValue = unique
                var seen: Set<ImageCode> = []
                model.pendingUploads = unique.compactMap(\.existingImageID).filter {
                    seen.insert($0).inserted
                }
            })
    }

    static func uploadSelections(
        _ selections: Binding<[PhotoSelectionItem]>,
        upload: (PhotoSelectionItem, Int, Int) async throws -> ImageCode?
    ) async throws {
        for item in selections.wrappedValue where item.existingImageID == nil {
            try Task.checkCancellation()
            guard let index = selections.wrappedValue.firstIndex(where: { $0.id == item.id }),
                let id = try await upload(item, index, selections.wrappedValue.count)
            else { continue }
            var current = selections.wrappedValue
            guard let currentIndex = current.firstIndex(where: { $0.id == item.id }) else { continue }
            current[currentIndex].existingImageID = id
            selections.wrappedValue = current
        }
    }

    /// Notifies local caches for the saved entity and its dependents (including `.price`'s wider
    /// cost-and-stock dependents).
    package static func recordSavedMutation(for descriptor: EntityDescriptor, in appModel: AppModel) {
        appModel.recordEntityMutation(keys: HeroActionRunner.affectedKeys(for: descriptor))
    }

    /// Uploads each picked photo once (an id a failed save already earned is reused) and hands
    /// the ids to the model as `pendingImageIds`.
    private func uploadSelections(into model: GenericEntityEditModel) async throws {
        let uploader = PendingImageUploader(entity: key, service: appModel.client)
        try await Self.uploadSelections(Self.photoSelectionBinding($selections, model: model)) {
            item, index, count in
            uploadStatus = "Uploading photo \(index + 1) of \(count)…"
            let file = try await item.materialize()
            return try await uploader.upload([file]).first
        }
        uploadStatus = nil
    }
}
