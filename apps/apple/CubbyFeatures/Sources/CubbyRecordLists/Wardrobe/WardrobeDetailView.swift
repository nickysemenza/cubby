#if os(iOS)
    import CubbyAppCore
    import CubbyDesignSystem
    import CubbyKit
    import SwiftUI

    struct WardrobeDetailView: View {
        @Environment(AppModel.self) private var appModel
        @Environment(\.dismiss) private var dismiss

        let writes: WardrobeWriteModel
        let filterMaker: (WardrobeMaker) -> Void
        let scope: WardrobeScope
        @State private var item: WardrobeItem
        @State private var currentID: InventoryEntryCode
        @State private var choices: WardrobeOutChoices?
        @State private var openedRecord: RecordSelection?
        @State private var edit: WardrobeEditorRequest?
        @State private var isAvailable = true
        @State private var isRefreshing = false
        @State private var loadError: String?
        @State private var seenWrite = 0

        init(
            initial: WardrobeItem, choices: WardrobeOutChoices?, scope: WardrobeScope,
            writes: WardrobeWriteModel,
            filterMaker: @escaping (WardrobeMaker) -> Void
        ) {
            self.writes = writes
            self.filterMaker = filterMaker
            self.scope = scope
            _item = State(initialValue: initial)  // state-init-ok: navigation snapshot
            _currentID = State(initialValue: initial.id)  // state-init-ok: follows the record through a split
            _choices = State(initialValue: choices)  // state-init-ok: refreshed alongside the item
            _seenWrite = State(initialValue: writes.revision)  // state-init-ok: latest write at entry
        }

        private var canEdit: Bool {
            item.canEdit && isAvailable && !isRefreshing && loadError == nil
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
                    if isAvailable {
                        attributes
                        stock
                    } else {
                        CubbyEmptyState("This garment has left this wardrobe", icon: .inventory)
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
            .cubbyScreen()
            .navigationDestination(item: $openedRecord) { record in
                RouteDestinationView(route: .entityDetail(record.key, id: record.id))
            }
            .refreshable { await refresh() }
            .reloadsForEntityChanges(of: [.inventory, .product, .vendor, .task]) {
                if seenWrite != writes.revision {
                    seenWrite = writes.revision
                    if let event = writes.event, event.source == currentID {
                        currentID = event.destination
                    }
                }
                await refresh()
            }
            .sheet(item: $edit) { request in
                WardrobeEditorSheet(request: request, writes: writes, choices: choices)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { WardrobeNotice(writes: writes) }
        }

        private var recognition: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                WardrobePhoto(item: item)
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
                        WardrobePill(title: maker.name, selected: true)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Filter wardrobe by \(maker.name)")
                }
            }
        }

        private var attributes: some View {
            VStack(alignment: .leading, spacing: 0) {
                editRow("Title & type", value: item.type?.rawValue, section: .identity)
                Divider()
                editRow("Maker", value: item.maker?.name, section: .maker)
                Divider()
                editRow(
                    "Color",
                    value: [item.colorFamily?.rawValue, item.secondaryColorFamily?.rawValue]
                        .compactMap { $0 }.joined(separator: " · "),
                    section: .color,
                    swatch: item.colorSwatchHex
                )
                if let original = item.colorway, !original.isEmpty {
                    LabeledContent("Original colorway", value: original)
                        .font(.footnote)
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                        .padding(.bottom, CubbyTokens.Space.sm)
                }
                Divider()
                editRow("Size", value: item.size, section: .size)
                Divider()
                editRow("Fit notes", value: item.care.fitNotes, section: .fitNotes)
            }
            .padding(.horizontal, CubbyTokens.Space.md)
            .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
        }

        private var stock: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader("Garment actions", count: wardrobePieceCount(item.quantity))
                VStack(alignment: .leading, spacing: 0) {
                    editRow("Tailoring & disposal", value: careSummary, section: .markers)
                        .disabled(!item.isPieceStock)
                    if item.care.tailoringCount > 0 {
                        Divider()
                        editRow(
                            "Tailoring reminder",
                            value: item.care.reminder.map { reminder in
                                reminder.dueDate.map { ValueFormat.plainDate($0.rawValue) } ?? "No due date"
                            },
                            section: .reminder
                        )
                        .disabled(item.care.reminder != nil && item.care.reminder?.dueDate == nil)
                        if let reminder = item.care.reminder {
                            Button("Open reminder") {
                                openedRecord = RecordSelection(key: .task, id: reminder.id)
                            }
                            .frame(minHeight: CubbyTokens.touchTarget)
                        }
                    }
                    if canEdit, item.isPieceStock {
                        Divider()
                        Button(
                            "Mark as discarded", systemImage: CubbyIcon.delete.systemName, role: .destructive
                        ) {
                            edit = WardrobeEditorRequest(item: item, section: .discard)
                        }
                        .frame(minHeight: CubbyTokens.touchTarget)
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.md)
                .background(CubbyTokens.surface, in: .rect(cornerRadius: CubbyTokens.Radius.sheet))
            }
        }

        private var careSummary: String? {
            let tailoring = item.care.tailoringCount
            let discard = item.care.discardCount
            let both = item.care.bothCount
            let singlePiece = item.quantity == 1
            let tailoringStatus = tailoring == 1 ? "1 needs tailoring" : "\(tailoring) need tailoring"
            let values: [String?] = [
                tailoring > 0 ? (singlePiece ? "Needs tailoring" : tailoringStatus) : nil,
                discard > 0 ? (singlePiece ? "To discard" : "\(discard) to discard") : nil,
                both > 0 && !singlePiece ? "\(both) marked for both" : nil,
            ]
            let text = values.compactMap { $0 }.joined(separator: " · ")
            return text.isEmpty ? nil : text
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
                DisclosureGroup("Garment records") {
                    if let owner = item.owner {
                        LabeledContent("Owner", value: owner.name)
                            .frame(minHeight: CubbyTokens.touchTarget)
                    }
                    recordButton(
                        item.location.name, icon: .location, key: .location, id: item.location.id.rawValue)
                    if item.sharedImpact.otherOwnerQuantity > 0 {
                        Text("Editing this product also changes it in other wardrobes.")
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
            _ title: String, value: String?, section: WardrobeEditSection, swatch: String? = nil
        ) -> some View {
            let display = value.flatMap { $0.isEmpty ? nil : $0 } ?? "—"
            let label = HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(title)
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                if let swatch { WardrobeSwatch(hex: swatch) }
                Text(display)
                    .multilineTextAlignment(.trailing)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                if canEdit {
                    Image(.edit)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.interaction)
                        .accessibilityHidden(true)
                }
            }
            .font(.subheadline)
            .frame(minHeight: CubbyTokens.touchTarget)
            .contentShape(.rect)
            if canEdit {
                Button {
                    edit = WardrobeEditorRequest(item: item, section: section)
                } label: {
                    label
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Edit \(title.lowercased())")
                .accessibilityValue(display)
            } else {
                label.accessibilityElement(children: .combine)
            }
        }

        private func refresh() async {
            let requested = currentID
            isRefreshing = true
            defer {
                if requested == currentID { isRefreshing = false }
            }
            do {
                let result = try await appModel.client.wardrobe(
                    WardrobeQuery.input(for: requested, scope: scope))
                try Task.checkCancellation()
                guard currentID == requested else { return }
                isAvailable = result.items.first != nil
                if let updated = result.items.first { item = updated }
                choices = result.choices
                loadError = nil
            } catch {
                guard currentID == requested, !Task.isCancelled else { return }
                loadError = error.userMessage
            }
        }
    }
#endif
