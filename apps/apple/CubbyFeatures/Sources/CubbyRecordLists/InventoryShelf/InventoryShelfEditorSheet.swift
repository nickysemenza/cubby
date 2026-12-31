import CubbyKit
import Foundation

nonisolated enum InventoryShelfSizeScale {
    static let defaultScales = ["US", "US W", "US M", "EU", "IT", "UK"]

    private static let canonicalPrefixes: [String: String] = [
        "us": "US",
        "usa": "US",
        "us w": "US W",
        "us m": "US M",
        "eu": "EU",
        "eur": "EU",
        "it": "IT",
        "ita": "IT",
        "uk": "UK",
        "fr": "FR",
        "fra": "FR",
        "au": "AU",
        "aus": "AU",
        "de": "DE",
        "jp": "JP",
        "jpn": "JP",
        "cm": "CM",
    ]

    private static let leadingPattern =
        #"^(us\s+[wm](?=\s+\S|\s*[:#-])|usa|us|eur|eu|ita|it|uk|fra|fr|aus|au|de|jpn|jp|cm)(?=\s|$|[:#-])"#

    private static func matchLeading(in raw: String) -> (canonical: String, rest: String)? {
        let leadingTrimmed = String(raw.drop(while: \.isWhitespace))
        let trimmed = leadingTrimmed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // Disambiguate clothing "US M" (scale US, size M) from an empty-field
        // prefix "US M " (trailing space right after tapping US M) or "US W".
        if let bareRegex = try? NSRegularExpression(
            pattern: #"^(us\s+m\s+|us\s+w\s*)$"#, options: [.caseInsensitive]),
            bareRegex.firstMatch(
                in: leadingTrimmed,
                range: NSRange(leadingTrimmed.startIndex..., in: leadingTrimmed)) != nil
        {
            let collapsed =
                trimmed
                .split(whereSeparator: \.isWhitespace)
                .joined(separator: " ")
                .lowercased()
            return (canonicalPrefixes[collapsed] ?? trimmed.uppercased(), "")
        }

        guard
            let regex = try? NSRegularExpression(
                pattern: leadingPattern, options: [.caseInsensitive]),
            let match = regex.firstMatch(
                in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)),
            let prefixRange = Range(match.range(at: 1), in: trimmed),
            let fullRange = Range(match.range(at: 0), in: trimmed)
        else { return nil }
        let rawPrefix = trimmed[prefixRange]
            .split(whereSeparator: \.isWhitespace)
            .joined(separator: " ")
            .lowercased()
        let canonical = canonicalPrefixes[rawPrefix] ?? String(trimmed[prefixRange]).uppercased()
        var rest = String(trimmed[fullRange.upperBound...])
        while let first = rest.first, first.isWhitespace || first == ":" || first == "#" || first == "-" {
            rest.removeFirst()
        }
        return (canonical, rest)
    }

    static func activeChip(in value: String, chips: [String] = defaultScales) -> String? {
        guard let match = matchLeading(in: value) else { return nil }
        return chips.first { $0 == match.canonical }
    }

    /// Apply or toggle a leading scale chip without losing widths, fractions, clothing size M, or secondary parts.
    static func apply(_ scale: String, to current: String) -> String {
        if let match = matchLeading(in: current) {
            if match.canonical == scale {
                return match.rest
            }
            return match.rest.isEmpty ? "\(scale) " : "\(scale) \(match.rest)"
        }
        let trimmed = current.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "\(scale) " : "\(scale) \(trimmed)"
    }
}

nonisolated enum InventoryShelfEditSection: Equatable {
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

    static func canProposeReminderDate(_ linked: InventoryShelfReminder?) -> Bool {
        guard let linked else { return true }
        // The write validates both the assignee and the actor's receipt for the linked Task's revision.
        return !linked.done && linked.dueDate != nil
    }

    func canSeparate(_ item: InventoryShelfItem) -> Bool {
        isCorrection && item.isApparel && item.isPieceStock
            && Int(exactly: item.quantity) != nil
            && (item.sharedImpact.otherOwnerQuantity > 0 || item.quantity > 1)
            && item.care.groups.isEmpty && item.care.notes == nil && item.care.reminders.isEmpty
    }

    func ownershipConfirmationFingerprint(for item: InventoryShelfItem) -> String? {
        switch self {
        case .notes, .reminder:
            return item.canEdit && item.owner != nil ? item.ownershipEvidenceFingerprint : nil
        case .identity, .maker, .color, .size, .tags, .discard:
            return nil
        }
    }

    func canOpenEditor(for item: InventoryShelfItem) -> Bool {
        isEditable(for: item) && ownershipConfirmationFingerprint(for: item) == nil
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

nonisolated struct InventoryShelfEditorRequest: Identifiable {
    let id = UUID()
    let item: InventoryShelfItem
    let section: InventoryShelfEditSection

    enum RefreshBlocker: Equatable {
        case stockOrAccessChanged
        case splitUnavailable
        case tagBaselineChanged

        var message: String {
            switch self {
            case .stockOrAccessChanged: "This stock or your access changed. Reopen the item to continue."
            case .splitUnavailable:
                "This stock can no longer be split as requested. Reopen the item to review it."
            case .tagBaselineChanged:
                "Stock or saved tags changed. Review your pending tags here, then reopen the item to reapply them."
            }
        }
    }

    var refreshScope: InventoryShelfScope { item.owner == nil ? .household : .me }

    func refreshBlocker(updated: InventoryShelfItem?, splitQuantity: Int?) -> RefreshBlocker? {
        guard let updated, updated.id == item.id, item.owner?.id == updated.owner?.id,
            section.canOpenEditor(for: updated)
        else { return .stockOrAccessChanged }
        if case .reminder = section, !matchesCareContext(updated) { return .stockOrAccessChanged }
        if let splitQuantity, !section.canSeparate(updated) || Double(splitQuantity) > updated.quantity {
            return .splitUnavailable
        }
        return nil
    }

    static func refreshedTags(
        draft: InventoryShelfMarkerSelection, previous: InventoryShelfMarkerSelection,
        latest: InventoryShelfMarkerSelection, sameStock: Bool = true
    ) -> InventoryShelfMarkerSelection? {
        if draft == previous { return latest }
        guard sameStock else { return nil }
        if latest == previous || latest == draft { return draft }
        return nil
    }

    func matchesCareContext(_ updated: InventoryShelfItem) -> Bool {
        guard updated.id == item.id, updated.productId == item.productId, updated.owner?.id == item.owner?.id
        else { return false }
        if case .reminder(let tag) = section {
            return updated.care.groups.contains { $0.tags.contains(tag) }
                && section.reminder(in: item)?.id == section.reminder(in: updated)?.id
        }
        return true
    }

    static func ownershipDestination(in result: JSONValue) -> InventoryEntryCode? {
        guard let entries = result["entries"]?.arrayValue, entries.count == 1,
            let code = entries.first?.stringValue,
            let prefix = EntityCatalog[.inventory].shortcodePrefix, code.hasPrefix(prefix)
        else { return nil }
        let body = code.dropFirst(prefix.count)
        guard body.range(of: #"\A[A-Z0-9]+\z"#, options: .regularExpression) != nil else { return nil }
        return InventoryEntryCode(code)
    }

    func confirmedOwnershipItem(_ updated: InventoryShelfItem?, destination: InventoryEntryCode)
        -> InventoryShelfItem?
    {
        guard section.ownershipConfirmationFingerprint(for: item) != nil, let updated,
            updated.id == destination, updated.productId == item.productId,
            updated.owner?.id == item.owner?.id,
            section.canOpenEditor(for: updated)
        else { return nil }
        if destination != item.id && updated.location.id != item.location.id { return nil }
        return updated
    }

    func confirmedEditorItem(_ updated: InventoryShelfItem?) -> InventoryShelfItem? {
        guard let updated = confirmedOwnershipItem(updated, destination: item.id),
            matchesCareContext(updated)
        else { return nil }
        return updated
    }
}

#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyRecordWorkflows
    import SwiftUI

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
        @State private var refreshBlocker: InventoryShelfEditorRequest.RefreshBlocker?
        @State private var selectedTag: String?
        @State private var customTag = ""
        @State private var customTags: Set<String> = []

        private struct Draft: Equatable {
            var title: String
            var type: String?
            var maker: EntityPick?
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

        private var requiresReopen: Bool { refreshBlocker != nil }
        private var section: InventoryShelfEditSection { request.section }
        private var title: String { section.title(isApparel: current.isApparel) }
        private var linkedReminder: InventoryShelfReminder? { section.reminder(in: current) }
        private var canSetReminderDate: Bool {
            InventoryShelfEditSection.canProposeReminderDate(linkedReminder)
        }
        private var quantity: Int { Int(exactly: current.quantity) ?? 0 }
        private var editsTagCounts: Bool { current.isPieceStock && quantity > 1 }
        private var cleanTitle: String { draft.title.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var cleanSize: String { draft.size.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var cleanNotes: String { draft.notes.trimmingCharacters(in: .whitespacesAndNewlines) }
        private var separateTitle: String {
            draft.separateTitle.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        private var canSeparate: Bool { section.canSeparate(current) }
        private var hasSharedImpact: Bool {
            section.isCorrection && current.sharedImpact.otherOwnerQuantity > 0
        }
        private var needsSharedConfirmation: Bool { hasSharedImpact && !draft.separate }
        private var isSaving: Bool { writes.isWriting || isRefreshing }
        private var canSave: Bool {
            section.canOpenEditor(for: current) && !requiresReopen && !needsRefresh && !isSaving
                && change() != nil
        }
        private var dirty: Bool {
            if section.isCorrection && draft.separate { return true }
            return switch section {
            case .identity: draft.title != request.item.title || draft.type != request.item.type?.rawValue
            case .maker: draft.maker?.id != request.item.maker?.id
            case .size: draft.size != (request.item.size ?? "")
            case .notes: draft.notes != (request.item.care.notes ?? "")
            case .tags: draft.tags != tags(of: current) || !customTag.isEmpty
            case .reminder:
                draft.hasReminder != (linkedReminder != nil)
                    || (draft.hasReminder && canSetReminderDate && reminderDay != linkedReminder?.dueDate)
            case .color, .discard: false
            }
        }
        private var reminderDay: PlainDate {
            PlainDate(rawValue: HouseholdDay.string(for: draft.reminder))
        }

        var body: some View {
            if section == .color {
                ProductColorEditorSheet(
                    productID: request.item.productId,
                    productNote: hasSharedImpact ? impactText : nil
                ) { undo in
                    writes.colorSaved(for: request.item.id, undo: undo, app: appModel)
                }
            } else {
                stockEditor
            }
        }

        private var stockEditor: some View {
            NavigationStack {
                Form {
                    if let failure { failureSection(failure) }
                    if !requiresReopen {
                        if reviewedRefresh { reviewedValues }
                        fields
                        if section.isCorrection, canSeparate || hasSharedImpact { impactSection }
                    } else if refreshBlocker == .tagBaselineChanged {
                        Section("Pending tags") {
                            if draft.tags.tags.isEmpty { Text("Remove all tags") }
                            ForEach(draft.tags.groups, id: \.tags) { group in
                                LabeledContent(
                                    group.tags.formatted(.list(type: .and)),
                                    value: group.quantity.formatted())
                            }
                            if !customTag.isEmpty { Text(customTag) }
                        }
                        .textSelection(.enabled)
                    }
                }
                .navigationTitle(title)
                .navigationBarTitleDisplayMode(.inline)
                .defaultFocus($textFocused, section == .identity || section == .size || section == .notes)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(requiresReopen ? "Close" : "Cancel") {
                            dismissal.request(isDirty: dirty, isSaving: isSaving, dismiss: dismiss)
                        }
                        .disabled(isSaving)
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        if isSaving {
                            LoadingIndicator.spinner(
                                label: isRefreshing ? "Refreshing stock" : "Saving changes")
                        } else if !requiresReopen {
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
                    $dismissal, isDirty: dirty, isSaving: isSaving,
                    confirmInteractiveDismissal: true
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
                EmptyView()
            case .size:
                Section {
                    TextField("Size on the label (e.g. M, US 7.5, IT 38)", text: $draft.size)
                        .focused($textFocused)
                    sizeScaleStrip
                    if !cleanSize.isEmpty {
                        Button("Clear size", role: .destructive) { draft.size = "" }
                    }
                } footer: {
                    Text("Tap a scale to prefix or swap it while keeping widths and fractions.")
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

        private var sizeScaleStrip: some View {
            let scales =
                choices?.sizeScales.isEmpty == false
                ? (choices?.sizeScales ?? InventoryShelfSizeScale.defaultScales)
                : InventoryShelfSizeScale.defaultScales
            let active = InventoryShelfSizeScale.activeChip(in: draft.size, chips: scales)
            return ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.xs) {
                    ForEach(scales, id: \.self) { scale in
                        let selected = active == scale
                        Button {
                            draft.size = InventoryShelfSizeScale.apply(scale, to: draft.size)
                        } label: {
                            InventoryShelfPill(
                                title: scale,
                                selected: selected,
                                monospaced: true
                            )
                        }
                        .buttonStyle(.plain)
                        .accessibilityAddTraits(selected ? .isSelected : [])
                        .accessibilityLabel("Size scale \(scale)")
                    }
                }
            }
            .scrollIndicators(.hidden)
        }

        private var saveLabel: String {
            if section == .discard { return "Confirm discard" }
            if case .reminder = section, !draft.hasReminder { return "Detach reminder" }
            return "Save"
        }

        private var tagFields: some View {
            let saved = tags(of: current).tags
            let suggestions = current.tagPresets.filter { !saved.contains($0) }
            let custom = customTags.subtracting(saved).subtracting(suggestions).sorted()
            let available = saved + suggestions + custom
            let normalized = InventoryShelfMarkerSelection.normalizedTag(customTag)
            let detaching = current.care.reminders.map(\.tag).filter { draft.tags.quantity(tag: $0) == 0 }
            return Group {
                if !available.isEmpty {
                    Section {
                        ForEach(available, id: \.self) { tag in
                            if editsTagCounts {
                                countedTagRow(tag)
                            } else {
                                wholeEntryTagRow(tag)
                            }
                        }
                    } footer: {
                        if let first = detaching.first {
                            if detaching.count == 1 {
                                Text("Clearing \(first) detaches its reminder. The task stays in Tasks.")
                            } else {
                                Text(
                                    "Clearing \(detaching.formatted(.list(type: .and))) detaches their reminders. The tasks stay in Tasks."
                                )
                            }
                        } else if !current.isPieceStock {
                            Text("Tags apply to the full measured amount.")
                        }
                    }
                }
                Section {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        TextField("Custom tag", text: $customTag)
                            .focused($textFocused)
                            .submitLabel(.done)
                            .onSubmit { addCustomTag(normalized) }
                        Button {
                            addCustomTag(normalized)
                        } label: {
                            Label("Add", icon: .add)
                        }
                        .buttonStyle(.borderless)
                        .disabled(normalized.isEmpty || normalized.utf16.count > 120)
                    }
                }
            }
            .disabled(isSaving)
        }

        private func wholeEntryTagRow(_ tag: String) -> some View {
            let applied = draft.tags.quantity(tag: tag) > 0
            return Button {
                draft.tags.setWholeEntry(!applied, tag: tag)
            } label: {
                HStack {
                    Text(tag).foregroundStyle(CubbyTokens.foreground)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Image(applied ? .checkboxChecked : .checkbox)
                        .foregroundStyle(applied ? CubbyTokens.interaction : CubbyTokens.foregroundSecondary)
                        .accessibilityHidden(true)
                }
                .contentShape(.rect)
            }
            .accessibilityAddTraits(applied ? .isSelected : [])
        }

        private func countedTagRow(_ tag: String) -> some View {
            let count = Int(exactly: draft.tags.quantity(tag: tag)) ?? 0
            return DisclosureGroup(
                isExpanded: Binding(
                    get: { selectedTag == tag },
                    set: { expanded in
                        if expanded {
                            selectedTag = tag
                        } else if selectedTag == tag {
                            selectedTag = nil
                        }
                    }
                )
            ) {
                ForEach(draft.tags.overlaps(for: tag)) { overlap in
                    if let tagged = Int(exactly: overlap.taggedQuantity),
                        let total = Int(exactly: overlap.totalQuantity), total > 0
                    {
                        let peers =
                            overlap.otherTags.isEmpty
                            ? "No other tags"
                            : overlap.otherTags.formatted(.list(type: .and))
                        Stepper(value: tagQuantity(tag, overlap: overlap), in: 0...total) {
                            LabeledContent(peers, value: "\(tagged) of \(total)")
                        }
                        .accessibilityValue("\(tagged) of \(total) tagged")
                    }
                }
            } label: {
                LabeledContent(tag, value: "\(count) of \(quantity)")
                    .accessibilityValue("\(count) of \(quantity) tagged")
            }
        }

        private func addCustomTag(_ tag: String) {
            guard !tag.isEmpty, tag.utf16.count <= 120 else { return }
            customTags.insert(tag)
            if editsTagCounts {
                selectedTag = tag
            } else {
                draft.tags.setWholeEntry(true, tag: tag)
            }
            customTag = ""
            textFocused = false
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
                if needsRefresh && !requiresReopen {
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
                    EmptyView()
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
            switch section {
            case .identity, .maker, .color, .size:
                return correction(confirmedShared: confirmedShared).map(
                    EditInventoryShelfInputChange.correction)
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
            guard section.canOpenEditor(for: current), !requiresReopen, !needsRefresh, !isSaving,
                let change = change(confirmedShared: confirmedShared)
            else { return }
            let input = EditInventoryShelfInput.retryable(
                inventoryID: current.id, version: current.version, change: change, previous: pending)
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
            guard !Task.isCancelled, !requiresReopen, !isSaving else { return }
            isRefreshing = true
            defer { isRefreshing = false }
            do {
                let latest = try await appModel.client.inventoryShelf(
                    InventoryShelfQuery.input(for: current.id, scope: request.refreshScope))
                try Task.checkCancellation()
                let updated = latest.items.first
                if let blocker = request.refreshBlocker(
                    updated: updated, splitQuantity: draft.separate ? draft.quantity : nil)
                {
                    failure = .from(message: blocker.message)
                    pending = nil
                    refreshBlocker = blocker
                    return
                }
                guard let updated else { return }
                pending = nil
                if section == .tags {
                    guard
                        let refreshed = InventoryShelfEditorRequest.refreshedTags(
                            draft: draft.tags, previous: tags(of: current), latest: tags(of: updated),
                            sameStock: current.productId == updated.productId)
                    else {
                        let blocker = InventoryShelfEditorRequest.RefreshBlocker.tagBaselineChanged
                        failure = .from(message: blocker.message)
                        refreshBlocker = blocker
                        return
                    }
                    draft.tags = refreshed
                }
                current = updated
                draft.quantity = min(draft.quantity, max(1, quantity))
                failure = nil
                needsRefresh = false
                reviewedRefresh = true
            } catch {
                guard !Task.isCancelled else { return }
                failure =
                    appModel.handleInlineError(error, context: "Refresh inventory item")
                    ?? .from(message: error.userMessage)
            }
        }
    }

    extension EditInventoryShelfInput {
        static func retryable(
            inventoryID: InventoryEntryCode, version: String, change: EditInventoryShelfInputChange,
            previous: EditInventoryShelfInput?
        ) -> EditInventoryShelfInput {
            let retryID = previous.flatMap {
                $0.inventoryId == inventoryID && $0.version == version && $0.change == change
                    ? $0.requestId : nil
            }
            return EditInventoryShelfInput(
                inventoryId: inventoryID, version: version,
                requestId: retryID ?? UUID().uuidString, change: change)
        }
    }
#endif
