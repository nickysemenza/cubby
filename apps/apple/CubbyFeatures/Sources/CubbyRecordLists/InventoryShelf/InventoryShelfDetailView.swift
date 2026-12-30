#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import CubbyRecordUI
    import CubbyRecordWorkflows
    import SwiftUI

    struct InventoryShelfDetailView: View {
        @Environment(AppModel.self) private var appModel
        @Environment(\.dismiss) private var dismiss

        let writes: InventoryShelfWriteModel
        let filterMaker: (InventoryShelfMaker) -> Void
        let scope: InventoryShelfScope
        let showsWardrobeActions: Bool
        @State private var item: InventoryShelfItem
        @State private var currentID: InventoryEntryCode
        @State private var choices: InventoryShelfOutChoices?
        @State private var openedRecord: RecordSelection?
        @State private var edit: InventoryShelfEditorRequest?
        @State private var isAvailable = true
        @State private var isRefreshing = false
        @State private var loadError: String?
        @State private var seenWrite = 0
        @State private var showingCategoryPresets = false
        @State private var fullStockRow: EntityRow?
        @State private var stockActionsRevision = 0
        @State private var refreshRevision = 0
        @State private var isLoadingStockActions = false
        @State private var stockActionsError: String?
        @State private var stockActions = RecordActionPresenter(entity: .inventory)
        @State private var pendingClear: EditInventoryShelfInput?
        @State private var clearError: ErrorDiagnostic?
        @State private var ownershipConfirmation: InventoryShelfEditorRequest?
        @State private var isConfirmingOwnership = false
        @State private var showingMergedOwnership = false
        @State private var ownershipError: ErrorDiagnostic?

        init(
            initial: InventoryShelfItem, choices: InventoryShelfOutChoices?, scope: InventoryShelfScope,
            writes: InventoryShelfWriteModel,
            filterMaker: @escaping (InventoryShelfMaker) -> Void, showsWardrobeActions: Bool = false
        ) {
            self.writes = writes
            self.filterMaker = filterMaker
            self.scope = scope
            self.showsWardrobeActions = showsWardrobeActions
            _item = State(initialValue: initial)  // state-init-ok: navigation snapshot
            _currentID = State(initialValue: initial.id)  // state-init-ok: follows the record through a split
            _choices = State(initialValue: choices)  // state-init-ok: refreshed alongside the item
            _seenWrite = State(initialValue: writes.revision)  // state-init-ok: latest write at entry
        }

        private var canEdit: Bool {
            item.canEdit && isAvailable && !isRefreshing && loadError == nil
                && !writes.isWriting && !isConfirmingOwnership
        }

        private var tagSelection: InventoryShelfMarkerSelection {
            InventoryShelfMarkerSelection(groups: item.care.groups, stock: item.quantity)
        }

        private var canEditHiddenColor: Bool {
            !item.isApparel && item.color.displayName == nil
                && canEdit && InventoryShelfEditSection.color.isEditable(for: item)
        }

        private var canEditCategoryPresets: Bool { canEdit && item.category != nil }

        private var canDiscard: Bool {
            canEdit && InventoryShelfEditSection.discard.isEditable(for: item)
        }

        /// Families behind a maker's own color name. A color named after its family needs no gloss.
        private var colorFamilies: String? {
            let families = item.color.families.map(\.rawValue)
            guard !families.isEmpty, let name = item.color.name,
                name.caseInsensitiveCompare(families.joined(separator: " / ")) != .orderedSame
            else { return nil }
            return families.joined(separator: " · ")
        }

        var body: some View {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.lg) {
                    recognition
                    if let loadError {
                        InlineLoadFailure(diagnostic: .from(message: loadError), isRetrying: isRefreshing) {
                            await refresh()
                        }
                    }
                    if isConfirmingOwnership { LoadingIndicator.spinner(label: "Confirming ownership") }
                    if let ownershipError { DiagnosticMessage(diagnostic: ownershipError) }
                    if isAvailable {
                        if showsWardrobeActions, item.isApparel {
                            WardrobeGarmentActions(item: item, isOwnScope: scope == .me)
                        }
                        if !item.isApparel { stockLocation }
                        attributes
                        stock
                    } else {
                        CubbyEmptyState("This item is no longer in this inventory view", icon: .inventory)
                    }
                    linkedRecords
                }
                .padding(CubbyTokens.Space.xl)
                .frame(maxWidth: 530)
                .frame(maxWidth: .infinity)
            }
            .background(CubbyTokens.canvas)
            .navigationTitle(item.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar(removing: .title)
            .toolbar {
                if canEditHiddenColor || canEditCategoryPresets || canDiscard {
                    ToolbarItem(placement: .topBarTrailing) {
                        Menu("More", systemImage: CubbyIcon.more.systemName) {
                            if canEditHiddenColor {
                                Button("Edit color", systemImage: CubbyIcon.edit.systemName) {
                                    edit = InventoryShelfEditorRequest(item: item, section: .color)
                                }
                            }
                            if canEditCategoryPresets {
                                Button("Edit category tag presets", systemImage: CubbyIcon.tags.systemName) {
                                    showingCategoryPresets = true
                                }
                            }
                            if canDiscard { discardButton }
                        }
                    }
                }
            }
            .cubbyScreen()
            .navigationDestination(item: $openedRecord) { record in
                RouteDestinationView(route: .entityDetail(record.key, id: record.id))
            }
            .task { await loadStockActions() }
            .refreshable { await refresh() }
            .reloadsForEntityChanges(of: [.inventory, .product, .productCategory, .vendor, .task]) {
                if seenWrite != writes.revision {
                    seenWrite = writes.revision
                    if let event = writes.event, event.source == currentID {
                        currentID = event.destination
                    }
                }
                await refresh()
            }
            .alert(
                "Confirm ownership",
                isPresented: Binding(
                    get: { ownershipConfirmation != nil },
                    set: { if !$0 { ownershipConfirmation = nil } }
                ),
                presenting: ownershipConfirmation
            ) { request in
                Button("Cancel", role: .cancel) {}
                Button("Confirm this is mine") {
                    Task { await confirmOwnership(for: request) }
                }
            } message: { _ in
                Text(
                    "A purchase suggests this item is yours. Confirm so later receipt changes won’t move your notes or reminders to someone else."
                )
            }
            .alert("Ownership confirmed", isPresented: $showingMergedOwnership) {
                Button("Review item", role: .cancel) {}
            } message: {
                Text(
                    "Cubby combined this item with another one you own at the same location. Review the combined quantity before editing notes or reminders."
                )
            }
            .sheet(item: $edit) { request in
                InventoryShelfEditorSheet(request: request, writes: writes, choices: choices)
            }
            .sheet(isPresented: $showingCategoryPresets) {
                if let category = item.category {
                    EntityEditorSheet(
                        key: .productCategory, mode: .update(id: category.id),
                        initialField: "inventoryTagPresets"
                    ) { _ in
                        appModel.recordEntityMutation(keys: [.productCategory])
                    }
                }
            }
            .recordActionPresentation(stockActions, onFinished: { _, _ in })
            .safeAreaInset(edge: .bottom, spacing: 0) { InventoryShelfNotice(writes: writes) }
        }

        private var recognition: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                InventoryShelfPhoto(item: item)
                if let type = item.type?.rawValue ?? item.category?.name {
                    Text(type)
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                Text(item.title)
                    .font(.cubbyHeadline)
                    .accessibilityAddTraits(.isHeader)
                if let maker = item.maker, isAvailable {
                    Button {
                        filterMaker(maker)
                        dismiss()
                    } label: {
                        InventoryShelfPill(title: maker.name, selected: true)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Filter inventory by \(maker.name)")
                }
            }
        }

        private var attributes: some View {
            VStack(alignment: .leading, spacing: 0) {
                if item.isApparel || InventoryShelfEditSection.identity.isEditable(for: item) {
                    editRow(
                        item.isApparel ? "Title & type" : "Title",
                        value: item.isApparel ? item.type?.rawValue : nil, section: .identity,
                        editLabel: item.isApparel ? nil : "Edit title")
                    Divider()
                }
                editRow("Maker", value: item.maker?.name, section: .maker)
                if item.isApparel || item.color.displayName != nil {
                    Divider()
                    editRow("Color", value: item.color.displayName, section: .color, color: item.color)
                    if let colorFamilies {
                        LabeledContent("Family", value: colorFamilies)
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                            .padding(.bottom, CubbyTokens.Space.sm)
                    }
                }
                if item.isApparel {
                    Divider()
                    editRow("Size", value: item.size, section: .size)
                    Divider()
                    editRow("Fit notes", value: item.care.notes, section: .notes)
                } else {
                    if !item.artists.isEmpty {
                        Divider()
                        LabeledContent("Artist", value: item.artists.formatted(.list(type: .and)))
                            .font(.subheadline)
                            .frame(minHeight: CubbyTokens.touchTarget)
                    }
                    if !item.productTags.isEmpty {
                        Divider()
                        LabeledContent("Product tags", value: item.productTags.formatted(.list(type: .and)))
                            .font(.subheadline)
                            .frame(minHeight: CubbyTokens.touchTarget)
                    }
                }
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
        }

        private var stockLocation: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Stock")
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    locationPath
                    LabeledContent("Amount", value: stockQuantity(item.quantity))
                        .font(.subheadline)
                        .frame(minHeight: CubbyTokens.touchTarget)
                    if let owner = item.owner {
                        LabeledContent("Owner", value: owner.name)
                            .font(.subheadline)
                    } else if item.canEdit {
                        LabeledContent("Owner", value: "Household")
                            .font(.subheadline)
                    }
                    let row = fullStockRow
                    let placement = ActionPlacement(
                        entity: EntityCatalog[.inventory], raw: row?.raw ?? [:],
                        availability: row?.actionAvailability)
                    ForEach(placement.actionBar.filter { $0.id == "moveTo" || $0.id == "adjustAmount" }) {
                        action in
                        Button {
                            if let row, case .plan(let plan) = action.kind {
                                stockActions.start(plan, row: row, appModel: appModel) { _, _ in }
                            }
                        } label: {
                            Label(action.label, icon: action.symbol)
                                .frame(minHeight: CubbyTokens.touchTarget)
                        }
                        .disabled(
                            !action.enabled || row == nil || isRefreshing || isLoadingStockActions
                                || stockActions.isBusy || loadError != nil)
                        if let reason = action.reason, !action.enabled {
                            Text(reason)
                                .font(.footnote)
                                .foregroundStyle(CubbyTokens.foregroundSecondary)
                        }
                    }
                    if let stockActionsError {
                        InlineLoadFailure(
                            diagnostic: .from(message: stockActionsError), isRetrying: isLoadingStockActions
                        ) { await loadStockActions() }
                    }
                }
                .padding(CubbyTokens.Space.md)
                .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
            }
        }

        private var locationPath: some View {
            let breadcrumbs: [RecordReference] = (fullStockRow?.raw["breadcrumb"]?.arrayValue ?? [])
                .compactMap { crumb in
                    guard crumb["entity"]?.stringValue == EntityKey.location.rawValue,
                        let id = crumb["id"]?.stringValue, let title = crumb["name"]?.stringValue
                    else { return nil }
                    return RecordReference(entity: .location, id: id, title: title)
                }
            let location = RecordReference(
                entity: .location, id: item.location.id.rawValue, title: item.location.name)
            let path =
                breadcrumbs.last?.targetID == location.targetID ? breadcrumbs : breadcrumbs + [location]
            return WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                ForEach(path, id: \.self) { reference in
                    HStack(spacing: CubbyTokens.Space.xs) {
                        if reference != path.first {
                            Image(.chevronRight)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .accessibilityHidden(true)
                        }
                        RecordReferenceLink(ref: reference, style: .field) {
                            openedRecord = RecordSelection(key: reference.entity, id: reference.targetID)
                        }
                        .font(.subheadline)
                    }
                }
            }
        }

        private var stock: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Stock tags", count: item.isApparel ? stockQuantity(item.quantity) : nil)
                VStack(alignment: .leading, spacing: 0) {
                    editRow(
                        "Tags", value: tagSelection.tags.isEmpty ? "None" : nil,
                        section: .tags, editLabel: "Edit stock tags")
                    if let clearError {
                        DiagnosticMessage(diagnostic: clearError)
                            .padding(.vertical, CubbyTokens.Space.xs)
                    }
                    ForEach(tagSelection.tags, id: \.self) { tag in
                        Divider()
                        tagRow(tag)
                    }
                    if item.isPieceStock, tagSelection.groups.contains(where: { $0.tags.count > 1 }) {
                        Divider()
                        tagOverlaps
                    }
                    if !item.isApparel {
                        Divider()
                        editRow("Stock notes", value: item.care.notes, section: .notes)
                    }
                    if canDiscard, tagSelection.quantity(tag: "To discard") > 0 {
                        Divider()
                        discardButton.frame(minHeight: CubbyTokens.touchTarget)
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.md)
                .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
            }
        }

        private var discardButton: some View {
            Button("Mark as discarded", systemImage: CubbyIcon.delete.systemName, role: .destructive) {
                edit = InventoryShelfEditorRequest(item: item, section: .discard)
            }
        }

        private func tagRow(_ tag: String) -> some View {
            let reminder = item.care.reminders.first { $0.tag == tag }
            let amount = tagSelection.quantity(tag: tag)
            return VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                LabeledContent(
                    tag, value: item.isPieceStock && item.quantity > 1 ? stockQuantity(amount) : ""
                )
                .font(.subheadline.weight(.medium))
                if let reminder {
                    Button {
                        openedRecord = RecordSelection(key: .task, id: reminder.id)
                    } label: {
                        Label(
                            reminderLabel(reminder),
                            icon: reminder.done ? .approve : .calendar)
                    }
                    .accessibilityHint("Opens the linked task")
                    .frame(minHeight: CubbyTokens.touchTarget)
                    if canEdit {
                        if reminder.done {
                            Button("Clear tag") { Task { await clearTag(tag) } }
                                .accessibilityLabel("Clear tag \(tag)")
                                .frame(minHeight: CubbyTokens.touchTarget)
                        }
                        reminderButton(
                            InventoryShelfEditSection.canProposeReminderDate(reminder)
                                ? "Edit reminder" : "Detach reminder", tag: tag)
                    }
                } else if canEdit {
                    reminderButton("Add reminder", tag: tag)
                }
            }
            .padding(.vertical, CubbyTokens.Space.sm)
        }

        private func reminderButton(_ title: String, tag: String) -> some View {
            Button(title) { beginEditing(.reminder(tag: tag)) }
                .accessibilityLabel("\(title) for \(tag)")
                .frame(minHeight: CubbyTokens.touchTarget)
        }

        private func reminderLabel(_ reminder: InventoryShelfReminder) -> String {
            if reminder.done { return "Reminder done" }
            if let dueDate = reminder.dueDate { return "Due \(ValueFormat.plainDate(dueDate.rawValue))" }
            return "Open reminder"
        }

        private var tagOverlaps: some View {
            let groups = tagSelection.groups
            let untagged = item.quantity - groups.reduce(0) { $0 + $1.quantity }
            return DisclosureGroup("Tag combinations") {
                ForEach(groups, id: \.tags) { group in
                    LabeledContent(
                        group.tags.formatted(.list(type: .and)), value: stockQuantity(group.quantity))
                }
                if untagged > 0 {
                    LabeledContent("No tags", value: stockQuantity(untagged))
                }
            }
            .font(.subheadline)
            .padding(.vertical, CubbyTokens.Space.sm)
        }

        private func stockQuantity(_ quantity: Double) -> String {
            if item.isPieceStock { return inventoryShelfPieceCount(quantity) }
            return inventoryShelfQuantity(quantity, unit: item.unit)
        }

        private var linkedRecords: some View {
            VStack(alignment: .leading, spacing: 0) {
                if let maker = item.maker {
                    recordButton("View full vendor", icon: .vendor, key: .vendor, id: maker.id)
                }
                if isAvailable {
                    recordButton(
                        "Open full inventory record", icon: .inventory, key: .inventory,
                        id: currentID.rawValue)
                }
                DisclosureGroup(item.isApparel ? "Garment records" : "Related records") {
                    if item.isApparel {
                        if let owner = item.owner {
                            LabeledContent("Owner", value: owner.name)
                                .frame(minHeight: CubbyTokens.touchTarget)
                        }
                        recordButton(
                            item.location.name, icon: .location, key: .location, id: item.location.id.rawValue
                        )
                    }
                    if item.sharedImpact.otherOwnerQuantity > 0 {
                        Text("Product edits also affect stock held by other owners.")
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.foregroundSecondary)
                    }
                    recordButton(
                        "Open full product record", icon: .product, key: .product, id: item.productId.rawValue
                    )
                    if let photo = item.cover {
                        recordButton("Open source photo", icon: .image, key: .image, id: photo.id.rawValue)
                    }
                }
                .padding(.vertical, CubbyTokens.Space.sm)
            }
        }

        private func recordButton(_ title: String, icon: CubbyIcon, key: EntityKey, id: String) -> some View {
            Button {
                openedRecord = RecordSelection(key: key, id: id)
            } label: {
                Label(title, icon: icon)
                    .frame(minHeight: CubbyTokens.touchTarget)
            }
        }

        @ViewBuilder
        private func editRow(
            _ title: String, value: String?, section: InventoryShelfEditSection,
            color: ProductColorFact? = nil, editLabel: String? = nil
        ) -> some View {
            let editable = canEdit && section.isEditable(for: item)
            let display = value.flatMap { $0.isEmpty ? nil : $0 }
            let rowTitle = editable ? editLabel ?? title : title
            let label = HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(rowTitle)
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                if let color, display != nil {
                    ColorSwatch(color, size: .small)
                        .alignmentGuide(.firstTextBaseline) { $0[.bottom] }
                }
                if let display {
                    Text(display)
                        .multilineTextAlignment(.trailing)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                } else if section != .tags && (section != .identity || item.isApparel) {
                    Text("—").foregroundStyle(CubbyTokens.foregroundSecondary)
                }
                if editable {
                    Image(.edit)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.interaction)
                        .accessibilityHidden(true)
                }
            }
            .font(.subheadline)
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(.rect)
            if editable {
                Button {
                    beginEditing(section)
                } label: {
                    label
                }
                .buttonStyle(.plain)
                .accessibilityLabel(editLabel ?? "Edit \(title.lowercased())")
                .accessibilityValue(display ?? "")
            } else {
                label.accessibilityElement(children: .combine)
            }
        }

        private func beginEditing(_ section: InventoryShelfEditSection) {
            guard canEdit, section.isEditable(for: item) else { return }
            ownershipError = nil
            let request = InventoryShelfEditorRequest(item: item, section: section)
            if section.ownershipConfirmationFingerprint(for: item) != nil {
                ownershipConfirmation = request
            } else {
                edit = request
            }
        }

        private func confirmOwnership(for request: InventoryShelfEditorRequest) async {
            guard !isConfirmingOwnership else { return }
            let section = request.section
            guard let fingerprint = section.ownershipConfirmationFingerprint(for: request.item),
                isAvailable, !writes.isWriting, currentID == request.item.id,
                request.matchesCareContext(item),
                section.ownershipConfirmationFingerprint(for: item) == fingerprint
            else {
                ownershipError = .from(message: "Review the current stock before confirming ownership.")
                return
            }

            isConfirmingOwnership = true
            ownershipError = nil
            defer { isConfirmingOwnership = false }
            do {
                let result = try await appModel.client.executeCommand(
                    operation: "inventory.confirmOwnership",
                    body: .object([
                        "inventoryEntryId": .string(request.item.id.rawValue),
                        "evidenceFingerprint": .string(fingerprint),
                    ]))
                defer { appModel.recordEntityMutation(keys: [.inventory]) }

                guard currentID == request.item.id else { return }
                let reopen = ErrorDiagnostic.from(
                    message: "Ownership was confirmed. Reopen the item from the inventory list to continue.")
                guard let destination = InventoryShelfEditorRequest.ownershipDestination(in: result) else {
                    ownershipError = reopen
                    return
                }
                let latest = try await appModel.client.inventoryShelf(
                    InventoryShelfQuery.input(for: destination, scope: request.refreshScope))
                try Task.checkCancellation()
                guard currentID == request.item.id else { return }
                guard
                    let confirmed = request.confirmedOwnershipItem(
                        latest.items.first, destination: destination)
                else {
                    ownershipError = reopen
                    return
                }

                item = confirmed
                choices = latest.choices
                loadError = nil
                isAvailable = true
                if destination != currentID {
                    currentID = destination
                    isRefreshing = false
                    fullStockRow = nil
                    stockActionsError = nil
                    pendingClear = nil
                    clearError = nil
                    edit = nil
                    showingMergedOwnership = true
                } else if let editable = request.confirmedEditorItem(confirmed) {
                    edit = InventoryShelfEditorRequest(item: editable, section: section)
                } else {
                    ownershipError = .from(
                        message: "The item changed. Review it and choose what to edit again.")
                }
            } catch {
                guard !Task.isCancelled, currentID == request.item.id else { return }
                ownershipError =
                    appModel.handleInlineError(error, context: "Confirm inventory ownership")
                    ?? .from(message: error.userMessage)
                await refresh()
            }
        }

        private func clearTag(_ tag: String) async {
            guard canEdit else { return }
            var selection = tagSelection
            guard selection.quantity(tag: tag) > 0 else { return }
            selection.clear(tag)
            let change = EditInventoryShelfInputChange.tags(.init(groups: selection.groups))
            let retryID = pendingClear.flatMap {
                $0.inventoryId == item.id && $0.change == change && $0.version == item.version
                    ? $0.requestId : nil
            }
            let request = EditInventoryShelfInput(
                inventoryId: item.id, version: item.version, requestId: retryID ?? UUID().uuidString,
                change: change)
            pendingClear = request
            clearError = nil
            do {
                try await writes.save(request, message: "Tag cleared", app: appModel)
                pendingClear = nil
            } catch {
                clearError =
                    appModel.handleInlineError(error, context: "Clear inventory tag")
                    ?? .from(message: error.userMessage)
                if (error as? CubbyAPIError)?.isStaleInventory == true { await refresh() }
            }
        }

        private func loadStockActions() async {
            stockActionsRevision += 1
            let revision = stockActionsRevision
            guard !item.isApparel, isAvailable else {
                isLoadingStockActions = false
                fullStockRow = nil
                stockActionsError = nil
                return
            }
            let requested = currentID
            isLoadingStockActions = true
            defer {
                if revision == stockActionsRevision { isLoadingStockActions = false }
            }
            do {
                let row = try await appModel.client.row(EntityCatalog[.inventory], id: requested.rawValue)
                try Task.checkCancellation()
                guard revision == stockActionsRevision, requested == currentID else { return }
                fullStockRow = row
                stockActionsError = row == nil ? "The full inventory record is unavailable." : nil
            } catch {
                guard revision == stockActionsRevision, requested == currentID, !Task.isCancelled else {
                    return
                }
                fullStockRow = nil
                stockActionsError = error.userMessage
            }
        }

        private func refresh() async {
            guard !Task.isCancelled else { return }
            refreshRevision += 1
            let revision = refreshRevision
            let requested = currentID
            isRefreshing = true
            defer {
                if revision == refreshRevision { isRefreshing = false }
            }
            do {
                let result = try await appModel.client.inventoryShelf(
                    InventoryShelfQuery.input(for: requested, scope: scope))
                try Task.checkCancellation()
                guard revision == refreshRevision, currentID == requested else { return }
                isAvailable = result.items.first != nil
                if let updated = result.items.first { item = updated }
                choices = result.choices
                loadError = nil
                await loadStockActions()
            } catch {
                guard revision == refreshRevision, currentID == requested, !Task.isCancelled else { return }
                loadError = error.userMessage
            }
        }
    }
#endif
