import CubbyAPI
import Foundation
import Observation

/// Drives the generic create/update editor for one `EntityDescriptor`. The draft is keyed by
/// `FieldDescriptor.key`; `save()` sends only what changed (an `EntityPatch` on update, the
/// non-null draft on create) plus the image keys when the image block changed, and maps a
/// validation rejection back onto the fields it names. The draft survives every failed save.
@MainActor
@Observable
public final class GenericEntityEditModel {
    public enum Mode: Sendable, Hashable {
        case create(prefill: [String: JSONValue])
        case update(id: String)
    }

    public let descriptor: EntityDescriptor
    public let mode: Mode
    public var draft: [String: JSONValue]
    /// The record as loaded, for update; the diff base and the read-only rules' subject.
    public private(set) var original: JSONValue?
    /// Per-field messages from the server's validation paths, or a cleared non-nullable key.
    public private(set) var fieldErrors: [String: String] = [:]
    /// Messages for a position inside a structured field's value: `validationIssues[].path` past
    /// the key, for the issues the structured editor has a place to draw (`StructuredValue.draws`).
    public private(set) var nestedErrors: [String: [[String]: String]] = [:]
    /// A rejection that names no field, or a transport failure.
    public private(set) var bannerError: String?
    /// The opening read's failure, kept apart from `bannerError` (a refused write). A supplied
    /// detail projection still seeds the form, but it is never an edit baseline, so a failed
    /// read blocks saving until a retried read succeeds.
    public private(set) var loadError: String?
    public private(set) var editConflict = false
    public private(set) var latestRecord: EntityRow?
    public private(set) var latestReadError: String?
    public private(set) var isReadingLatest = false
    public private(set) var updateFields: [String]?
    public private(set) var updatePolicyError: String?
    public private(set) var isSaving = false
    public private(set) var isLoading = false
    /// The saved record's id: the created id, or the updated record's own.
    public private(set) var savedID: String?
    public private(set) var createFields: [String]?

    /// Uploaded-but-unattached image ids, attached by the save (`pendingImageIds`).
    public var pendingUploads: [ImageCode] = []
    /// Existing images the user removed (`removeImageIds`).
    public var removedImages: Set<ImageCode> = []
    /// The surviving existing images in the user's order (`imageOrder`, sent only when reordered).
    public var imageOrder: [ImageCode] = []
    public private(set) var originalImageOrder: [ImageCode] = []

    private let client: CubbyClient
    private let nativePresentation: Bool
    private let updateField: String?
    private var hasUpdateBaseline = false
    private var expectedRevision: String?
    private var initialDraft: [String: JSONValue] = [:]
    /// Create-mode keys to leave unseeded even when `FieldDescriptor.initial` names a default —
    /// a caller that supplies its own binding for a key (e.g. a photo's capture date) needs the
    /// field to come up empty when that binding has no value, not silently fall back to the
    /// field's generic default. Keyed by the caller, never by field or entity name.
    private let suppressDefaultKeys: Set<String>

    public init(
        descriptor: EntityDescriptor, mode: Mode, client: CubbyClient, original: JSONValue? = nil,
        suppressDefaultKeys: Set<String> = [], createFields: [String]? = nil,
        nativePresentation: Bool = false, updateField: String? = nil
    ) {
        self.descriptor = descriptor
        self.mode = mode
        self.client = client
        self.nativePresentation = nativePresentation
        self.updateField = updateField
        self.suppressDefaultKeys = suppressDefaultKeys
        self.createFields = createFields
        self.draft = [:]
        switch mode {
        case .create(let prefill):
            if canEditDraft { seedCreateDraft(prefill: prefill) }
        case .update:
            if let original { seed(original: original) }
        }
        initialDraft = draft
    }

    public var isCreate: Bool {
        if case .create = mode { return true }
        return false
    }

    public var recordID: String? {
        if case .update(let id) = mode { return id }
        return nil
    }

    /// Seeded defaults and prefills are clean; staged edits and image changes need review
    /// before dismissal, even when validation prevents saving them.
    public var isDirty: Bool {
        draft != initialDraft || hasImageChanges
    }

    /// Fetches the opening create roster or the current update record. A supplied detail
    /// projection can predate a save's refresh, so it is never the edit baseline.
    public func load() async {
        guard !isLoading else { return }
        if isCreate {
            guard nativePresentation, createFields == nil else { return }
        } else if nativePresentation, hasUpdateBaseline {
            return
        }
        isLoading = true
        loadError = nil
        defer { isLoading = false }
        do {
            switch mode {
            case .create(let prefill):
                try await loadCreateFields(prefill: prefill)
            case .update(let id):
                guard
                    let row = try await client.row(descriptor, id: id, nativePresentation: nativePresentation)
                else {
                    loadError = "No \(descriptor.singular) called \(id)"
                    return
                }
                try Task.checkCancellation()
                if nativePresentation { applyUpdatePolicy(row) }
                seed(original: row.raw)
                hasUpdateBaseline = true
            }
        } catch  where Task.isCancelled || error.isCancellation {
            return
        } catch {
            loadError = error.userMessage
        }
    }

    private func loadCreateFields(prefill: [String: JSONValue]) async throws {
        let page = try await client.list(descriptor, pageSize: 1, nativePresentation: true)
        try Task.checkCancellation()
        guard let plan = page.nativePresentation, plan.actions.contains("create"),
            let fields = plan.createFields
        else {
            loadError = "Cubby couldn’t verify how to create a \(descriptor.singular)."
            return
        }
        guard fields.allSatisfy({ descriptor.field($0)?.inCreate == true }) else {
            loadError = "Update Cubby or open the list on web to create this record."
            return
        }
        createFields = fields
        seedCreateDraft(prefill: prefill)
        initialDraft = draft
    }

    private func applyUpdatePolicy(_ row: EntityRow) {
        expectedRevision = row.nativePresentation?.revision
        updateFields = row.nativePresentation?.updateFields
        updatePolicyError = policyError(for: row)
    }

    private func policyError(for row: EntityRow) -> String? {
        guard let plan = row.nativePresentation else {
            return "Cubby couldn’t verify how to edit this record. Open the record again to retry."
        }
        guard row.allowsOrdinaryEdit else { return "Editing is unavailable for this record." }
        if plan.editor != nil, plan.updateFields == nil {
            return "Open on web to use this record’s editor."
        }
        if plan.updateFields?.contains(where: { descriptor.field($0)?.inUpdate != true }) == true {
            return "Update Cubby or open the record on web to edit these fields."
        }
        if let updateField, !row.allowsOrdinaryEdit(of: updateField) {
            return "Editing is unavailable for this field."
        }
        switch descriptor.key {
        case .price, .shipment, .purchase, .device, .wishlistItem:
            if plan.revision?.isEmpty != false {
                return "Cubby couldn’t verify this record’s revision. Open the record again to retry."
            }
        default:
            break
        }
        return nil
    }

    /// A separate read for conflict review. It never changes the draft or its revision.
    public func readLatestAfterConflict() async {
        guard editConflict, !isReadingLatest, let recordID else { return }
        isReadingLatest = true
        latestReadError = nil
        defer { isReadingLatest = false }
        do {
            let row = try await client.row(descriptor, id: recordID, nativePresentation: true)
            try Task.checkCancellation()
            latestRecord = row
            if row == nil { latestReadError = "This record is no longer available." }
        } catch  where Task.isCancelled || error.isCancellation {
            return
        } catch {
            latestReadError = error.userMessage
        }
    }

    private var changedValues: [String: JSONValue] {
        draft.filter { $0.value != initialDraft[$0.key] }
    }

    public var changedFields: [FieldDescriptor] {
        descriptor.fields.filter { changedValues[$0.key] != nil }
    }

    private var reviewedEditBaseline: EntityRow? {
        guard editConflict, !isReadingLatest, latestReadError == nil,
            let latestRecord, policyError(for: latestRecord) == nil,
            let revision = latestRecord.nativePresentation?.revision, !revision.isEmpty,
            changedValues.keys.allSatisfy({ latestRecord.allowsOrdinaryEdit(of: $0) }),
            pendingUploads.isEmpty || latestRecord.allowsOrdinaryEdit(of: "pendingImageIds")
        else { return nil }
        return latestRecord
    }

    private func canKeepExistingPhotoEdits(on latest: EntityRow) -> Bool {
        guard hasExistingPhotoEdits else { return true }
        // A missing or partial attachment projection cannot establish an identical gallery.
        guard original?["attachments"]?.arrayValue?.count == originalImageOrder.count,
            latest.raw["attachments"]?.arrayValue?.count == originalImageOrder.count,
            latest.imageIDs == originalImageOrder
        else { return false }
        return (removedImages.isEmpty || latest.allowsOrdinaryEdit(of: "removeImageIds"))
            && (!imageOrderChanged || latest.allowsOrdinaryEdit(of: "imageOrder"))
    }

    public var canKeepEditsOnLatest: Bool {
        reviewedEditBaseline.map { canKeepExistingPhotoEdits(on: $0) } ?? false
    }

    public var canResetConflictingPhotoEdits: Bool {
        reviewedEditBaseline.map { !canKeepExistingPhotoEdits(on: $0) } ?? false
    }

    /// Start from the reviewed revision and retain the draft. The member still chooses Save.
    public func keepEditsOnLatest() {
        guard let latest = reviewedEditBaseline, canKeepExistingPhotoEdits(on: latest) else { return }
        let draftOrder = imageOrder
        let draftRemovals = removedImages
        let keepPhotoEdits = hasExistingPhotoEdits
        rebase(on: latest)
        if keepPhotoEdits {
            imageOrder = draftOrder
            removedImages = draftRemovals
        }
    }

    /// Accept the reviewed gallery while retaining the field edits and uploaded additions.
    public func resetConflictingPhotoEditsOnLatest() {
        guard let latest = reviewedEditBaseline, !canKeepExistingPhotoEdits(on: latest) else { return }
        rebase(on: latest)
    }

    private func rebase(on latest: EntityRow) {
        let changes = changedValues
        applyUpdatePolicy(latest)
        seed(original: latest.raw)
        draft.merge(changes) { _, edited in edited }
        bannerError = nil
        editConflict = false
        latestRecord = nil
    }

    // MARK: - Fields and sections

    /// Draft classifier changes immediately update editor and suggestion eligibility. A drafted
    /// key's saved envelope no longer describes it, so the draft value reads in its place.
    public var applicabilityRecord: JSONValue {
        var values: [String: JSONValue] = [:]
        if case .object(let saved) = original { values = saved }
        values.merge(draft) { _, draftValue in draftValue }
        if var envelopes = values["fields"]?.objectValue {
            for key in draft.keys { envelopes.removeValue(forKey: key) }
            values["fields"] = .object(envelopes)
        }
        return .object(values)
    }

    /// The applicable controls in the mode's payload roster, before presentation rules.
    public var visibleFields: [FieldDescriptor] {
        editableFields(in: applicabilityRecord)
    }

    private func editableFields(in record: JSONValue) -> [FieldDescriptor] {
        let roster = orderedKeys.map { $0.compactMap(descriptor.field) } ?? descriptor.fields
        let fields = roster.filter { field in
            field.controlKind != nil && participates(field)
                && !(descriptor.key == .product && ProductColorOut.storedKeys.contains(field.key))
                && field.applicabilityRefusal(in: record) == nil
        }
        let hasCollectionControl = fields.contains { $0.collection?.primary != nil }
        return fields.filter {
            isCreate || !hasCollectionControl || $0.controlRenderer != .upcLookup
        }
    }

    /// Presentation rules hide controls without changing the fields in the mutation roster.
    public var presentedFields: [FieldDescriptor] {
        let record = applicabilityRecord
        let hidden = Set(
            descriptor.presentation.hiddenWhen.flatMap { rule -> [String] in
                let value = record.recordValue(rule.field)
                let present: Bool
                if let text = value?.stringValue ?? value?["id"]?.stringValue {
                    present = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                } else {
                    present = value?.arrayValue != nil || value?.objectValue != nil
                }
                return present == rule.present ? rule.fields : []
            })
        return editableFields(in: record).filter { !hidden.contains($0.key) }
    }

    /// The compiled editor sections (every controlled field placed once; `main` untitled), each
    /// listing only its fields that are visible in this mode.
    public var sections: [EditSection] {
        let visibleKeys = presentedFields.map(\.key)
        let sections = descriptor.presentation.editSections
        guard orderedKeys != nil else {
            let visible = Set(visibleKeys)
            return sections.compactMap { section in
                let fields = section.fields.filter(visible.contains)
                return fields.isEmpty
                    ? nil : EditSection(id: section.id, title: section.title, fields: fields)
            }
        }
        // Match server field order while retaining a native section's title and control groups.
        var ordered: [EditSection] = []
        for field in visibleKeys {
            let section = sections.first { $0.fields.contains(field) }
            let id = section?.id ?? "main"
            if let last = ordered.last, last.id == id || last.id.hasPrefix("\(id).") {
                ordered[ordered.count - 1] = EditSection(
                    id: last.id, title: last.title, fields: last.fields + [field])
            } else {
                let sectionID = ordered.contains { $0.id == id } ? "\(id).\(field)" : id
                ordered.append(EditSection(id: sectionID, title: section?.title, fields: [field]))
            }
        }
        return ordered
    }

    private var orderedKeys: [String]? {
        isCreate && nativePresentation ? createFields : updateFields
    }

    /// A create field the server rejects absent (`requiredOnCreate`); update never requires.
    public func isRequired(_ field: FieldDescriptor) -> Bool {
        isCreate && field.requiredOnCreate
    }

    public var nullableKeys: Set<String> {
        Set(descriptor.fields.filter(\.nullable).map(\.key))
    }

    /// Keys a person has changed through a control, as opposed to a seed/prefill. A caller-owned
    /// hint tied to a key's origin (e.g. the photo import editor's capture-date provenance
    /// caption, A2) reads this to know when to stop showing itself. Controls that write `draft`
    /// directly call `markEdited`; today only the date control does (the only kind a capture-date
    /// binding ever targets).
    public private(set) var editedKeys: Set<String> = []

    public func markEdited(_ key: String) {
        editedKeys.insert(key)
    }

    public func isEdited(_ key: String) -> Bool {
        editedKeys.contains(key)
    }

    /// The saved envelope while it still describes the draft. Resolver dependencies are not a
    /// complete editable-key roster, so any changed draft invalidates its result and controls.
    public func resolutionForEditor(_ field: FieldDescriptor) -> FieldEnvelope? {
        guard let original,
            draft.allSatisfy({ key, value in value == (original[key] ?? .null) })
        else { return nil }
        return FieldEnvelope.of(original, field: field)
    }

    /// Stage the declaration's ordinary update patch; Save owns persistence.
    @discardableResult
    public func stageResolutionReset(_ key: String) -> Bool {
        stageResolution(.useInherited, for: key)
    }

    /// Stage one action the saved envelope's current controls offer (Use inherited, Keep this
    /// value, Set to …). An edited draft or a missing envelope offers none.
    @discardableResult
    public func stageResolution(_ kind: FieldAssignmentAction.Kind, for key: String) -> Bool {
        guard let field = descriptor.field(key),
            let action = resolutionForEditor(field)?.actions(field: field).first(where: { $0.kind == kind })
        else { return false }
        return stage(action.payload)
    }

    /// Stages a server-composed `StagePatchAction` into the editor's draft without ever writing
    /// to the server directly; Save owns persistence.
    @discardableResult
    public func stagePatch(_ action: StagePatchAction) -> Bool {
        switch action.mode {
        case .useInherited:
            return stageResolution(.useInherited, for: action.field)
        case .keepValue:
            return stageResolution(.keepValue, for: action.field)
        case .setNone:
            return stageResolution(.setNone, for: action.field)
        case .setValue:
            guard case .value(let explicitValue) = action.value else { return false }
            var payload = descriptor.field(action.field)?.resolution?.none ?? [:]
            payload[action.field] = explicitValue
            return stage(payload)
        case .unrecognized:
            return false
        }
    }

    @discardableResult
    public func stageResolutionNone(_ key: String) -> Bool {
        guard let payload = descriptor.field(key)?.resolution?.none else { return false }
        return stage(payload)
    }

    /// A manual reference choice replaces any staged reset with the declaration's explicit intent.
    @discardableResult
    public func stageReferenceSelection(_ key: String, value: JSONValue) -> Bool {
        guard let field = descriptor.field(key), field.reference != nil else { return false }
        var payload = field.resolution?.none ?? [:]
        payload[key] = value
        return stage(payload)
    }

    /// Stages values a detail action derived (a detected nutrition panel, a resolution reset) as
    /// the person's own edits, for review; Save owns persistence. Refuses a key the editor cannot
    /// write, so a stale plan never stages a value the server would reject.
    @discardableResult
    public func stage(_ values: [String: JSONValue]) -> Bool {
        guard canEditDraft, !isSaving, !isLoading, !values.isEmpty,
            values.keys.allSatisfy({ key in
                guard let field = descriptor.field(key) else { return false }
                return participates(field)
            })
        else { return false }
        for (key, value) in values {
            draft[key] = value
            markEdited(key)
        }
        return true
    }

    // MARK: - Body

    public var hasImageChanges: Bool {
        !pendingUploads.isEmpty || hasExistingPhotoEdits
    }

    private var hasExistingPhotoEdits: Bool {
        !removedImages.isEmpty || imageOrderChanged
    }

    public var canAddImages: Bool { imageField("pendingImageIds") }
    public var canRemoveImages: Bool { imageField("removeImageIds") }
    public var canReorderImages: Bool { imageField("imageOrder") }

    private var canApplyImageChanges: Bool {
        (pendingUploads.isEmpty || canAddImages)
            && (removedImages.isEmpty || canRemoveImages)
            && (!imageOrderChanged || canReorderImages)
    }

    private var imageOrderChanged: Bool {
        imageOrder != originalImageOrder.filter { !removedImages.contains($0) }
    }

    /// The update patch for the current draft; unchanged values are left out.
    public func patch() throws -> EntityPatch {
        var patch = try EntityPatch.diff(original: original, draft: wireDraft(), nullableKeys: nullableKeys)
        for field in visibleFields where field.collection?.primary != nil {
            guard let collection = field.collection else { continue }
            guard let state = CollectionEdit.decode(draft[field.key]) else {
                // A partial/failed read cannot stand in for an empty saved collection.
                if draft[field.key] != original?[field.key] && draft[field.key] != .null {
                    throw CollectionEdit.EditError.missingBaseline
                }
                patch.values.removeValue(forKey: field.key)
                continue
            }
            let value = try collectionWire(state, field: field, collection: collection)
            patch.values.removeValue(forKey: field.key)
            if value.arrayValue?.isEmpty == false { patch.values[field.key] = value }
        }
        if imageField("pendingImageIds"), !pendingUploads.isEmpty {
            patch.values["pendingImageIds"] = Self.codes(pendingUploads)
        }
        if imageField("removeImageIds"), !removedImages.isEmpty {
            patch.values["removeImageIds"] = Self.codes(
                originalImageOrder.filter { removedImages.contains($0) })
        }
        if imageField("imageOrder"), imageOrderChanged {
            patch.values["imageOrder"] = Self.codes(imageOrder)
        }
        return patch
    }

    /// The create body: every non-null draft value, plus the pending uploads.
    public func createBody() -> [String: JSONValue] {
        var body = wireDraft().filter { $0.value != .null && (createFields?.contains($0.key) ?? true) }
        if imageField("pendingImageIds"), !pendingUploads.isEmpty {
            body["pendingImageIds"] = Self.codes(pendingUploads)
        }
        return body
    }

    /// The draft as sent: a structured field's value is shaped by its `ValueSchema` (unfilled
    /// optional text left out), every other field as drafted.
    private func wireDraft() -> [String: JSONValue] {
        let record = applicabilityRecord
        return draft.reduce(into: [:]) { wire, entry in
            if let field = descriptor.field(entry.key) {
                if !isCreate && nativePresentation && !participates(field) { return }
                if field.applicabilityRefusal(in: record) != nil { return }
            } else if !isCreate && nativePresentation {
                return
            }
            if let state = CollectionEdit.decode(entry.value), let field = descriptor.field(entry.key),
                let collection = field.collection
            {
                if isCreate {
                    wire[entry.key] = state.initialValue(collection: collection) {
                        try self.collectionRow($0, field: field)
                    }
                } else if let original = original?[entry.key] {
                    wire[entry.key] = original
                }
            } else if let schema = descriptor.field(entry.key)?.valueSchema {
                wire[entry.key] = StructuredValue.wireValue(entry.value, schema: schema)
            } else {
                wire[entry.key] = entry.value
            }
        }
    }

    private func collectionRow(_ row: [String: JSONValue], field: FieldDescriptor) throws -> [String:
        JSONValue]
    {
        guard let schema = field.valueSchema, case .array(let item) = schema.node else { return row }
        let projected =
            StructuredValue.wireValue(StructuredValue.project(.object(row), to: item), schema: item)
            .objectValue ?? row
        return field.controlRenderer == .externalIds
            ? try IdentifierPresentation.storedRow(projected) : projected
    }

    private func collectionWire(_ state: CollectionEdit, field: FieldDescriptor, collection: FieldCollection)
        throws -> JSONValue
    {
        guard let schema = field.valueSchema, case .array(let item) = schema.node,
            case .object(let fields) = item.node
        else {
            throw CollectionEdit.EditError.missingBaseline
        }
        let attributes = fields.map(\.key).filter { $0 != "id" && !collection.key.contains($0) }
        return try state.wireValue(collection: collection, attributes: attributes) {
            try self.collectionRow($0, field: field)
        }
    }

    /// The server's message for a position inside a structured field's value, or nil.
    public func nestedError(_ key: String, path: [String]) -> String? {
        nestedErrors[key]?[path]
    }

    public var missingRequiredKeys: [String] {
        guard isCreate else { return [] }
        return visibleFields.filter { isRequired($0) && (draft[$0.key] ?? .null) == .null }.map(\.key)
    }

    public var dateRangeErrors: [String: String] {
        // Retained stored bounds may need correction, but an unrelated patch
        // must not be blocked by a value it does not write.
        let supplied = isCreate ? draft : ((try? patch().values) ?? [:])
        return dateRangeErrors(for: supplied)
    }

    private func dateRangeErrors(for supplied: [String: JSONValue]) -> [String: String] {
        var errors: [String: String] = [:]
        for field in visibleFields where field.kind == .dateRange {
            guard let value = supplied[field.key], value != .null else { continue }
            let start = value["start"]?.stringValue
            let end = value["end"]?.stringValue
            if start == nil && end == nil {
                errors[field.key] = "Choose at least one date or clear the range"
            } else if [start, end].compactMap({ $0 }).contains(where: {
                $0.count != 10 || DatePresentation.plainDate($0) == nil
            }) {
                errors[field.key] = "Enter a valid calendar date"
            } else if let start, let end, start > end {
                errors[field.key] = "Start must be on or before end"
            }
        }
        return errors
    }

    public var canSave: Bool { canSave(addingPhotos: false) }

    /// A selection counts before the sheet uploads its bytes and assigns upload ids.
    public func canSave(addingPhotos: Bool) -> Bool {
        guard !isSaving, !isLoading, canApplyImageChanges, !addingPhotos || canAddImages else { return false }
        switch mode {
        case .create:
            return canEditDraft && dateRangeErrors(for: draft).isEmpty && missingRequiredKeys.isEmpty
        case .update:
            guard canSubmitUpdate else { return false }
            do {
                let currentPatch = try patch()
                guard dateRangeErrors(for: currentPatch.values).isEmpty else { return false }
                return addingPhotos || hasImageChanges || !currentPatch.isEmpty
            } catch {
                return true
            }
        }
    }

    public var canEditDraft: Bool {
        guard nativePresentation else { return true }
        return isCreate ? createFields != nil : hasUpdateBaseline && updatePolicyError == nil
    }

    private var canSubmitUpdate: Bool {
        canEditDraft && original != nil && loadError == nil && !editConflict
    }

    // MARK: - Save

    /// Sends the draft. On success `savedID` is set and `true` returned; on a rejection the
    /// errors are set, the draft is kept, and `false` returned.
    @discardableResult
    public func save() async -> Bool {
        guard !isSaving, !isLoading, isCreate ? canEditDraft : canSubmitUpdate else { return false }
        guard canApplyImageChanges else {
            bannerError = "This editor can’t save those photo changes."
            return false
        }
        isSaving = true
        fieldErrors = [:]
        nestedErrors = [:]
        bannerError = nil
        defer { isSaving = false }
        do {
            switch mode {
            case .create:
                let rangeErrors = dateRangeErrors(for: draft)
                guard rangeErrors.isEmpty else {
                    fieldErrors = rangeErrors
                    return false
                }
                for field in visibleFields {
                    if let collection = field.collection, let state = CollectionEdit.decode(draft[field.key])
                    {
                        _ = try collectionWire(state, field: field, collection: collection)
                    }
                }
                savedID = try await client.create(descriptor, body: createBody())
            case .update(let id):
                guard canSubmitUpdate else { return false }
                let currentPatch = try patch()
                let rangeErrors = dateRangeErrors(for: currentPatch.values)
                guard rangeErrors.isEmpty else {
                    fieldErrors = rangeErrors
                    return false
                }
                try await client.update(
                    descriptor, id: id, patch: currentPatch, expectedRevision: expectedRevision)
                savedID = id
            }
            return true
        } catch let error as EntityPatch.DiffError {
            if case .clearedNonNullableKey(let key) = error {
                fieldErrors[key] = "Required"
            }
            return false
        } catch {
            apply(error)
            return false
        }
    }

    private func apply(_ error: any Error) {
        if let apiError = error as? CubbyAPIError,
            apiError.status == 409, apiError.reason == "RECORD_EDIT_STALE"
        {
            editConflict = true
        }
        if let apiError = error as? CubbyAPIError, let issues = apiError.detail?.validationIssues,
            !issues.isEmpty
        {
            var named: [String: String] = [:]
            var nested: [String: [[String]: String]] = [:]
            var unplaced: [String] = []
            let visibleKeys = Set(presentedFields.map(\.key))
            for issue in issues {
                // Kernel command validation includes the mutation's `data` envelope; domain
                // validation starts at the field. Do not guess a key from deeper positions.
                let path = issue.path.first == "data" ? Array(issue.path.dropFirst()) : issue.path
                guard let key = path.first, visibleKeys.contains(key) else {
                    let prefix = issue.path.isEmpty ? "" : "\(issue.path.joined(separator: ".")): "
                    unplaced.append("\(prefix)\(issue.message)")
                    continue
                }
                // A structured field's issue lands where the editor draws that position; one it
                // cannot place (a whole-value rule, a hidden key) stays on the field.
                let inner = Array(path.dropFirst())
                if let schema = descriptor.field(key)?.valueSchema,
                    StructuredValue.draws(path: inner, in: draft[key], schema: schema)
                {
                    nested[key, default: [:]][inner] =
                        nested[key]?[inner].map { "\($0); \(issue.message)" } ?? issue.message
                    continue
                }
                named[key] = named[key].map { "\($0); \(issue.message)" } ?? issue.message
            }
            fieldErrors = named
            nestedErrors = nested
            if apiError.detail?.diagnostics != nil {
                bannerError = error.userMessage
            } else if !unplaced.isEmpty {
                bannerError = unplaced.joined(separator: "\n")
            }
            return
        }
        bannerError = error.userMessage
    }

    // MARK: - Seeding

    private func seed(original: JSONValue) {
        var stored = original.objectValue ?? [:]
        // Seed governed fields from the stored intent S, never the inherited or cached effective
        // value V. Declared companions (`…Mode`) follow the intent unless the row carries them.
        // Retain every stored intent in the diff baseline even when current applicability hides
        // its editor. A staged reset must differ from that intent, not from an absent read slot.
        for field in descriptor.fields {
            if let envelope = FieldEnvelope.of(original, field: field) {
                let seeded = envelope.storedDraft(field: field)
                stored[field.key] = seeded?.value ?? .null
                for (key, value) in seeded?.companions ?? [:] where stored[key] == nil {
                    stored[key] = value
                }
            }
        }
        for field in editableFields(in: original) {
            // A read payload carries keys the input schema rejects and stored quirks (`""`, a
            // `null` the input omits). The diff base is exactly what the editor would send back
            // untouched, so an unedited structured field stays out of the patch.
            if let schema = field.valueSchema, let value = stored[field.key] {
                stored[field.key] = StructuredValue.wireValue(
                    StructuredValue.project(value, to: schema), schema: schema)
            }
        }
        let original = JSONValue.object(stored)
        self.original = original
        var seeded: [String: JSONValue] = [:]
        for field in editableFields(in: original) {
            if let value = original[field.key] {
                seeded[field.key] =
                    field.collection?.primary != nil && value.arrayValue != nil
                    ? CollectionEdit(value: value, creating: false).json : value
            } else if field.reference?.multiple == true,
                let projected = descriptor.fields.first(where: {
                    $0.key != field.key
                        && $0.reference?.entity == field.reference?.entity
                        && $0.reference?.multiple == true
                        && original[$0.key]?.arrayValue != nil
                }),
                let value = original[projected.key]
            {
                // M:N writes use an id array while detail reads may expose the
                // hydrated relation under a separate, read-only field.
                seeded[field.key] =
                    value.arrayValue.map {
                        .array($0.compactMap { $0["id"]?.stringValue.map(JSONValue.string) })
                    } ?? .null
            } else {
                seeded[field.key] = .null
            }
        }
        draft = seeded
        initialDraft = seeded
        let existing =
            original["attachments"]?.arrayValue?.compactMap {
                $0["id"]?.stringValue.map { ImageCode($0) }
            } ?? []
        originalImageOrder = existing
        imageOrder = existing
        removedImages = []
    }

    private func seedCreateDraft(prefill: [String: JSONValue]) {
        var seeded: [String: JSONValue] = [:]
        for field in visibleFields {
            if let value = prefill[field.key] {
                seeded[field.key] = value
            } else if field.initial == "today", field.kind == .date,
                !suppressDefaultKeys.contains(field.key)
            {
                seeded[field.key] = .string(PlainDate(.now).rawValue)
            } else {
                seeded[field.key] = .null
            }
        }
        // A prefilled key outside the visible roster still travels (a relation section's
        // reference is a create-only key the control may not render).
        for (key, value) in prefill where seeded[key] == nil && (createFields?.contains(key) ?? true) {
            seeded[key] = value
        }
        for field in visibleFields where field.collection?.primary != nil {
            seeded[field.key] = CollectionEdit(value: seeded[field.key] ?? .array([]), creating: true).json
        }
        draft = seeded
    }

    private func participates(_ field: FieldDescriptor) -> Bool {
        isCreate
            ? field.inCreate && (createFields?.contains(field.key) ?? true)
            : field.inUpdate && (updateFields?.contains(field.key) ?? true)

    }

    private func imageField(_ key: String) -> Bool {
        guard let field = descriptor.field(key) else { return false }
        return participates(field)
    }

    private static func codes(_ ids: [ImageCode]) -> JSONValue {
        .array(ids.map { .string($0.rawValue) })
    }
}
