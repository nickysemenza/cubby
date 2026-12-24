import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import SwiftUI

#if os(iOS)
    /// The iPhone/iPad Library: declared browse roots in shared sidebar order. Native lists stay in
    /// the catalog; web-only roots retain an explicit browser entry point after the native sections.
    /// Mac has no catalog because its sidebar already lists every root.
    package struct BrowseRootView<HealthDestination: View>: View {
        package var title = "Browse"

        @Environment(AppModel.self) private var model
        @Environment(\.horizontalSizeClass) private var sizeClass
        @State private var query = ""

        let healthDestination: () -> HealthDestination
        package init(
            title: String = "Browse", @ViewBuilder healthDestination: @escaping () -> HealthDestination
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
            .listStyle(.insetGrouped)
            .compactRecordRows()
            .listSectionSpacing(.compact)
            .sunroomListCanvas()
            .cubbyScreen()
            .navigationTitle(title)
            // "Filter lists", not "Search": the Search tab beside it searches records.
            .searchable(text: $query, prompt: "Filter lists")
            .overlay {
                if !query.isEmpty && !showsDiary && !showsHealth && !showsCatalog
                    && !SidebarManifest.sections.flatMap(\.destinations).contains(where: {
                        $0.entity != nil && matchesQuery($0)
                    })
                {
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

        private var showsHealth: Bool {
            query.isEmpty || "Apple Health Measurements".localizedCaseInsensitiveContains(query)
        }

        private var showsDiary: Bool {
            query.isEmpty || "Nutrition Diary".localizedCaseInsensitiveContains(query)
        }

        private var showsCatalog: Bool {
            query.isEmpty || "Catalog".localizedCaseInsensitiveContains(query)
        }

        /// The native roots by sidebar section, the web-only roots, then Explore.
        @ViewBuilder private var catalogSections: some View {
            if showsDiary || showsHealth {
                Section {
                    if showsHealth {
                        NavigationLink(destination: healthDestination) {
                            HStack(spacing: CubbyTokens.Space.md) {
                                Image(CubbyIcon.activity).foregroundStyle(AppDomain.plan.color)
                                    .cubbyIconSlot()
                                Text("Health")
                            }.frame(minHeight: CubbyTokens.touchTarget)
                        }.accessibilityIdentifier("library.health").listRowInsets(browseRowInsets)
                    }
                    if showsDiary {
                        NavigationLink(value: Route.nutrition(day: HouseholdDay.string(for: .now))) {
                            HStack(spacing: CubbyTokens.Space.md) {
                                Image(CubbyIcon.food).foregroundStyle(AppDomain.plan.color).cubbyIconSlot()
                                Text("Nutrition diary")
                            }.frame(minHeight: CubbyTokens.touchTarget)
                        }
                        .accessibilityIdentifier("library.diary")
                        .listRowInsets(browseRowInsets)
                    }
                }
            }
            ForEach(SidebarManifest.sections) { section in
                let destinations = section.destinations.filter {
                    ($0.entity != nil || $0.nativeDestination == .section(.calendar))
                        && $0.nativeDestination != nil && matchesQuery($0)
                }
                let includesCatalog = section.id == "pantry" && showsCatalog
                if !destinations.isEmpty || includesCatalog {
                    Section {
                        ForEach(destinations, id: \.route) { destination in
                            if let key = destination.entity {
                                row(for: EntityCatalog[key])
                                    .listRowInsets(browseRowInsets)
                                if key == .product, includesCatalog {
                                    catalogRow.listRowInsets(browseRowInsets)
                                }
                            } else {
                                calendarRow(destination)
                                    .listRowInsets(browseRowInsets)
                            }
                        }
                        if includesCatalog && !destinations.contains(where: { $0.entity == .product }) {
                            catalogRow.listRowInsets(browseRowInsets)
                        }
                    } header: {
                        headerTitle(section.label, domain: section.domain.map { AppDomain($0) })
                    }
                }
            }
            if !webDestinations.isEmpty {
                Section {
                    ForEach(webDestinations, id: \.route) { destination in
                        OpenOnWebButton(target: destination.webTarget) {
                            HStack(spacing: CubbyTokens.Space.md) {
                                if let key = destination.entity {
                                    DomainMark(key, style: .symbol, size: 15, hued: true)
                                        .cubbyIconSlot()
                                }
                                Text("Open \(destination.label) on web")

                                Spacer(minLength: CubbyTokens.Space.sm)
                                Image(.open)
                                    .foregroundStyle(.secondary)
                            }
                            .frame(minHeight: CubbyTokens.touchTarget)
                        }
                        .accessibilityIdentifier(
                            "browse.web.\(destination.entity?.rawValue ?? destination.route)"
                        )
                        .listRowInsets(browseRowInsets)
                    }
                } header: {
                    headerTitle("More on web")
                }
            }
            Section {
                NavigationLink(value: Route.activityList) {
                    Label("Work", icon: AppSection.activity.symbol)
                        .frame(minHeight: CubbyTokens.touchTarget)
                }
                .accessibilityIdentifier("library.work")
                .listRowInsets(browseRowInsets)
                NavigationLink(value: Route.auditHistory) {
                    Label("Changes", icon: .pending)
                        .frame(minHeight: CubbyTokens.touchTarget)
                }
                .accessibilityIdentifier("library.changes")
                .listRowInsets(browseRowInsets)
                Button {
                    model.navigator.openGraph()
                } label: {
                    Label("Graph", icon: .graph)
                        .frame(minHeight: CubbyTokens.touchTarget)
                }
                .listRowInsets(browseRowInsets)
            } header: {
                headerTitle("Explore")
            }
        }

        private func headerTitle(_ title: String, domain: AppDomain? = nil) -> some View {
            HStack(spacing: CubbyTokens.Space.sm) {
                if let domain { DomainMark(domain, style: .chip, size: 7) }
                Text(title).font(.subheadline.weight(.semibold)).textCase(nil)
                Spacer()
            }
            .listRowInsets(
                EdgeInsets(
                    top: 0, leading: CubbyTokens.Space.md,
                    bottom: 0, trailing: CubbyTokens.Space.md
                )
            )
        }

        /// Calendar pushes in a compact width; in an iPad sidebar it is a tab of its own.
        @ViewBuilder
        private func calendarRow(_ destination: SidebarManifest.Destination) -> some View {
            let label = HStack(spacing: CubbyTokens.Space.md) {
                Image(destination.icon ?? AppSection.calendar.symbol)
                    .foregroundStyle(AppDomain.plan.color)
                    .cubbyIconSlot()
                Text(destination.label)
                Spacer(minLength: CubbyTokens.Space.sm)
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .accessibilityIdentifier("library.calendar")
            if sizeClass == .compact {
                NavigationLink(value: Route.calendar(CalendarRequest())) { label }
            } else {
                Button {
                    model.navigator.openCalendar()
                } label: {
                    label.contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }

        private func row(for descriptor: EntityDescriptor) -> some View {
            NavigationLink(value: Route.entityList(descriptor.key)) {
                EntityBrowseRow(
                    descriptor: descriptor,
                    count: model.browseCounts.count(for: descriptor.key)
                )
            }
        }

        private var catalogRow: some View {
            NavigationLink(value: Route.catalogHome) {
                HStack(spacing: CubbyTokens.Space.md) {
                    Image(.grid)
                        .foregroundStyle(AppDomain.pantry.color)
                        .cubbyIconSlot()
                    Text("Catalog")
                    Spacer(minLength: CubbyTokens.Space.sm)
                }
                .frame(minHeight: CubbyTokens.touchTarget)
                .accessibilityIdentifier("library.inventory.catalog")
            }
        }

        /// The row owns its own 44pt height, so the list must not add its default vertical padding.
        private var browseRowInsets: EdgeInsets {
            EdgeInsets(
                top: 0, leading: CubbyTokens.Space.md,
                bottom: 0, trailing: CubbyTokens.Space.md
            )
        }

        private func matchesQuery(_ destination: SidebarManifest.Destination) -> Bool {
            query.isEmpty || destination.label.localizedCaseInsensitiveContains(query)
                || destination.entity.map { EntityCatalog[$0].plural.localizedCaseInsensitiveContains(query) }
                    == true
        }

        private var webDestinations: [SidebarManifest.Destination] {
            SidebarManifest.sections.flatMap(\.destinations).filter {
                $0.entity != nil && $0.nativeDestination == nil && matchesQuery($0)
            }
        }
    }
#endif

#if os(iOS)
    /// One catalog row: the entity's own glyph in its domain color, its plural name, and (once loaded)
    /// how many records exist.
    private struct EntityBrowseRow: View {
        let descriptor: EntityDescriptor
        let count: Int?

        var body: some View {
            HStack(spacing: CubbyTokens.Space.md) {
                DomainMark(descriptor.key, style: .symbol, size: 15, hued: true)
                    .cubbyIconSlot()
                Text(descriptor.plural)

                Spacer(minLength: CubbyTokens.Space.sm)
                if let count { NativeCountBadge(count: count) }
            }
            .frame(minHeight: CubbyTokens.touchTarget)
            .accessibilityIdentifier("browse.catalog.\(descriptor.key.rawValue)")
        }
    }
#endif
