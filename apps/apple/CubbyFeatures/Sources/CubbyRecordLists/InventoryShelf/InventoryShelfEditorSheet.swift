#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import CubbyRecordWorkflows
    import SwiftUI

    enum InventoryShelfEditSection: Equatable {
        case identity, maker, color, size, notes, tags, reminder(tag: String), discard

        var isCorrection: Bool {
            switch self {
            case .identity, .maker, .color, .size: true
            case .notes, .tags, .reminder, .discard: false
            }
        }

        func title(isApparel: Bool) -> String {
            switch self {
            case .identity: isApparel ? "Title & type" : "Title"
            case .maker: "Maker"
            case .color: "Color"
            case .size: "Size"
            case .notes: isApparel ? "Fit notes" : "Stock notes"
            case .tags: "Stock tags"
            case .reminder: "Tag reminder"
            case .discard: "Mark as discarded"
            }
        }

        func reminder(in item: InventoryShelfItem) -> InventoryShelfReminder? {
            guard case .reminder(let tag) = self else { return nil }
            return item.care.reminders.first { $0.tag == tag }
        }

        func isEditable(for item: InventoryShelfItem) -> Bool {
            guard item.canEdit else { return false }
            switch self {
            case .identity, .maker, .color: return item.owner != nil
            case .size: return item.owner != nil && item.isApparel
            case .discard: return item.owner != nil && item.isPieceStock
            case .notes, .tags, .reminder: return true
            }
        }
    }

    struct InventoryShelfEditorRequest: Identifiable {
        let id = UUID()
        let item: InventoryShelfItem
        let section: InventoryShelfEditSection
    }

    struct InventoryShelfEditorSheet: View {
        @Environment(AppModel.self) private var appModel
        @Environment(\.dismiss) private var dismiss
        @FocusState private var textFocused: Bool

        let request: InventoryShelfEditorRequest
        let writes: InventoryShelfWriteModel
        let choices: InventoryShelfOutChoices?

        @State private var current: InventoryShelfItem
        @State private var draft: Draft
        @State private var showingMakerPicker = false
        @State private var confirmingShared = false
        @State private var dismissal = DraftDismissalState()
        @State private var pending: EditInventoryShelfInput?
        @State private var failure: ErrorDiagnostic?
        @State private var needsRefresh = false
        @State private var isRefreshing = false
        @State private var reviewedRefresh = false
        @State private var selectedTag: String?
        @State private var customTag = ""
        @State private var customTags: Set<String> = []

        private struct Draft: Equatable {
            var title: String
            var type: String?
            var maker: EntityPick?
            var primary: String?
            var secondary: String?
            var size: String
            var notes: String
            var tags: InventoryShelfMarkerSelection
            var hasReminder: Bool
            var reminder: Date
            var separate = false
            var separateTitle = ""
            var quantity = 1

            init(_ item: InventoryShelfItem, section: InventoryShelfEditSection) {
                title = item.title
                type = item.type?.rawValue
                maker = item.maker.map { EntityPick(id: $0.id, title: $0.name) }
                primary = item.colorFamily?.rawValue
                secondary = item.secondaryColorFamily?.rawValue
                size = item.size ?? ""
                notes = item.care.notes ?? ""
                tags = InventoryShelfMarkerSelection(groups: item.care.groups, stock: item.quantity)
                let linked = section.reminder(in: item)
                hasReminder = linked != nil
                reminder = linked?.dueDate.flatMap { HouseholdDay.date(from: $0.rawValue) } ?? .now
            }
        }

        init(
            request: InventoryShelfEditorRequest, writes: InventoryShelfWriteModel,
            choices: InventoryShelfOutChoices?
        ) {
            self.request = request
            self.writes = writes
            self.choices = choices
            _current = State(initialValue: request.item)  // state-init-ok: editor opens on a stock snapshot
            let initialDraft = Draft(request.item, section: request.section)
            _draft = State(initialValue: initialDraft)  // state-init-ok: sheet draft
        }

        private var section: InventoryShelfEditSection { request.section }
        private var title: String { section.title(isApparel: current.isApparel) }
        private var linkedReminder: InventoryShelfReminder? { section.reminder(in: current) }
        private var canSetReminderDate: Bool {
            guard let linkedReminder else { return true }
            return current.owner != nil && !linkedReminder.done && linkedReminder.dueDate != nil
        }
        private var quantity: Int { Int(exactly: current.quantity) ?? 0 }
        private var cleanTitle: String { draft.title.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var cleanSize: String { draft.size.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var cleanNotes: String { draft.notes.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var separateTitle: String {
            draft.separateTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        private var canSeparate: Bool {
            current.isApparel && (hasSharedImpact || quantity > 1) && current.isPieceStock
                && current.care.groups.isEmpty && current.care.notes == nil && current.care.reminders.isEmpty
        }
        private var hasSharedImpact: Bool {
            section.isCorrection && current.sharedImpact.otherOwnerQuantity > 0
        }
        private var needsSharedConfirmation: Bool { hasSharedImpact && !draft.separate }
        private var isSaving: Bool { writes.isWriting || isRefreshing }
        private var canSave: Bool {
            section.isEditable(for: current) && !needsRefresh && !isSaving && change() != nil
        }
        private var dirty: Bool {
            if section.isCorrection && draft.separate { return true }
            return switch section {
            case .identity: draft.title != request.item.title || draft.type != request.item.type?.rawValue
            case .maker: draft.maker?.id != request.item.maker?.id
            case .color:
                draft.primary != request.item.colorFamily?.rawValue
                    || draft.secondary != request.item.secondaryColorFamily?.rawValue
            case .size: draft.size != (request.item.size ?? "")
            case .notes: draft.notes != (request.item.care.notes ?? "")
            case .tags: draft.tags != tags(of: current) || !customTag.isEmpty
            case .reminder:
                draft.hasReminder != (linkedReminder != nil)
                    || (draft.hasReminder && canSetReminderDate && reminderDay != linkedReminder?.dueDate)
            case .discard: false
            }
        }
        private var reminderDay: PlainDate {
            PlainDate(rawValue: HouseholdDay.string(for: draft.reminder))
        }

        var body: some View {
            NavigationStack {
                Form {
                    if let failure { failureSection(failure) }
                    if reviewedRefresh { reviewedValues }
                    fields
                    if section.isCorrection, canSeparate || hasSharedImpact { impactSection }
                }
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .defaultFocus($textFocused, section == .identity || section == .size || section == .notes)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") {
                            dismissal.request(isDirty: dirty, isSaving: isSaving, dismiss: dismiss)
                        }
                        .disabled(isSaving)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        if isSaving {
                            LoadingIndicator.spinner(
                                label: isRefreshing ? "Refreshing stock" : "Saving changes")
                        } else {
                            Button(
                                saveLabel,
                                role: section == .discard ? .destructive : nil
                            ) {
                                textFocused = false
                                if needsSharedConfirmation {
                                    confirmingShared = true
                                } else {
                                    Task { await save(confirmedShared: false) }
                                }
                            }
                            .disabled(!canSave)
                        }
                    }
                }
                .sheet(isPresented: $showingMakerPicker) {
                    EntityPickerSheet(target: .vendor, selected: draft.maker.map { [$0.id] } ?? []) { picks in
                        if let pick = picks.first { draft.maker = pick }
                    }
                }
                .alert("Update shared product?", isPresented: $confirmingShared) {
                    Button("Cancel", role: .cancel) {}
                    Button("Update shared product") {
                        Task { await save(confirmedShared: true) }
                    }
                } message: {
                    Text(impactText)
                }
                .draftDismissal(
                    $dismissal, isDirty: dirty, isSaving: isSaving, confirmInteractiveDismissal: true
                ) { dismiss() }
            }
        }

        @ViewBuilder
        private var fields: some View {
            switch section {
            case .identity:
                Section {
                    if !draft.separate {
                        TextField("Title", text: $draft.title)
                            .focused($textFocused)
                    }
                    if current.isApparel {
                        Picker("Garment type", selection: $draft.type) {
                            options(
                                choices?.types.map(\.rawValue)
                                    ?? InventoryShelfGarmentType.allCases.map(\.rawValue),
                                selected: draft.type, emptyLabel: "Unknown")
                        }
                    }
                }
            case .maker:
                Section {
                    Button {
                        showingMakerPicker = true
                    } label: {
                        LabeledContent("Choose maker", value: draft.maker?.title ?? "Unknown")
                    }
                    if draft.maker != nil {
                        Button("Clear maker", role: .destructive) { draft.maker = nil }
                    }
                }
            case .color:
                Section {
                    let colors =
                        choices?.colors.map(\.rawValue) ?? InventoryShelfColorFamily.allCases.map(\.rawValue)
                    Picker("Main color", selection: $draft.primary) {
                        options(colors, selected: draft.primary, emptyLabel: "Unknown")
                    }
                    .onChange(of: draft.primary) { _, color in
                        if color == nil || color == draft.secondary { draft.secondary = nil }
                    }
                    if draft.primary != nil {
                        Picker("Secondary color", selection: $draft.secondary) {
                            options(
                                colors.filter { $0 != draft.primary }, selected: draft.secondary,
                                emptyLabel: "None")
                        }
                    }
                    if let original = request.item.colorway {
                        LabeledContent("Original colorway", value: original)
                    }
                }
            case .size:
                Section {
                    TextField("Size on the garment", text: $draft.size)
                        .focused($textFocused)
                }
            case .notes:
                Section {
                    TextField(
                        current.isApparel ? "How this garment fits" : "Notes about this stock",
                        text: $draft.notes, axis: .vertical
                    )
                    .lineLimit(4...12)
                    .focused($textFocused)
                }
            case .tags:
                tagFields
            case .reminder(let tag):
                Section {
                    LabeledContent("Stock tag", value: tag)
                    Toggle("Linked reminder", isOn: $draft.hasReminder)
                    if draft.hasReminder {
                        if canSetReminderDate {
                            DatePicker("Due date", selection: $draft.reminder, displayedComponents: .date)
                                .environment(\.timeZone, HouseholdDay.timeZone)
                        } else if let linkedReminder {
                            LabeledContent("Task", value: reminderStatus(linkedReminder))
                        }
                    }
                } footer: {
                    Text(
                        linkedReminder == nil
                            ? "Adds a task assigned to you."
                            : "Detaching the reminder keeps the task in Tasks.")
                }
            case .discard:
                Section {
                    LabeledContent("Item", value: current.title)
                    if quantity > 1 {
                        Stepper(
                            "Pieces discarded: \(draft.quantity)", value: $draft.quantity, in: 1...quantity)
                    }
                } footer: {
                    Text(
                        draft.quantity == 1
                            ? "Confirm after the piece has left. Cubby will record the exit and subtract one piece from stock."
                            : "Confirm after the pieces have left. Cubby will record the exit and subtract \(draft.quantity) pieces from stock."
                    )
                }
            }
        }

        @ViewBuilder
        private func options(_ values: [String], selected: String?, emptyLabel: String) -> some View {
            Text(emptyLabel).tag(nil as String?)
            if let selected, !values.contains(selected) { Text(selected).tag(String?.some(selected)) }
            ForEach(values, id: \.self) { Text($0).tag(String?.some($0)) }
        }

        private var saveLabel: String {
            if section == .discard { return "Confirm discard" }
            if case .reminder = section, !draft.hasReminder { return "Detach reminder" }
            return "Save"
        }

        private var tagFields: some View {
            let applied = draft.tags.tags
            let presets = current.tagPresets.filter { !applied.contains($0) }
            let custom = customTags.union(tags(of: current).tags).subtracting(applied).subtracting(presets)
                .sorted()
            let normalized = InventoryShelfMarkerSelection.normalizedTag(customTag)
            let detaching = current.care.reminders.filter { !applied.contains($0.tag) }.map(\.tag)
            return Group {
                Section {
                    Picker("Tag", selection: $selectedTag) {
                        Text("Choose a tag").tag(nil as String?)
                        if !applied.isEmpty {
                            Section("Applied") {
                                ForEach(applied, id: \.self) { tag in
                                    let count = Int(exactly: draft.tags.quantity(tag: tag)) ?? 0
                                    Text(current.isPieceStock && quantity > 1 ? "\(tag) (\(count))" : tag)
                                        .tag(String?.some(tag))
                                }
                            }
                        }
                        if !presets.isEmpty {
                            Section("Presets") {
                                ForEach(presets, id: \.self) { Text($0).tag(String?.some($0)) }
                            }
                        }
                        if !custom.isEmpty {
                            Section("Other tags") {
                                ForEach(custom, id: \.self) { Text($0).tag(String?.some($0)) }
                            }
                        }
                    }
                    TextField("Custom tag", text: $customTag)
                        .submitLabel(.done)
                        .onSubmit { selectCustomTag(normalized) }
                    Button("Use custom tag") { selectCustomTag(normalized) }
                        .disabled(normalized.isEmpty || normalized.utf16.count > 120)
                }
                if let selectedTag {
                    Section {
                        if current.isPieceStock && quantity > 1 {
                            ForEach(draft.tags.overlaps(for: selectedTag)) { overlap in
                                if let count = Int(exactly: overlap.taggedQuantity),
                                    let total = Int(exactly: overlap.totalQuantity), total > 0
                                {
                                    let peers =
                                        overlap.otherTags.isEmpty
                                        ? "No other tags"
                                        : overlap.otherTags.formatted(.list(type: .and))
                                    Stepper(value: tagQuantity(selectedTag, overlap: overlap), in: 0...total)
                                    {
                                        LabeledContent(peers, value: "\(count) of \(total)")
                                    }
                                    .accessibilityValue("\(count) of \(total) tagged")
                                }
                            }
                        } else {
                            Toggle(
                                "Apply to this entry",
                                isOn: Binding(
                                    get: { draft.tags.quantity(tag: selectedTag) > 0 },
                                    set: { draft.tags.setWholeEntry($0, tag: selectedTag) }
                                ))
                        }
                    } header: {
                        Text(selectedTag)
                    } footer: {
                        if !detaching.isEmpty {
                            Text(
                                "Clearing \(detaching.formatted(.list(type: .and))) detaches the linked tasks. The tasks stay in Tasks."
                            )
                        } else if current.isPieceStock && quantity > 1 {
                            Text("Choose how many pieces in each group carry this tag.")
                        } else if !current.isPieceStock {
                            Text("Tags apply to the full measured amount.")
                        }
                    }
                }
            }
        }

        private func selectCustomTag(_ tag: String) {
            guard !tag.isEmpty, tag.utf16.count <= 120 else { return }
            customTags.insert(tag)
            selectedTag = tag
            if !current.isPieceStock || quantity == 1 { draft.tags.setWholeEntry(true, tag: tag) }
            customTag = ""
        }

        private func tagQuantity(
            _ tag: String, overlap: InventoryShelfMarkerSelection.Overlap
        ) -> Binding<Int> {
            Binding(
                get: {
                    draft.tags.overlaps(for: tag)
                        .first { $0.otherTags == overlap.otherTags }
                        .flatMap { Int(exactly: $0.taggedQuantity) } ?? 0
                },
                set: { draft.tags.setQuantity(Double($0), tag: tag, alongside: overlap.otherTags) }
            )
        }

        private var impactSection: some View {
            Section {
                if canSeparate {
                    Toggle("Separate the corrected pieces", isOn: $draft.separate)
                    if draft.separate {
                        TextField("Name of distinct product", text: $draft.separateTitle)
                        if quantity > 1 {
                            Stepper(
                                "Pieces to separate: \(draft.quantity)", value: $draft.quantity,
                                in: 1...quantity)
                        }
                    }
                }
            } footer: {
                if draft.separate {
                    Text(
                        "Creates a product variant with this name and the corrected facts. Original evidence stays with the existing variant."
                    )
                } else if hasSharedImpact {
                    Text(impactText)
                }
            }
        }

        private var impactText: String {
            let names = current.sharedImpact.otherOwners.map(\.name).formatted(.list(type: .and))
            let summary = "This also updates the product for stock held by other owners."
            if names.isEmpty { return summary }
            return "\(summary) Affected owners include \(names)."
        }

        private func failureSection(_ diagnostic: ErrorDiagnostic) -> some View {
            Section {
                Label("Couldn’t save \(title.lowercased())", icon: .warning)
                    .foregroundStyle(CubbyTokens.warningInk)
                DiagnosticMessage(diagnostic: diagnostic)
                if needsRefresh {
                    Button("Refresh stock") { Task { await reload() } }
                        .disabled(isSaving)
                }
            }
        }

        @ViewBuilder
        private var reviewedValues: some View {
            Section("Latest saved values") {
                switch section {
                case .identity:
                    LabeledContent("Title", value: current.title)
                    if current.isApparel {
                        LabeledContent("Type", value: current.type?.rawValue ?? "Unknown")
                    }
                case .maker:
                    LabeledContent("Maker", value: current.maker?.name ?? "Unknown")
                case .color:
                    LabeledContent("Main color", value: current.colorFamily?.rawValue ?? "Unknown")
                    LabeledContent("Secondary color", value: current.secondaryColorFamily?.rawValue ?? "None")
                case .size:
                    LabeledContent("Size", value: current.size ?? "Unknown")
                case .notes:
                    Text(current.care.notes ?? "No saved notes")
                case .tags:
                    Text(
                        "Stock changed while you were editing. Review the latest tag groups and reapply your changes."
                    )
                case .reminder:
                    Text(linkedReminder.map(reminderStatus) ?? "No reminder")
                case .discard:
                    LabeledContent("In stock", value: inventoryShelfPieceCount(current.quantity))
                }
            }
        }

        private func tags(of item: InventoryShelfItem) -> InventoryShelfMarkerSelection {
            InventoryShelfMarkerSelection(groups: item.care.groups, stock: item.quantity)
        }

        private func reminderStatus(_ reminder: InventoryShelfReminder) -> String {
            if reminder.done { return "Done" }
            return reminder.dueDate.map { ValueFormat.plainDate($0.rawValue) } ?? "No due date"
        }

        private func change(confirmedShared: Bool = false) -> EditInventoryShelfInputChange? {
            if section.isCorrection {
                return correction(confirmedShared: confirmedShared).map(
                    EditInventoryShelfInputChange.correction)
            }
            switch section {
            case .notes:
                guard cleanNotes.utf16.count <= 4000, cleanNotes != (current.care.notes ?? ""), dirty
                else { return nil }
                return .notes(.init(notes: cleanNotes.isEmpty ? nil : cleanNotes))
            case .tags:
                guard customTag.isEmpty, draft.tags != tags(of: current) else { return nil }
                return .tags(.init(groups: draft.tags.groups))
            case .reminder(let tag):
                if !draft.hasReminder {
                    guard linkedReminder != nil else { return nil }
                    return .reminder(.init(tag: tag, dueDate: nil))
                }
                guard canSetReminderDate, reminderDay != linkedReminder?.dueDate,
                    tags(of: current).quantity(tag: tag) > 0
                else { return nil }
                return .reminder(.init(tag: tag, dueDate: reminderDay))
            case .discard:
                guard current.isPieceStock, draft.quantity > 0, draft.quantity <= quantity else { return nil }
                return .discard(.init(quantity: draft.quantity))
            case .identity, .maker, .color, .size:
                return nil
            }
        }

        private func correction(confirmedShared: Bool) -> InventoryShelfCorrection? {
            guard dirty else { return nil }
            if draft.separate,
                (!canSeparate || draft.quantity > quantity || separateTitle.isEmpty
                    || separateTitle.utf16.count > 240)
            {
                return nil
            }
            var correction = InventoryShelfCorrection(
                title: draft.separate ? separateTitle : nil,
                confirmShared: confirmedShared ? true : nil,
                separateQuantity: draft.separate ? draft.quantity : nil
            )
            var modified = draft.separate
            let original = request.item
            switch section {
            case .identity:
                guard draft.separate || (!cleanTitle.isEmpty && cleanTitle.utf16.count <= 240) else {
                    return nil
                }
                if !draft.separate, cleanTitle != original.title, cleanTitle != current.title {
                    correction.title = cleanTitle
                    modified = true
                }
                if current.isApparel, draft.type != original.type?.rawValue,
                    draft.type != current.type?.rawValue || draft.separate
                {
                    correction.type = .value(draft.type.map(InventoryShelfGarmentType.init(rawValue:)))
                    modified = true
                }
            case .maker:
                if draft.maker?.id != original.maker?.id,
                    draft.maker?.id != current.maker?.id || draft.separate
                {
                    correction.makerId = .value(draft.maker?.id)
                    modified = true
                }
            case .color:
                if draft.primary != original.colorFamily?.rawValue,
                    draft.primary != current.colorFamily?.rawValue || draft.separate
                {
                    correction.colorFamily = .value(
                        draft.primary.map(InventoryShelfColorFamily.init(rawValue:)))
                    if draft.primary == nil { correction.secondaryColorFamily = .value(nil) }
                    modified = true
                }
                if draft.secondary != original.secondaryColorFamily?.rawValue,
                    draft.secondary != current.secondaryColorFamily?.rawValue || draft.separate
                {
                    correction.secondaryColorFamily = .value(
                        draft.secondary.map(InventoryShelfColorFamily.init(rawValue:)))
                    modified = true
                }
            case .size:
                guard cleanSize.utf16.count <= 120 else { return nil }
                if cleanSize != (original.size ?? ""), cleanSize != (current.size ?? "") || draft.separate {
                    correction.size = .value(cleanSize.isEmpty ? nil : cleanSize)
                    modified = true
                }
            default:
                break
            }
            return modified ? correction : nil
        }

        private func save(confirmedShared: Bool) async {
            guard section.isEditable(for: current), !needsRefresh, !isSaving,
                let change = change(confirmedShared: confirmedShared)
            else { return }
            let previous = pending
            let retryID = previous.flatMap {
                $0.change == change && $0.version == current.version ? $0.requestId : nil
            }
            let input = EditInventoryShelfInput(
                inventoryId: current.id, version: current.version,
                requestId: retryID ?? UUID().uuidString, change: change
            )
            pending = input
            failure = nil
            do {
                let message =
                    switch section {
                    case .discard: "Discard recorded"
                    case .reminder: draft.hasReminder ? "Reminder saved" : "Reminder detached"
                    case .tags: "Tags saved"
                    default: draft.separate ? "Garment separated and saved" : "Item updated"
                    }
                try await writes.save(input, message: message, app: appModel)
                dismiss()
            } catch {
                failure =
                    appModel.handleInlineError(error, context: "Save inventory item")
                    ?? .from(message: error.userMessage)
                needsRefresh = (error as? CubbyAPIError)?.isStaleInventory == true
            }
        }

        private func reload() async {
            guard !isSaving else { return }
            isRefreshing = true
            defer { isRefreshing = false }
            do {
                let latest = try await appModel.client.inventoryShelf(
                    InventoryShelfQuery.input(for: current.id, scope: .all))
                guard let updated = latest.items.first else {
                    failure = .from(message: "This item is no longer in stock.")
                    return
                }
                guard section.isEditable(for: updated) else {
                    failure = .from(message: "You no longer have permission to make this edit.")
                    return
                }
                current = updated
                pending = nil
                draft.quantity = min(draft.quantity, max(1, quantity))
                if section == .tags { draft.tags = tags(of: updated) }
                if case .reminder = section {
                    let latestDraft = Draft(updated, section: section)
                    draft.hasReminder = latestDraft.hasReminder
                    draft.reminder = latestDraft.reminder
                }
                if !canSeparate { draft.separate = false }
                failure = nil
                needsRefresh = false
                reviewedRefresh = true
            } catch {
                failure =
                    appModel.handleInlineError(error, context: "Refresh inventory item")
                    ?? .from(message: error.userMessage)
            }
        }
    }
#endif
