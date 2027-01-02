import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Catalog home across the `ProductCategory` tree (`product.catalogHome`): section headers with
/// subtree counts, 2-column category collage `SheetCard` tiles, and local search when standalone.
package struct CatalogHomeView: View {
    @Environment(AppModel.self) private var appModel
    @State private var load = RetainedLoad<[CatalogHomeNode]>(context: "Load catalog")
    @State private var loadedHost: String?
    @State private var searchText = ""

    private let preloadedCategories: [CatalogHomeNode]?
    private let standalone: Bool
    private let onSelectCategory: ((CatalogHomeNode) -> Void)?

    /// - Parameters:
    ///   - preloadedCategories: Optional preloaded tree (for synthetic previews/tests); skips network fetch.
    ///   - standalone: True when hosted as its own pushed screen (adds navigation title, search bar, scroll container).
    ///   - onSelectCategory: Custom tap handler (e.g. Products inline drill-in); nil navigates to the category page.
    package init(
        preloadedCategories: [CatalogHomeNode]? = nil,
        standalone: Bool = true,
        onSelectCategory: ((CatalogHomeNode) -> Void)? = nil
    ) {
        self.preloadedCategories = preloadedCategories
        self.standalone = standalone
        self.onSelectCategory = onSelectCategory
    }

    private var activeCategories: [CatalogHomeNode]? {
        preloadedCategories ?? load.value
    }

    private var totalCategoryCount: Int {
        (activeCategories ?? []).reduce(0) { $0 + $1.nonEmptyLeafCategoryCount }
    }

    private var totalTableCount: Int {
        (activeCategories ?? []).reduce(0) { $0 + $1.totalTableCount }
    }

    package var body: some View {
        Group {
            if standalone {
                standaloneContainer
            } else {
                contentBody
            }
        }
        .task(id: appModel.host) {
            guard preloadedCategories == nil else { return }
            if loadedHost == appModel.host, load.value != nil, load.failure == nil { return }
            loadedHost = appModel.host
            await reload()
        }
        .reloadsForEntityChanges(of: [.product, .productCategory]) {
            if preloadedCategories == nil, loadedHost == appModel.host { await refresh() }
        }
        .reloadsForImageChanges {
            preloadedCategories == nil && $0.pictures?.isEmpty != true
        } reload: {
            await refresh()
        }
    }

    private var standaloneContainer: some View {
        ScrollView {
            contentBody
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.sm)
                .frame(maxWidth: 1120)
                .frame(maxWidth: .infinity)
        }
        .background(CubbyTokens.canvas)
        .cubbyScreen()
        .navigationTitle("Catalog")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            .searchable(
                text: $searchText, placement: .navigationBarDrawer(displayMode: .always),
                prompt: "Filter categories or tables")
        #else
            .navigationSubtitle(subtitleText)
            .searchable(text: $searchText, prompt: "Filter categories or tables")
        #endif
        .refreshControl {
            guard preloadedCategories == nil else { return }
            await refresh()
        }
        .accessibilityIdentifier("catalog.home")
    }

    private var subtitleText: String {
        let categoryCount = totalCategoryCount
        guard categoryCount > 0 else { return "" }
        let tableCount = totalTableCount
        let cats = categoryCount == 1 ? "1 category" : "\(categoryCount) categories"
        let tables = tableCount == 1 ? "1 table" : "\(tableCount) tables"
        return "\(cats) · \(tables)"
    }

    @ViewBuilder
    private var contentBody: some View {
        if let categories = activeCategories {
            let layout = CatalogTableModel.buildHomeSections(from: categories, query: searchText)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                if let message = load.failure, preloadedCategories == nil {
                    InlineLoadFailure(message: message) {
                        await refresh()
                    }
                }

                if layout.isEmpty {
                    if !searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        ContentUnavailableView.search(text: searchText)
                    } else {
                        ContentUnavailableView(
                            "No catalog categories yet",
                            systemImage: CubbyIcon.productCategory.systemName,
                            description: Text("Products placed into categories appear here.")
                        )
                    }
                } else {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                        if standalone, !subtitleText.isEmpty {
                            #if os(iOS)
                                Text(subtitleText)
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            #endif
                        }

                        ForEach(layout.sections) { section in
                            CatalogHomeSectionView(
                                section: section,
                                depth: 0,
                                onSelectCategory: handleSelect
                            )
                        }

                        if !layout.standalone.isEmpty {
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                                if !layout.sections.isEmpty {
                                    Text("Other categories")
                                        .font(.headline)
                                        .foregroundStyle(CubbyTokens.foreground)
                                        .accessibilityAddTraits(.isHeader)
                                }
                                CatalogCategoryTiles(
                                    categories: layout.standalone,
                                    onSelectCategory: handleSelect
                                )
                            }
                        }
                    }
                }
            }
        } else if let message = load.failure, preloadedCategories == nil {
            LoadFailureView(title: "catalog", message: message) {
                await reload()
            }
        } else {
            LoadingIndicator.screen(label: "Loading catalog")
                .frame(minHeight: 160)
        }
    }

    private func handleSelect(_ category: CatalogHomeNode) {
        if let onSelectCategory {
            onSelectCategory(category)
        } else {
            appModel.navigator.openRecord(RecordSelection(key: .productCategory, id: category.id))
        }
    }

    private func reload() async {
        load.reset()
        await refresh()
    }

    private func refresh() async {
        let client = appModel.client
        await load.refresh {
            let out = try await client.productCatalogHome()
            return out.categories.map(CatalogHomeNode.init)
        }
    }
}

/// Recursive renderer for a `CatalogHomeSection` at any tree depth.
private struct CatalogHomeSectionView: View {
    let section: CatalogHomeSection
    let depth: Int
    let onSelectCategory: (CatalogHomeNode) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: depth == 0 ? CubbyTokens.Space.md : CubbyTokens.Space.sm) {
            header
            if !section.tiles.isEmpty {
                CatalogCategoryTiles(
                    categories: section.tiles,
                    onSelectCategory: onSelectCategory
                )
            }
            ForEach(section.subgroups) { subgroup in
                CatalogHomeSectionView(
                    section: subgroup,
                    depth: depth + 1,
                    onSelectCategory: onSelectCategory
                )
            }
        }
    }

    @ViewBuilder
    private var header: some View {
        let category = section.category
        if depth == 0 {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                if let emoji = category.emoji, !emoji.isEmpty {
                    Text(emoji)
                        .font(.subheadline)
                        .accessibilityHidden(true)
                } else {
                    DomainMark(.productCategory, style: .symbol, size: 14, hued: true)
                        .accessibilityHidden(true)
                }
                Text(category.name)
                    .font(.headline)
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                Text(productCountLabel(category.productCount))
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
        } else {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                if let emoji = category.emoji, !emoji.isEmpty {
                    Text(emoji).font(.caption).accessibilityHidden(true)
                }
                Text(category.name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                Spacer(minLength: CubbyTokens.Space.sm)
                Text(productCountLabel(category.productCount))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityAddTraits(.isHeader)
        }
    }
}

/// Reusable responsive grid of category collage tiles, shared by Catalog Home, Products Catalog,
/// and Category page subcategories.
package struct CatalogCategoryTiles: View {
    package let categories: [CatalogHomeNode]
    package let onSelectCategory: (CatalogHomeNode) -> Void

    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif

    package init(
        categories: [CatalogHomeNode],
        onSelectCategory: @escaping (CatalogHomeNode) -> Void
    ) {
        self.categories = categories
        self.onSelectCategory = onSelectCategory
    }

    private var columns: [GridItem] {
        #if os(iOS)
            if horizontalSizeClass == .compact {
                return [
                    GridItem(.flexible(), spacing: CubbyTokens.Space.md),
                    GridItem(.flexible(), spacing: CubbyTokens.Space.md),
                ]
            }
        #endif
        return [GridItem(.adaptive(minimum: 158, maximum: 260), spacing: CubbyTokens.Space.md)]
    }

    package var body: some View {
        LazyVGrid(columns: columns, alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(categories) { category in
                CatalogCategoryTile(category: category) {
                    onSelectCategory(category)
                }
            }
        }
    }
}

private struct CatalogCategoryTile: View {
    let category: CatalogHomeNode
    let action: () -> Void

    private var tablePreviewText: String? {
        guard !category.tableTitles.isEmpty else { return nil }
        let shown = category.tableTitles.prefix(3).joined(separator: " · ")
        let overflow = category.tableTitles.count - 3
        return overflow > 0 ? "\(shown) +\(overflow)" : shown
    }

    private var spokenLabel: String {
        var parts = [category.name, productCountLabel(category.productCount)]
        if let tablePreviewText { parts.append(tablePreviewText) }
        return parts.joined(separator: ", ")
    }

    var body: some View {
        Button(action: action) {
            SheetCard(padding: 0, spacing: 0) {
                CatalogCoverCollage(
                    urls: category.coverImageURLs,
                    emoji: category.emoji
                )
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                        if let emoji = category.emoji, !emoji.isEmpty {
                            Text(emoji)
                                .font(.caption)
                                .accessibilityHidden(true)
                        }
                        Text(category.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(CubbyTokens.foreground)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                    Text(productCountLabel(category.productCount))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    if let tablePreviewText {
                        Text(tablePreviewText)
                            .font(.caption2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineLimit(2)
                            .multilineTextAlignment(.leading)
                    }
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: .infinity, minHeight: 74, alignment: .topLeading)
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenLabel)
        .accessibilityIdentifier("catalog.category.\(category.id)")
    }
}

/// 1-, 2-, 3-, or 4-up cover photo collage on a crisp product plate, falling back to a recessed
/// well with the category emoji or generic product glyph when no covers exist.
private struct CatalogCoverCollage: View {
    let urls: [URL]
    let emoji: String?

    @Environment(\.colorScheme) private var colorScheme

    private let height: CGFloat = 112

    private var plateColor: Color {
        colorScheme == .dark ? CubbyTokens.mediaPlate : CubbyTokens.surface
    }

    var body: some View {
        Group {
            if urls.isEmpty {
                ZStack {
                    CubbyTokens.well
                    if let emoji, !emoji.isEmpty {
                        Text(emoji)
                            .font(.title)
                    } else {
                        Image(.product)
                            .font(.title2)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            } else {
                ZStack {
                    plateColor
                    collageContent
                        .padding(CubbyTokens.Space.sm)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .frame(height: height)
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(CubbyTokens.hairline)
                .frame(height: CubbyTokens.hairlineWidth)
        }
        .clipShape(
            UnevenRoundedRectangle(
                topLeadingRadius: CubbyTokens.Radius.sheet,
                topTrailingRadius: CubbyTokens.Radius.sheet,
                style: .continuous
            )
        )
        .accessibilityHidden(true)
    }

    @ViewBuilder
    private var collageContent: some View {
        switch urls.count {
        case 1:
            MediaCover(url: urls[0], width: 96, height: 96, symbol: .product, contentMode: .fit)
        case 2:
            HStack(spacing: CubbyTokens.Space.sm) {
                MediaCover(url: urls[0], width: 72, height: 92, symbol: .product, contentMode: .fit)
                MediaCover(url: urls[1], width: 72, height: 92, symbol: .product, contentMode: .fit)
            }
        case 3:
            HStack(spacing: CubbyTokens.Space.sm) {
                MediaCover(url: urls[0], width: 72, height: 92, symbol: .product, contentMode: .fit)
                VStack(spacing: CubbyTokens.Space.sm) {
                    MediaCover(url: urls[1], width: 56, height: 43, symbol: .product, contentMode: .fit)
                    MediaCover(url: urls[2], width: 56, height: 43, symbol: .product, contentMode: .fit)
                }
            }
        default:
            VStack(spacing: CubbyTokens.Space.sm) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    MediaCover(url: urls[0], width: 64, height: 46, symbol: .product, contentMode: .fit)
                    MediaCover(url: urls[1], width: 64, height: 46, symbol: .product, contentMode: .fit)
                }
                HStack(spacing: CubbyTokens.Space.sm) {
                    MediaCover(url: urls[2], width: 64, height: 46, symbol: .product, contentMode: .fit)
                    MediaCover(url: urls[3], width: 64, height: 46, symbol: .product, contentMode: .fit)
                }
            }
        }
    }
}

private func productCountLabel(_ count: Int) -> String {
    count == 1 ? "1 product" : "\(count) products"
}
