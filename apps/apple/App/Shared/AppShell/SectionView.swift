import CubbyAppCore
import CubbyAppServices
import CubbyCalendar
import CubbyCooking
import CubbyDesignSystem
import CubbyDesignSystemKitchenSink
import CubbyFinance
import CubbyKit
import CubbyPhoto
import CubbyRecordLists
import CubbyRecordUI
import CubbyRecordWorkflows
import CubbyRecords
import SwiftUI

/// Routes a top-level section to its screen and owns the shared `Route` destinations, so the
/// iOS tab stacks and the macOS detail column resolve pushes identically.
struct SectionView: View {
    let section: AppSection

    var body: some View {
        Group {
            switch section {
            case .today: TodayView()
            case .activity: ActivityView()
            case .capture: CameraView()
            case .photos: PhotosRootView()
            case .browse:
                BrowseRootView(title: SidebarManifest.Root.records.label) { HealthArchiveView() }
            case .explore: ExploreWorkspaceView()
            case .search: SearchView()
            case .dev: DevView()
            case .settings: SettingsView(isSidebarRoot: true)
            case .graph: GraphWorkspaceView()
            case .calendar: CalendarScreen(host: .section)
            }
        }
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .navigationDestination(for: Route.self) { route in
            RouteDestinationView(route: route, stack: .navigator)
        }
    }
}

/// iOS destinations stay stable even while a nested Activity or Photos screen is visible.
#if os(iOS)
    struct PhoneTabRootView: View {
        let tab: PhoneTab

        var body: some View {
            Group {
                switch tab {
                case .today: TodayView()
                case .work: ActivityView()
                case .plan: CalendarScreen(host: .section)
                case .records:
                    BrowseRootView(title: SidebarManifest.Root.records.label) { HealthArchiveView() }
                case .explore: ExploreWorkspaceView()
                case .capture: CameraView()
                case .settings: SettingsView(isSidebarRoot: true)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: Route.self) { RouteDestinationView(route: $0, stack: .navigator) }
        }
    }
#endif

/// Every `Route`'s screen, installed as `AppHooks.routeDestination` so the modules below the app
/// push screens they cannot import through `RouteDestinationView`.
struct AppRouteDestinationView: View {
    @Environment(AppModel.self) private var model
    @AppStorage(HostedRecords.enabledKey) private var hostsRecords = false
    let route: Route

    var body: some View {
        if hostsRecords, let path = HostedRecords.path(for: route) {
            HostedRecordView(path: path).id(path)
        } else {
            native
        }
    }

    @ViewBuilder private var native: some View {
        switch route {
        case .activityList: ActivityView()
        case .workResearch(let entity):
            WorkResearchView(initialEntity: entity).id(entity).id(model.sessionGeneration)
        case .auditHistory: AuditHistoryView()
        case .spendingBreakdown: SpendingBreakdownView()
        case .healthArchive: HealthArchiveView()
        case .graph(let root): GraphWorkspaceView(initialRoot: root)
        case .nutrition(let day):
            DailyNutritionView(day: day)
                .toolbar {
                    ToolbarItem {
                        NavigationLink("Health") { HealthArchiveView().id("\(model.baseURL)|\(model.phase)") }
                    }
                }
        case .localActivity(BackgroundActivity.healthImportID): HealthArchiveView()
        case .localActivity(let id): LocalActivityDetailView(id: id)
        case .entityDetail(.image, let id): ImageEntityDetailView(id: ImageCode(id))
        case .entityDetail(.run, let id): RunConsoleView(runID: id).id(id)
        // Keyed by record: a deep link opened over a visible detail reuses this view's
        // identity, and its model/sections are bound to the first record's descriptor.
        case .entityDetail(let key, let id):
            EntityDetailView(key: key, id: id).id("\(key.rawValue)/\(id)")
        case .connectedRecords(let source, let viewKey):
            ConnectedRecordsListView(source: source, viewKey: viewKey)
        case .entityList(let key, let filters, let savedView):
            EntityListView(key: key, filters: filters, savedViewID: savedView)
        case .locationPhotoPass(let scope): LocationPhotoPassView(scope: scope)
        case .dev: DevView()
        case .designSystem(let layer):
            DesignSystemKitchenSinkView(
                initialLayer: layer,
                appEntries: KitchenSinkAppCatalog.entries
            )
        case .settings: SettingsView()
        case .calendar(let request): CalendarScreen(request: request, host: .pushed)
        case .photos: PhotosRootView()
        case .explore(let query): ExploreWorkspaceView(initialQuery: query)
        case .catalogHome: CatalogHomeView(standalone: true)
        case .productRatings: ProductRatingsView()
        }
    }
}

/// Curated higher-module chrome (`CubbyRecordUI`, `CubbyAppCore`) injected into
/// `DesignSystemKitchenSinkView` as standard `DesignSystemCatalogEntry` items so search, card
/// chrome, counts, and Worst-case simulation stay unified with `CubbyDesignSystem`.
private enum KitchenSinkAppCatalog {
    static let entries: [DesignSystemCatalogEntry] =
        [
            .rendered(
                "deliveryActivity", layer: .widgets, title: "Delivery Live Activity",
                files: ["App/LiveActivity/Shared/DeliveryViews.swift"],
                summary:
                    "Lock Screen and Dynamic Island • out for delivery, delayed, mixed, delivered, overflow."
            ) { DeliverySpecimen(worstCase: $0.worstCase) },
            .rendered(
                "entityRefPill", layer: .entityChrome,
                title: "SelectableEntityChip",
                files: ["CubbyRecordUI/Reference/SelectableEntityChip.swift"],
                summary:
                    "Selectable record choice pill across domains with type codes, facts, badges, and disabled state."
            ) { EntityRefPillSpecimen(config: $0) },
            .rendered(
                "openOnWebButton", layer: .entityChrome,
                title: "OpenOnWebButton",
                files: ["CubbyAppCore/AppShell/OpenOnWebButton.swift"],
                summary:
                    "Reviewed web handoff control with Safari symbol, trailing arrow, and Copy link context menu."
            ) { OpenOnWebButtonSpecimen(config: $0) },
        ] + DeviceWorkSpecimens.entries + PulseSpecimens.entries + RecordSpecimens.entries
}

private struct EntityRefPillSpecimen: View {
    let config: KitchenSinkConfig
    @State private var selectedID = "PRD-4K7M"

    private var sampleRefs: [(ref: RecordReference, fact: String?, badge: String?, disabled: Bool)] {
        [
            (
                RecordReference(
                    entity: .product,
                    id: "PRD-4K7M",
                    title: config.pick(
                        "Extra-Virgin Olive Oil",
                        "Extra-Virgin Cold-Pressed Koroneiki Olive Oil, 3 L Tin (Case of 6)"
                    ),
                    emoji: "🫒"
                ),
                config.pick("750 mL", "18,000 mL · 6 tins"),
                "default",
                false
            ),
            (
                RecordReference(
                    entity: .recipe,
                    id: "RCP-2M8K",
                    title: config.pick(
                        "Sheet-Pan Lemon Chicken",
                        "Slow-Roasted Meyer Lemon & Rosemary Sheet-Pan Chicken with Preserved Olives"
                    ),
                    emoji: "🍋"
                ),
                config.pick("4 servings", "12 servings"),
                nil,
                false
            ),
            (
                RecordReference(
                    entity: .location,
                    id: "LOC-A3F2",
                    title: config.pick(
                        "Pantry Shelf B",
                        "Basement / Utility Room / Tall Steel Shelving Unit / Clear Bin #3"
                    )
                ),
                config.pick("18 items", "1,482 items"),
                nil,
                false
            ),
            (
                RecordReference(
                    entity: .purchase,
                    id: "PUR-9Q1T",
                    title: config.pick(
                        "Local Co-op Order #4182",
                        "Northern Distribution Wholesale Partners Consolidated Quarterly Order #418299"
                    )
                ),
                config.pick("$84.20", "$14,829.75"),
                nil,
                false
            ),
            (
                RecordReference(
                    entity: .task,
                    id: "TSK-5V3N",
                    title: "Replace water filter"
                ),
                nil,
                "disabled",
                true
            ),
        ]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                ForEach(sampleRefs, id: \.ref.id) { item in
                    SelectableEntityChip(
                        reference: item.ref,
                        selected: selectedID == item.ref.id,
                        showsTypeCode: true,
                        fact: item.fact,
                        badge: item.badge,
                        disabled: item.disabled,
                        allowsOpenRecord: false
                    ) {
                        selectedID = item.ref.id
                    }
                }
            }
            Text("Selected pill: \(selectedID) (synthetic preview — open disabled)")
                .font(.caption.monospaced())
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
    }
}

private struct OpenOnWebButtonSpecimen: View {
    let config: KitchenSinkConfig
    @State private var lastTappedPath: String?

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            OpenOnWebButton(
                target: .record(id: "PRD-4K7M", section: RecordSectionKey.Product.nutrition),
                label: config.pick(
                    "Review data quality on web",
                    "Review synthetic product data quality, provenance & enrichment gaps on web"
                ),
                onOpenOverride: { lastTappedPath = $0.path }
            )
            OpenOnWebButton(
                target: .route(path: "/work"),
                label: config.pick(
                    "Open Work on web",
                    "Open Household Work Queue & Reconciliation Inbox on web"
                ),
                onOpenOverride: { lastTappedPath = $0.path }
            )
            if let lastTappedPath {
                Text("Preview intercepted browser launch → \(lastTappedPath)")
                    .font(.caption.monospaced())
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }
}
