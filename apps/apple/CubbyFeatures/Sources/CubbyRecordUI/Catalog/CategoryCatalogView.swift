import CubbyAPI
import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Loads one category's catalog tables (`product.catalog`) and, only when subcategories can exist,
/// its non-empty subcategory tiles from `product.catalogHome`.
package struct CategoryCatalogView: View {
    package let categoryId: String
    package let groupOnly: Bool
    package let subtreeProductCount: Int?
    package let refreshToken: Int
    package let onSelectSubcategory: ((CatalogHomeNode) -> Void)?
    package let onOpenProduct: ((ProductCode) -> Void)?

    @Environment(AppModel.self) private var appModel
    @State private var catalogLoad = RetainedLoad<ProductCatalogOut>(context: "Load category catalog")
    @State private var subcategoriesLoad = RetainedLoad<[CatalogHomeNode]>(context: "Load subcategories")
    @State private var loadedKey: LoadKey?
    @State private var seenRevision = 0

    private struct LoadKey: Hashable {
        let host: String
        let categoryId: String
        let refreshToken: Int
    }

    package init(
        categoryId: String,
        groupOnly: Bool = false,
        subtreeProductCount: Int? = nil,
        refreshToken: Int = 0,
        onSelectSubcategory: ((CatalogHomeNode) -> Void)? = nil,
        onOpenProduct: ((ProductCode) -> Void)? = nil
    ) {
        self.categoryId = categoryId
        self.groupOnly = groupOnly
        self.subtreeProductCount = subtreeProductCount
        self.refreshToken = refreshToken
        self.onSelectSubcategory = onSelectSubcategory
        self.onOpenProduct = onOpenProduct
    }

    private var loadKey: LoadKey {
        LoadKey(host: appModel.host, categoryId: categoryId, refreshToken: refreshToken)
    }

    private var canHaveSubcategories: Bool {
        if let subtreeProductCount {
            if groupOnly && subtreeProductCount > 0 { return true }
            if let directCount = catalogLoad.value?.productCount {
                return subtreeProductCount > directCount
            }
            return false
        }
        return groupOnly || catalogLoad.value != nil
    }

    package var body: some View {
        content
            .task(id: loadKey) {
                if loadedKey == loadKey, catalogLoad.value != nil, catalogLoad.failure == nil { return }
                let sameCategory =
                    loadedKey?.host == loadKey.host && loadedKey?.categoryId == loadKey.categoryId
                loadedKey = loadKey
                seenRevision = appModel.entityMutationRevision
                // A pull changes only the token, so the catalog stays up while it is read again.
                if sameCategory { await refresh() } else { await reload() }
            }
            .task(id: appModel.entityMutationRevision) {
                let revision = appModel.entityMutationRevision
                guard revision > seenRevision else { return }
                seenRevision = revision
                guard loadedKey == loadKey,
                    !appModel.entityMutationKeys.isDisjoint(with: [.product, .productCategory])
                else { return }
                await refresh()
            }
            .accessibilityIdentifier("catalog.categoryView.\(categoryId)")
    }

    @ViewBuilder
    private var content: some View {
        if let catalog = catalogLoad.value {
            let subcategories = subcategoriesLoad.value ?? []
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if let message = catalogLoad.failure {
                    InlineLoadFailure(message: message) {
                        await refresh()
                    }
                }

                if catalog.productCount > 0 {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                        CatalogTablesView(tables: catalog.tables) { productCode in
                            openProduct(productCode)
                        }
                        if canHaveSubcategories, let subError = subcategoriesLoad.failure {
                            InlineLoadFailure(message: subError) {
                                await loadSubcategoriesIfNeeded(force: true)
                            }
                        }
                        if !subcategories.isEmpty {
                            subcategoriesSection(subcategories)
                        }
                    }
                } else if !subcategories.isEmpty {
                    if let subError = subcategoriesLoad.failure {
                        InlineLoadFailure(message: subError) {
                            await loadSubcategoriesIfNeeded(force: true)
                        }
                    }
                    CatalogCategoryTilesGrid(categories: subcategories) { child in
                        openSubcategory(child)
                    }
                } else if canHaveSubcategories, let subError = subcategoriesLoad.failure {
                    LoadFailureView(title: "Couldn't load subcategories", message: subError) {
                        await loadSubcategoriesIfNeeded(force: true)
                    }
                } else if canHaveSubcategories, subcategoriesLoad.value == nil {
                    LoadingIndicator(label: "Loading subcategories")
                        .frame(maxWidth: .infinity, minHeight: 80)
                } else {
                    SheetCard {
                        Text("No products in this category yet.")
                            .font(.subheadline)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
        } else if let message = catalogLoad.failure {
            LoadFailureView(title: "Couldn't load catalog", message: message) {
                await reload()
            }
        } else {
            LoadingIndicator(label: "Loading catalog")
                .frame(maxWidth: .infinity, minHeight: 80)
        }
    }

    private func subcategoriesSection(_ subcategories: [CatalogHomeNode]) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            Text("Subcategories")
                .font(.headline)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            CatalogCategoryTilesGrid(categories: subcategories) { child in
                openSubcategory(child)
            }
        }
    }

    private func openProduct(_ code: ProductCode) {
        if let onOpenProduct {
            onOpenProduct(code)
        } else {
            appModel.navigator.openRecord(RecordSelection(key: .product, id: code.rawValue))
        }
    }

    private func openSubcategory(_ node: CatalogHomeNode) {
        if let onSelectSubcategory {
            onSelectSubcategory(node)
        } else {
            appModel.navigator.openRecord(RecordSelection(key: .productCategory, id: node.id))
        }
    }

    private func reload() async {
        catalogLoad.reset()
        subcategoriesLoad.reset()
        await refresh()
    }

    private func refresh() async {
        let client = appModel.client
        let targetID = categoryId
        await catalogLoad.refresh {
            try await client.productCatalog(.init(categoryId: targetID))
        }
        await loadSubcategoriesIfNeeded(force: true)
    }

    private func loadSubcategoriesIfNeeded(force: Bool) async {
        guard canHaveSubcategories else { return }
        if !force, subcategoriesLoad.value != nil { return }
        let client = appModel.client
        let targetID = categoryId
        await subcategoriesLoad.refresh {
            let home = try await client.productCatalogHome()
            let nodes = home.categories.map(CatalogHomeNode.init)
            let node = CatalogTableModel.findHomeCategory(in: nodes, id: targetID)
            return (node?.children ?? []).filter { $0.productCount > 0 }
        }
    }
}
