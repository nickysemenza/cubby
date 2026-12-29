#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import CubbyRecordWorkflows
    import SwiftUI

    enum WardrobeEditSection {
        case identity, maker, color, size, fitNotes, markers, reminder, discard

        var title: String {
            switch self {
            case .identity: "Title & type"
            case .maker: "Maker"
            case .color: "Color"
            case .size: "Size"
            case .fitNotes: "Fit notes"
            case .markers: "Garment markers"
            case .reminder: "Tailoring reminder"
            case .discard: "Mark as discarded"
            }
        }

        var isCorrection: Bool {
            switch self {
            case .identity, .maker, .color, .size: true
            case .fitNotes, .markers, .reminder, .discard: false
            }
        }
    }

    struct WardrobeEditorRequest: Identifiable {
        let id = UUID()
        let item: WardrobeItem
        let section: WardrobeEditSection
    }

    struct WardrobeEditorSheet: View {
        @Environment(AppModel.self) private var appModel
        @Environment(\.dismiss) private var dismiss
        @FocusState private var textFocused: Bool

        let request: WardrobeEditorRequest
        let writes: WardrobeWriteModel
        let choices: WardrobeOutChoices?

        @State private var current: WardrobeItem
        @State private var draft: Draft
        @State private var showingMakerPicker = false
        @State private var confirmingShared = false
        @State private var dismissal = DraftDismissalState()
        @State private var pending: EditWardrobeInput?
        @State private var failure: ErrorDiagnostic?
        @State private var needsRefresh = false
        @State private var isRefreshing = false
        @State private var reviewedRefresh = false

        private struct Draft: Equatable {
            var title: String
            var type: String?
            var maker: EntityPick?
            var primary: String?
            var secondary: String?
            var size: String
            var notes: String
            var markers: WardrobeMarkerSelection
            var hasReminder: Bool
            var reminder: Date
            var separate = false
            var separateTitle = ""
            var quantity = 1

            init(_ item: WardrobeItem) {
                title = item.title
                type = item.type?.rawValue
                maker = item.maker.map { EntityPick(id: $0.id, title: $0.name) }
                primary = item.colorFamily?.rawValue
                secondary = item.secondaryColorFamily?.rawValue
                size = item.size ?? ""
                notes = item.care.fitNotes ?? ""
                markers = WardrobeMarkerSelection(
                    tailoring: item.care.tailoringCount,
                    discard: item.care.discardCount,
                    both: item.care.bothCount
                )
                hasReminder = item.care.reminder != nil
                reminder =
                    item.care.reminder?.dueDate.flatMap { HouseholdDay.date(from: $0.rawValue) } ?? .now
            }
        }

        init(request: WardrobeEditorRequest, writes: WardrobeWriteModel, choices: WardrobeOutChoices?) {
            self.request = request
            self.writes = writes
            self.choices = choices
            _current = State(initialValue: request.item)  // state-init-ok: editor opens on a stock snapshot
            _draft = State(initialValue: Draft(request.item))  // state-init-ok: sheet draft
        }

        private var section: WardrobeEditSection { request.section }
        private var quantity: Int { Int(exactly: current.quantity) ?? 0 }
        private var cleanTitle: String { draft.title.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var cleanSize: String { draft.size.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var cleanNotes: String { draft.notes.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var separateTitle: String {
            draft.separateTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        private var canSeparate: Bool {
            (hasSharedImpact || quantity > 1) && current.isPieceStock && current.care.tailoringCount == 0
                && current.care.discardCount == 0
                && current.care.fitNotes == nil && current.care.reminder == nil
        }
        private var hasSharedImpact: Bool {
            section.isCorrection && current.sharedImpact.otherOwnerQuantity > 0
        }
        private var needsSharedConfirmation: Bool { hasSharedImpact && !draft.separate }
        private var isSaving: Bool { writes.isWriting || isRefreshing }
        private var canSave: Bool { current.canEdit && !needsRefresh && !isSaving && change() != nil }
        private var dirty: Bool {
            if section.isCorrection && draft.separate { return true }
            return switch section {
            case .identity: draft.title != request.item.title || draft.type != request.item.type?.rawValue
            case .maker: draft.maker?.id != request.item.maker?.id
            case .color:
                draft.primary != request.item.colorFamily?.rawValue
                    || draft.secondary != request.item.secondaryColorFamily?.rawValue
            case .size: draft.size != (request.item.size ?? "")
            case .fitNotes: draft.notes != (request.item.care.fitNotes ?? "")
            case .markers: draft.markers != markers(of: request.item)
            case .reminder:
                draft.hasReminder != (request.item.care.reminder != nil)
                    || (draft.hasReminder && reminderDay != request.item.care.reminder?.dueDate)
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
                .navigationTitle(section.title)
                .navigationBarTitleDisplayMode(.inline)
                .defaultFocus($textFocused, section == .identity || section == .size || section == .fitNotes)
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
                                label: isRefreshing ? "Refreshing garment" : "Saving garment")
                        } else {
                            Button(
                                section == .discard ? "Confirm discard" : "Save",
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
                    Picker("Garment type", selection: $draft.type) {
                        options(
                            choices?.types.map(\.rawValue) ?? WardrobeGarmentType.allCases.map(\.rawValue),
                            selected: draft.type, emptyLabel: "Unknown")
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
                        choices?.colors.map(\.rawValue) ?? WardrobeColorFamily.allCases.map(\.rawValue)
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
            case .fitNotes:
                Section {
                    TextField("How this garment fits", text: $draft.notes, axis: .vertical)
                        .lineLimit(4...12)
                        .focused($textFocused)
                }
            case .markers:
                markerFields
            case .reminder:
                Section {
                    Toggle("Tailoring reminder", isOn: $draft.hasReminder)
                    if draft.hasReminder {
                        DatePicker("Due date", selection: $draft.reminder, displayedComponents: .date)
                            .environment(\.timeZone, HouseholdDay.timeZone)
                    }
                } footer: {
                    Text("Adds a task for the garment’s owner.")
                }
            case .discard:
                Section {
                    LabeledContent("Garment", value: current.title)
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

        private var markerFields: some View {
            Section {
                if quantity == 1 {
                    Toggle(
                        "Needs tailoring",
                        isOn: Binding(
                            get: { draft.markers.tailoring != 0 },
                            set: { markerCount(\.tailoring).wrappedValue = $0 ? 1 : 0 }
                        )
                    )
                    Toggle(
                        "To discard",
                        isOn: Binding(
                            get: { draft.markers.discard != 0 },
                            set: { markerCount(\.discard).wrappedValue = $0 ? 1 : 0 }
                        )
                    )
                } else if quantity > 1 {
                    Stepper(
                        "Need tailoring: \(draft.markers.tailoring)",
                        value: markerCount(\.tailoring), in: 0...quantity
                    )
                    Stepper(
                        "To discard: \(draft.markers.discard)",
                        value: markerCount(\.discard), in: 0...quantity
                    )
                    Stepper(
                        "With both markers: \(draft.markers.both)",
                        value: $draft.markers.both,
                        in: draft.markers.overlapRange(stock: quantity)
                    )
                }
            } footer: {
                Text(
                    quantity == 1
                        ? "Marked pieces stay in stock."
                        : "Marked pieces stay in stock. Clear a marker by setting its count to zero."
                )
            }
        }

        private func markerCount(_ keyPath: WritableKeyPath<WardrobeMarkerSelection, Int>) -> Binding<Int> {
            Binding(
                get: { draft.markers[keyPath: keyPath] },
                set: { value in
                    draft.markers[keyPath: keyPath] = value
                    constrainOverlap()
                }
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
            let count = wardrobePieceCount(current.sharedImpact.otherOwnerQuantity)
            if names.isEmpty {
                return "This also changes the shared product for \(count) outside your wardrobe."
            }
            return
                "This also changes the shared product for \(count) outside your wardrobe. Affected owners include \(names)."
        }

        private func failureSection(_ diagnostic: ErrorDiagnostic) -> some View {
            Section {
                Label("Couldn’t save \(section.title.lowercased())", icon: .warning)
                    .foregroundStyle(CubbyTokens.warningInk)
                DiagnosticMessage(diagnostic: diagnostic)
                if needsRefresh {
                    Button("Refresh garment") { Task { await reload() } }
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
                    LabeledContent("Type", value: current.type?.rawValue ?? "Unknown")
                case .maker:
                    LabeledContent("Maker", value: current.maker?.name ?? "Unknown")
                case .color:
                    LabeledContent("Main color", value: current.colorFamily?.rawValue ?? "Unknown")
                    LabeledContent("Secondary color", value: current.secondaryColorFamily?.rawValue ?? "None")
                case .size:
                    LabeledContent("Size", value: current.size ?? "Unknown")
                case .fitNotes:
                    Text(current.care.fitNotes ?? "No fit notes")
                case .markers:
                    LabeledContent("Need tailoring", value: current.care.tailoringCount.formatted())
                    LabeledContent("To discard", value: current.care.discardCount.formatted())
                    LabeledContent("With both markers", value: current.care.bothCount.formatted())
                case .reminder:
                    Text(
                        current.care.reminder.map { reminder in
                            reminder.dueDate.map { ValueFormat.plainDate($0.rawValue) } ?? "No due date"
                        }
                            ?? "No reminder")
                case .discard:
                    LabeledContent("In stock", value: wardrobePieceCount(current.quantity))
                }
            }
        }

        private func constrainOverlap() {
            draft.markers.constrainOverlap(stock: quantity)
        }

        private func markers(of item: WardrobeItem) -> WardrobeMarkerSelection {
            WardrobeMarkerSelection(
                tailoring: item.care.tailoringCount,
                discard: item.care.discardCount,
                both: item.care.bothCount
            )
        }

        private func change(confirmedShared: Bool = false) -> EditWardrobeInputChange? {
            if section.isCorrection {
                return correction(confirmedShared: confirmedShared).map(EditWardrobeInputChange.correction)
            }
            switch section {
            case .fitNotes:
                guard cleanNotes.utf16.count <= 4000, cleanNotes != (current.care.fitNotes ?? ""), dirty
                else { return nil }
                return .fitNotes(.init(notes: cleanNotes.isEmpty ? nil : cleanNotes))
            case .markers:
                guard current.isPieceStock, draft.markers.isValid(stock: quantity),
                    draft.markers != markers(of: current), dirty
                else { return nil }
                return .actions(
                    .init(
                        tailoringCount: draft.markers.tailoring, discardCount: draft.markers.discard,
                        bothCount: draft.markers.both))
            case .reminder:
                let dueDate = draft.hasReminder ? reminderDay : nil
                guard dueDate != current.care.reminder?.dueDate, dirty,
                    dueDate == nil || current.care.tailoringCount > 0
                else { return nil }
                return .reminder(.init(dueDate: dueDate))
            case .discard:
                guard current.isPieceStock, draft.quantity > 0, draft.quantity <= quantity else { return nil }
                return .discard(.init(quantity: draft.quantity))
            case .identity, .maker, .color, .size:
                return nil
            }
        }

        private func correction(confirmedShared: Bool) -> WardrobeCorrection? {
            guard dirty else { return nil }
            if draft.separate,
                (!canSeparate || draft.quantity > quantity || separateTitle.isEmpty
                    || separateTitle.utf16.count > 240)
            {
                return nil
            }
            var correction = WardrobeCorrection(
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
                if draft.type != original.type?.rawValue,
                    draft.type != current.type?.rawValue || draft.separate
                {
                    correction.type = .value(draft.type.map(WardrobeGarmentType.init(rawValue:)))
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
                    correction.colorFamily = .value(draft.primary.map(WardrobeColorFamily.init(rawValue:)))
                    if draft.primary == nil { correction.secondaryColorFamily = .value(nil) }
                    modified = true
                }
                if draft.secondary != original.secondaryColorFamily?.rawValue,
                    draft.secondary != current.secondaryColorFamily?.rawValue || draft.separate
                {
                    correction.secondaryColorFamily = .value(
                        draft.secondary.map(WardrobeColorFamily.init(rawValue:)))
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
            guard current.canEdit, !needsRefresh, !isSaving,
                let change = change(confirmedShared: confirmedShared)
            else { return }
            let previous = pending
            let retryID = previous.flatMap {
                $0.change == change && $0.version == current.version ? $0.requestId : nil
            }
            let input = EditWardrobeInput(
                inventoryId: current.id, version: current.version,
                requestId: retryID ?? UUID().uuidString, change: change
            )
            pending = input
            failure = nil
            do {
                let message =
                    switch section {
                    case .discard: "Discard recorded"
                    case .reminder: draft.hasReminder ? "Reminder saved" : "Reminder cleared"
                    default: draft.separate ? "Garment separated and saved" : "Garment updated"
                    }
                try await writes.save(input, message: message, app: appModel)
                dismiss()
            } catch {
                failure =
                    appModel.handleInlineError(error, context: "Save Wardrobe garment")
                    ?? .from(message: error.userMessage)
                needsRefresh = (error as? CubbyAPIError)?.isStaleInventory == true
            }
        }

        private func reload() async {
            guard !isSaving else { return }
            isRefreshing = true
            defer { isRefreshing = false }
            do {
                let latest = try await appModel.client.wardrobe(
                    WardrobeQuery.input(for: current.id, scope: .me))
                guard let updated = latest.items.first else {
                    failure = .from(message: "This garment is no longer in stock.")
                    return
                }
                guard updated.canEdit else {
                    failure = .from(message: "Only the current owner can edit this garment.")
                    return
                }
                current = updated
                pending = nil
                draft.quantity = min(draft.quantity, max(1, quantity))
                draft.markers.tailoring = min(draft.markers.tailoring, quantity)
                draft.markers.discard = min(draft.markers.discard, quantity)
                constrainOverlap()
                if !canSeparate { draft.separate = false }
                failure = nil
                needsRefresh = false
                reviewedRefresh = true
            } catch {
                failure =
                    appModel.handleInlineError(error, context: "Refresh Wardrobe garment")
                    ?? .from(message: error.userMessage)
            }
        }
    }
#endif
