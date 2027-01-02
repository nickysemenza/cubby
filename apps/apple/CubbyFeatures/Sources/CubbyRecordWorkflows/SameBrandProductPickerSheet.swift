import CubbyAPI
import CubbyAPISupport
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// Request driving `SameBrandProductPickerSheet` from either "Add a size" (adding the picked
/// product to the current product's group) or "Same item as…" (moving the current product into
/// the picked product's group).
package struct ProductGroupPickerRequest: Identifiable, Hashable, Sendable {
    package enum Mode: Hashable, Sendable {
        /// Subject = picked product, target = current product ("Add a size").
        case addMember
        /// Subject = current product, target = picked product ("Same item as…").
        case groupWith
    }

    package let id = UUID()
    package let productID: ProductCode
    package let productName: String
    package let brandID: String
    package let existingMemberIDs: Set<String>
    package let mode: Mode

    package init(
        productID: ProductCode,
        productName: String,
        brandID: String,
        existingMemberIDs: Set<String> = [],
        mode: Mode
    ) {
        self.productID = productID
        self.productName = productName
        self.brandID = brandID
        self.existingMemberIDs = existingMemberIDs
        self.mode = mode
    }
}

/// Same-brand flat product picker shared by `Add a size` on Product detail and the
/// `groupWithProduct` ("Same item as…") hero action. Uses an injected `EntityListPageSource`
/// so candidates stay flat and never fold groups.
package struct SameBrandProductPickerSheet: View {
    package let request: ProductGroupPickerRequest
    package let onGrouped: @MainActor (ProductGroupOut) -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var model: GenericEntityListModel?
    @State private var searchText = ""
    @State private var isSaving = false
    @State private var saveError: String?

    package init(
        request: ProductGroupPickerRequest,
        onGrouped: @escaping @MainActor (ProductGroupOut) -> Void = { _ in }
    ) {
        self.request = request
        self.onGrouped = onGrouped
    }

    private var sheetTitle: String {
        switch request.mode {
        case .addMember: "Add a size"
        case .groupWith: "Same item as…"
        }
    }

    private var promptDescription: String {
        switch request.mode {
        case .addMember:
            "Pick another product from the same brand to add to this group."
        case .groupWith:
            "Pick another product from the same brand to group with \(request.productName)."
        }
    }

    private var excludedIDs: Set<String> {
        request.existingMemberIDs.union([request.productID.rawValue])
    }

    private var candidateRows: [EntityRow] {
        guard let model else { return [] }
        let rows = model.isSearching ? (model.searchModel?.rows ?? []) : model.rows
        return rows.filter { !excludedIDs.contains($0.id) }
    }

    package var body: some View {
        NavigationStack {
            content
                .navigationTitle(sheetTitle)
                #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                #endif
                .searchable(text: $searchText, prompt: "Search same-brand products")
                .onChange(of: searchText) { _, value in
                    model?.setSearchQuery(value)
                }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                            .keyboardShortcut(.cancelAction)
                            .disabled(isSaving)
                    }
                }
                .cubbyScreen()
                .interactiveDismissDisabled(isSaving)
        }
        .task(id: request.id) {
            let client = appModel.client
            let brandID = request.brandID
            let descriptor = EntityCatalog[.product]
            let baseFilters = EntityFilterState(["brandId": [brandID]])
            let source = EntityListPageSource(
                id: "same-brand-\(brandID)",
                loadPage: { page in
                    try await client.list(
                        descriptor, page: page, pageSize: 50, sort: "name", filters: baseFilters)
                },
                searchPage: { query, page in
                    var scoped = baseFilters
                    if let key = descriptor.primarySearch?.key {
                        scoped.set([query], for: key)
                    }
                    return try await client.list(
                        descriptor, page: page, pageSize: 50, sort: "name", filters: scoped)
                }
            )
            let listModel = GenericEntityListModel(
                descriptor: descriptor,
                client: client,
                source: source
            )
            model = listModel
            await listModel.loadInitial()
        }
        .accessibilityIdentifier("productGroup.picker")
    }

    @ViewBuilder
    private var content: some View {
        if let model {
            let isSearching = model.isSearching
            let loading =
                isSearching
                ? ((model.searchModel?.phase == .debouncing || model.searchModel?.phase == .loading)
                    && candidateRows.isEmpty)
                : (model.phase == .idle || model.phase == .loading)
            let hasMore = isSearching ? (model.searchModel?.hasMore ?? false) : model.hasMore
            let failure: String? =
                isSearching
                ? {
                    if case .failed(let msg) = model.searchModel?.phase { return msg }
                    return nil
                }()
                : model.initialError

            List {
                Section {
                    Text(promptDescription)
                        .font(.footnote)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                }

                if let saveError {
                    Section {
                        ActionFailureNotice(title: "Couldn’t update group", message: saveError)
                    }
                }

                if let failure {
                    Section {
                        InlineLoadFailure(message: failure) {
                            if isSearching {
                                await model.searchModel?.refresh()
                            } else {
                                await model.refresh()
                            }
                        }
                    }
                } else if loading {
                    Section {
                        LoadingIndicator(label: "Loading same-brand products")
                    }
                } else if candidateRows.isEmpty && !hasMore {
                    Section {
                        EmptyState(
                            isSearching ? "No matching products" : "No other same-brand products",
                            icon: .product,
                            description: isSearching
                                ? "Try a different search term."
                                : "Only products with the same brand can be grouped together.",
                            style: .page
                        )
                    }
                } else {
                    Section {
                        ForEach(candidateRows) { row in
                            Button {
                                Task { await pick(row) }
                            } label: {
                                EntityRowView(key: .product, row: row)
                                    .frame(
                                        maxWidth: .infinity,
                                        minHeight: CubbyTokens.touchTarget,
                                        alignment: .leading
                                    )
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(isSaving)
                            .accessibilityIdentifier("productGroup.picker.row.\(row.id)")
                        }
                        if hasMore {
                            Button("Load more") {
                                Task {
                                    if isSearching {
                                        await model.searchModel?.loadNextPage()
                                    } else {
                                        await model.loadNextPage()
                                    }
                                }
                            }
                            .disabled(isSaving)
                        }
                    }
                }
            }
            .recordListStyle()
            .overlay {
                if isSaving {
                    ProgressView("Updating group…")
                        .padding(CubbyTokens.Space.lg)
                        .sunroomSurface(.sheet)
                }
            }
        } else {
            LoadingIndicator.screen(label: "Loading same-brand products")
        }
    }

    private func pick(_ row: EntityRow) async {
        guard !isSaving else { return }
        isSaving = true
        saveError = nil
        defer { isSaving = false }

        let pickedCode = ProductCode(row.id)
        let input: ProductGroupCorrectionInput =
            switch request.mode {
            case .addMember:
                ProductGroupCorrectionInput(
                    id: pickedCode,
                    correction: .with(.init(productId: request.productID))
                )
            case .groupWith:
                ProductGroupCorrectionInput(
                    id: request.productID,
                    correction: .with(.init(productId: pickedCode))
                )
            }

        do {
            let updated = try await appModel.client.correctProductGroup(input)
            appModel.recordEntityMutation(keys: [.product])
            onGrouped(updated)
            dismiss()
        } catch {
            saveError = error.userMessage
        }
    }
}
