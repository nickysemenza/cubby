import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// What the editor is producing: an existing source's related record (today's flow), a type's own
/// `createSelf` record (no source), or a chooser among the `createRelated` routes that target a
/// picked type (Garden entry ← Location/Planting, Meal ← Recipe) plus that type's own `createSelf`
/// route as a fallback when the user fills in no reference.
enum PhotoRelatedCreateEditorMode {
    case createRelated(option: PhotoDestinationOption, source: EntityRow)
    case createSelf(option: PhotoDestinationOption)
    case createTarget(
        descriptor: EntityDescriptor, candidates: [PhotoDestinationOption],
        fallback: PhotoDestinationOption?)
}

/// Stages a manifest-declared related record without calling the ordinary entity create endpoint.
/// The generic field controls still own validation and reference picking; the resulting body is
/// handed back to the import transaction so the record and its photos commit together.
struct PhotoRelatedCreateEditor: View {
    let mode: PhotoRelatedCreateEditorMode
    let captureDate: Date?
    let heroItems: [PhotoSelectionItem]
    let importManifest: PhotoImportManifest
    /// The chosen option, its source (`nil` for `createSelf`, or an unresolved `createTarget`),
    /// and the create body.
    let onDraft: (PhotoDestinationOption, EntityRow?, [String: JSONValue]) -> Void
    /// Pushed inside the Assign sheet's navigation stack rather than presented as its own sheet.
    var embedded = false
    /// Extra starting values (the Assign sheet's quick-create name), applied over the bindings.
    var prefill: [String: JSONValue] = [:]

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.developerOverlays) private var developerOverlays
    @State private var model: GenericEntityEditModel?
    @State private var draftDismissal = DraftDismissalState()
    @State private var pickedTitles: [String: String] = [:]
    /// A2: reverse-geocodes `heroItems.first` for the capture-date provenance caption's city.
    @State private var provenance = PhotoCaptureProvenance()

    private var descriptor: EntityDescriptor {
        switch mode {
        case .createRelated(let option, _): option.descriptor
        case .createSelf(let option): option.descriptor
        case .createTarget(let descriptor, _, _): descriptor
        }
    }

    /// The known source record: only `createRelated` has one. `createSelf` has none by schema;
    /// `createTarget`'s reference is only a typed id (see `referenceFields`), not a resolved row.
    private var source: EntityRow? {
        if case .createRelated(_, let row) = mode { return row }
        return nil
    }

    /// Every binding across the mode's route(s), merged: `createTarget` prefills whichever
    /// constant/capture-date fields its candidates (and fallback) share, while leaving each
    /// candidate's own reference field open for the user (see `renders`).
    private var effectiveBindings: [PhotoCreateBinding] {
        switch mode {
        case .createRelated(let option, _): option.route.bindings
        case .createSelf(let option): option.route.bindings
        case .createTarget(_, let candidates, let fallback):
            candidates.flatMap(\.route.bindings) + (fallback?.route.bindings ?? [])
        }
    }

    /// `createTarget`'s reference fields: each candidate `createRelated` route's source-id
    /// binding field, paired with the route filling it in chooses. Sorted for determinism.
    private var referenceFields: [(field: String, option: PhotoDestinationOption)] {
        guard case .createTarget(_, let candidates, _) = mode else { return [] }
        return candidates.compactMap { option in
            option.route.bindings.first {
                $0.source == .sourceId || $0.source == .sourceIdList
            }.map { ($0.field, option) }
        }.sorted { $0.field < $1.field }
    }

    private var referenceFieldHint: String {
        let labels = referenceFields.compactMap { descriptor.field($0.field)?.label }
        guard !labels.isEmpty else {
            return "Fill in a reference to create this \(descriptor.singular.lowercased())."
        }
        return
            "Fill in \(labels.joined(separator: " or ")) to create this \(descriptor.singular.lowercased())."
    }

    /// `createTarget`'s route, chosen by whichever reference field the user filled in, else the
    /// fallback `createSelf` route when none is filled; `nil` disables Continue.
    private func chosenTargetOption(in model: GenericEntityEditModel) -> PhotoDestinationOption? {
        guard case .createTarget(_, _, let fallback) = mode else { return nil }
        for (field, option) in referenceFields where referenceID(model.draft[field]) != nil {
            return option
        }
        return fallback
    }

    private func canSave(_ model: GenericEntityEditModel) -> Bool {
        guard model.canSave else { return false }
        if case .createTarget = mode { return chosenTargetOption(in: model) != nil }
        return true
    }

    /// A lightweight row for the reference the user typed/picked, good enough for `stageCreate`'s
    /// bookkeeping (title, id) — `createTarget` never loads the full referenced record.
    private func referenceRow(
        for option: PhotoDestinationOption, model: GenericEntityEditModel
    ) -> EntityRow? {
        guard let field = referenceFields.first(where: { $0.option.id == option.id })?.field,
            let id = referenceID(model.draft[field])
        else { return nil }
        return EntityRow(
            id: id,
            title: pickedTitles[id] ?? appModel.referenceTitles.name(for: option.route.source, id: id)
                ?? EntityCatalog[option.route.source].linkedRecordLabel,
            subtitle: nil, imageURL: nil,
            raw: .object([field: model.draft[field] ?? .string(id)]))
    }

    private func referenceID(_ value: JSONValue?) -> String? {
        if let id = value?.stringValue, !id.isEmpty { return id }
        return value?.arrayValue?.compactMap(\.stringValue).first { !$0.isEmpty }
    }

    var body: some View {
        Group {
            if embedded {
                content
            } else {
                NavigationStack { content }.nativeSheet(.editor)
            }
        }
        .draftDismissal(
            $draftDismissal, isDirty: model?.isDirty ?? false, isSaving: false,
            confirmInteractiveDismissal: true
        ) { dismiss() }
        .task {
            guard model == nil else { return }
            let created = GenericEntityEditModel(
                descriptor: descriptor,
                mode: .create(prefill: createPrefill()),
                client: appModel.client,
                suppressDefaultKeys: captureDateBoundKeys)
            model = created
        }
        .task(id: heroItems.first?.id) {
            guard let item = heroItems.first else { return }
            await provenance.resolve(id: item.id, location: item.location)
        }
    }

    private var content: some View {
        Group {
            if let model {
                VStack(spacing: 0) {
                    if !heroItems.isEmpty {
                        PhotoImportHero(items: heroItems, heightCap: (120, 0.14))
                    }
                    if developerOverlays { PhotoAnalysisDisclosure(manifest: importManifest) }
                    Form {
                        Section {
                            Label(
                                "Continue adds the photos with this new \(descriptor.singular.lowercased()). You can undo right after.",
                                icon: .security
                            )
                            .foregroundStyle(.secondary)
                        }
                        if case .createTarget = mode, chosenTargetOption(in: model) == nil {
                            Section {
                                Label(referenceFieldHint, icon: .info)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        ForEach(model.sections) { section in
                            let fields = section.fields.compactMap(descriptor.field).filter(renders)
                            if !fields.isEmpty {
                                if let title = section.title {
                                    Section(title) {
                                        editorFields(fields, model: model)
                                    }
                                } else {
                                    editorFields(fields, model: model)
                                }
                            }
                        }
                    }
                    .formStyle(.grouped)
                    .keyboardDismissBar()
                }
            } else {
                LoadingIndicator.screen(label: "Preparing \(descriptor.singular)")
            }
        }
        .navigationTitle("New \(descriptor.singular)")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .toolbar {
            ToolbarItem(placement: .cancellationAction) {
                Button("Cancel") {
                    draftDismissal.request(isDirty: model?.isDirty ?? false, dismiss: dismiss)
                }
            }
            ToolbarItem(placement: .confirmationAction) {
                Button("Continue") {
                    guard let model, canSave(model) else { return }
                    switch mode {
                    case .createRelated(let option, let row):
                        onDraft(option, row, model.createBody())
                    case .createSelf(let option):
                        onDraft(option, nil, model.createBody())
                    case .createTarget:
                        guard let chosen = chosenTargetOption(in: model) else { return }
                        onDraft(chosen, referenceRow(for: chosen, model: model), model.createBody())
                    }
                    dismiss()
                }
                .disabled(!(model.map(canSave) ?? false))
                .accessibilityIdentifier("photos.destination.create.continue")
            }
        }
    }

    /// The caption under a capture-date-bound field once there's a date to attribute it to and
    /// the person hasn't overridden it — never keys off the field or entity's name (A2).
    private func editorFields(_ fields: [FieldDescriptor], model: GenericEntityEditModel) -> some View {
        ForEach(fields, id: \.key) { field in
            if let caption = provenanceCaption(for: field, model: model) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    EntityFieldControl(field: field, model: model, pickedTitles: $pickedTitles)
                    Text(caption).font(.caption).foregroundStyle(.secondary)
                }
            } else {
                // Unwrapped, so a structured field keeps its one Form row per input.
                EntityFieldControl(field: field, model: model, pickedTitles: $pickedTitles)
            }
        }
    }

    private func provenanceCaption(for field: FieldDescriptor, model: GenericEntityEditModel) -> String? {
        guard let captureDate, captureDateBoundKeys.contains(field.key), !model.isEdited(field.key)
        else { return nil }
        let result = heroItems.first.flatMap { provenance.result(for: $0.id) }
        return PhotoCaptureProvenance.caption(
            capturedAt: captureDate, timeZone: result?.timeZone, city: result?.city)
    }

    private func renders(_ field: FieldDescriptor) -> Bool {
        PhotoCreateForm.renders(field, bindings: effectiveBindings, source: source, captureDate: captureDate)
    }

    private func createPrefill() -> [String: JSONValue] {
        PhotoCreateForm.createPrefill(bindings: effectiveBindings, source: source, captureDate: captureDate)
            .merging(prefill) { bound, _ in bound }
    }

    /// Fields a `capture-date` binding controls (A1): when `captureDate` is nil, `createPrefill`
    /// leaves these unset and the field must come up genuinely empty, never silently defaulted
    /// to today via `FieldDescriptor.initial` — the person must supply a real date.
    private var captureDateBoundKeys: Set<String> {
        Set(effectiveBindings.filter { $0.source == .captureDate }.map(\.field))
    }
}
