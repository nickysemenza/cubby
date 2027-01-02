import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

/// The Records list chooser shared by iPhone, iPad, and Mac: leads with Photos, then every
/// record list grouped by topic from `SidebarManifest`. The Mac sidebar's links skip this chooser.
package struct BrowseRootView<HealthDestination: View>: View {
    package var title: String

    @Environment(AppModel.self) private var model
    @State private var query = ""

    let healthDestination: () -> HealthDestination

    package init(
        title: String = SidebarManifest.Root.records.label,
        @ViewBuilder healthDestination: @escaping () -> HealthDestination
    ) {
        self.healthDestination = healthDestination
        self.title = title
    }

    package var body: some View {
        List {
            catalogSections
                // Rows are sheets on the Sunroom canvas, as on Today and record detail.
                .sunroomRow()
        }
        .accessibilityIdentifier("browse.catalog")
        #if os(iOS)
            .listStyle(.insetGrouped)
            .compactRecordRows()
            .listSectionSpacing(.compact)
        #else
            .listStyle(.inset)
        #endif
        .sunroomListCanvas()
        .cubbyScreen()
        .navigationTitle(title)
        // "Filter records", not "Search": global Search finds individual records.
        .searchable(text: $query, prompt: "Filter records")
        .overlay {
            if !query.isEmpty && !hasAnyMatch {
                ContentUnavailableView.search(text: query)
            }
        }
        .task(id: model.host) {
            await model.browseCounts.load(client: model.client, host: model.host)
        }
        .refreshControl {
            await model.browseCounts.load(client: model.client, host: model.host, force: true)
        }
    }

    private var showsPhotos: Bool {
        query.isEmpty || "Photos Library Camera Roll Images".localizedCaseInsensitiveContains(query)
    }

    private var showsDiary: Bool {
        query.isEmpty || "Nutrition Diary Food".localizedCaseInsensitiveContains(query)
    }

    private var showsCatalog: Bool {
        query.isEmpty || "Catalog Categories Matrix".localizedCaseInsensitiveContains(query)
    }

    private var showsRatings: Bool {
        query.isEmpty || "Ratings Rankings Compare Products".localizedCaseInsensitiveContains(query)
    }

    private var hasAnyMatch: Bool {
        showsPhotos || showsDiary || showsCatalog || showsRatings
            || !webDestinations.isEmpty
            || SidebarManifest.sections.contains { section in
                section.id != "top" && !nativeDestinations(in: section).isEmpty
            }
    }

    private func nativeDestinations(in section: SidebarManifest.Section) -> [SidebarManifest.Destination] {
        section.destinations.filter { destination in
            guard destination.matchesSearch(query) else { return false }
            if destination.id == .health || destination.id == .graph { return true }
            #if os(iOS)
                if destination.id == .wardrobe { return true }
            #endif
            if destination.entity != nil, destination.nativeDestination != nil { return true }
            return false
        }
    }

    /// Photos first, then topic-grouped native lists from the shared manifest, then web-only
    /// Records destinations.
    @ViewBuilder private var catalogSections: some View {
        if showsPhotos || showsDiary {
            Section {
                if showsPhotos {
                    photosRow.listRowInsets(browseRowInsets)
                }
                if showsDiary {
                    NavigationLink(value: Route.nutrition(day: HouseholdDay.string(for: .now))) {
                        HStack(spacing: CubbyTokens.Space.md) {
                            Image(CubbyIcon.food).foregroundStyle(AppDomain.plan.color).cubbyIconSlot()
                            Text("Nutrition diary")
                        }.frame(minHeight: rowMinHeight)
                    }
                    .accessibilityIdentifier("library.diary")
                    .listRowInsets(browseRowInsets)
                }
            }
        }
        ForEach(SidebarManifest.sections.filter { $0.id != "top" }) { section in
            let destinations = nativeDestinations(in: section)
            let includesCatalog = section.id == "pantry" && showsCatalog
            let includesRatings = section.id == "pantry" && showsRatings
            if !destinations.isEmpty || includesCatalog || includesRatings {
                Section {
                    ForEach(destinations) { destination in
                        if destination.id == .health {
                            healthRow(destination).listRowInsets(browseRowInsets)
                        } else if destination.id == .graph {
                            graphRow(destination).listRowInsets(browseRowInsets)
                        } else if destination.id == .wardrobe {
                            #if os(iOS)
                                wardrobeRow(destination).listRowInsets(browseRowInsets)
                            #endif
                        } else if let key = destination.entity {
                            row(for: EntityCatalog[key])
                                .listRowInsets(browseRowInsets)
                            if key == .product, includesCatalog {
                                catalogRow.listRowInsets(browseRowInsets)
                            }
                            if key == .product, includesRatings {
                                ratingsRow.listRowInsets(browseRowInsets)
                            }
                        }
                    }
                    if !destinations.contains(where: { $0.entity == .product }) {
                        if includesCatalog { catalogRow.listRowInsets(browseRowInsets) }
                        if includesRatings { ratingsRow.listRowInsets(browseRowInsets) }
                    }
                } header: {
                    headerTitle(section.label, domain: section.domain.map { AppDomain($0) })
                }
            }
        }
        if !webDestinations.isEmpty {
            Section {
                ForEach(webDestinations) { destination in
                    OpenOnWebButton(target: destination.webTarget) {
                        HStack(spacing: CubbyTokens.Space.md) {
                            if let key = destination.entity {
                                DomainMark(key, style: .symbol, size: 15, hued: true)
                                    .cubbyIconSlot()
                            } else if let icon = destination.icon {
                                Image(icon)
                                    .foregroundStyle(.secondary)
                                    .cubbyIconSlot()
                            }
                            Text("Open \(destination.label) on web")

                            Spacer(minLength: CubbyTokens.Space.sm)
                            Image(.open)
                                .foregroundStyle(.secondary)
                        }
                        .frame(minHeight: rowMinHeight)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier(
                        "browse.web.\(destination.entity?.rawValue ?? destination.id.rawValue)"
                    )
                    .listRowInsets(browseRowInsets)
                }
            } header: {
                headerTitle("More on web")
            }
        }
    }

    @ViewBuilder
    private var photosRow: some View {
        let label = HStack(spacing: CubbyTokens.Space.md) {
            Image(.photos)
                .foregroundStyle(CubbyTokens.interaction)
                .cubbyIconSlot()
            Text("Photos")
            Spacer(minLength: CubbyTokens.Space.sm)
        }
        .frame(minHeight: rowMinHeight)
        #if os(macOS)
            Button {
                model.navigator.macDestination = .section(.photos)
            } label: {
                label.contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("records.photos")
        #else
            NavigationLink(value: Route.photos) { label }
                .accessibilityIdentifier("records.photos")
        #endif
    }

    private func healthRow(_ destination: SidebarManifest.Destination) -> some View {
        NavigationLink(destination: healthDestination) {
            HStack(spacing: CubbyTokens.Space.md) {
                Image(destination.icon ?? .activity)
                    .foregroundStyle(AppDomain.plan.color)
                    .cubbyIconSlot()
                Text(destination.label)
            }
            .frame(minHeight: rowMinHeight)
        }
        .accessibilityIdentifier("library.health")
    }

    private func graphRow(_ destination: SidebarManifest.Destination) -> some View {
        Button {
            model.navigator.openGraph()
        } label: {
            HStack(spacing: CubbyTokens.Space.md) {
                Image(destination.icon ?? .graph)
                    .foregroundStyle(.secondary)
                    .cubbyIconSlot()
                Text(destination.label)
                Spacer(minLength: CubbyTokens.Space.sm)
            }
            .frame(minHeight: rowMinHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("records.graph")
    }

    #if os(iOS)
        private func wardrobeRow(_ destination: SidebarManifest.Destination) -> some View {
            Button {
                model.navigator.openWardrobe()
            } label: {
                HStack(spacing: CubbyTokens.Space.md) {
                    Image(destination.icon ?? .apparel)
                        .foregroundStyle(AppDomain.pantry.color)
                        .cubbyIconSlot()
                    Text(destination.label)
                    Spacer(minLength: CubbyTokens.Space.sm)
                }
                .frame(minHeight: rowMinHeight)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("records.wardrobe")
        }
    #endif

    private func headerTitle(_ title: String, domain: AppDomain? = nil) -> some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            if let domain { DomainMark(domain, style: .chip, size: 7) }
            Text(title).font(.subheadline.weight(.semibold)).textCase(nil)
            Spacer()
        }
        .listRowInsets(browseRowInsets)
    }

    @ViewBuilder
    private func row(for descriptor: EntityDescriptor) -> some View {
        #if os(macOS)
            Button {
                model.navigator.macDestination = .entity(descriptor.key)
            } label: {
                EntityBrowseRow(
                    descriptor: descriptor,
                    count: model.browseCounts.count(for: descriptor.key),
                    minHeight: rowMinHeight
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
        #else
            NavigationLink(value: Route.entityList(descriptor.key)) {
                EntityBrowseRow(
                    descriptor: descriptor,
                    count: model.browseCounts.count(for: descriptor.key),
                    minHeight: rowMinHeight
                )
            }
        #endif
    }

    private var catalogRow: some View {
        productRow("Catalog", icon: .grid, route: .catalogHome, identifier: "library.inventory.catalog")
    }

    private var ratingsRow: some View {
        productRow(
            "Ratings", icon: .rankings, route: .productRatings, identifier: "library.inventory.ratings")
    }

    private func productRow(_ title: String, icon: CubbyIcon, route: Route, identifier: String) -> some View {
        NavigationLink(value: route) {
            HStack(spacing: CubbyTokens.Space.md) {
                Image(icon)
                    .foregroundStyle(AppDomain.pantry.color)
                    .cubbyIconSlot()
                Text(title)
                Spacer(minLength: CubbyTokens.Space.sm)
            }
            .frame(minHeight: rowMinHeight)
            .accessibilityIdentifier(identifier)
        }
    }

    private var rowMinHeight: CGFloat {
        #if os(iOS)
            CubbyTokens.touchTarget
        #else
            30
        #endif
    }

    /// The row owns its own minimum height, so the list must not add default vertical padding.
    private var browseRowInsets: EdgeInsets {
        EdgeInsets(
            top: 0, leading: CubbyTokens.Space.md,
            bottom: 0, trailing: CubbyTokens.Space.md
        )
    }

    private var webDestinations: [SidebarManifest.Destination] {
        SidebarManifest.sections.flatMap(\.destinations).filter { destination in
            guard destination.matchesSearch(query) else { return false }
            guard destination.nativeDestination == nil, destination.id != .health else { return false }
            #if os(iOS)
                if destination.id == .wardrobe { return false }
            #endif
            return destination.root == .records || destination.id == .system
        }
    }
}

/// One catalog row: the entity's own glyph in its domain color, its plural name, and (once loaded)
/// how many records exist.
private struct EntityBrowseRow: View {
    let descriptor: EntityDescriptor
    let count: Int?
    let minHeight: CGFloat

    var body: some View {
        HStack(spacing: CubbyTokens.Space.md) {
            DomainMark(descriptor.key, style: .symbol, size: 15, hued: true)
                .cubbyIconSlot()
            Text(descriptor.plural)

            Spacer(minLength: CubbyTokens.Space.sm)
            if let count { BadgeCount(count: count) }
        }
        .frame(minHeight: minHeight)
        .accessibilityIdentifier("browse.catalog.\(descriptor.key.rawValue)")
    }
}
