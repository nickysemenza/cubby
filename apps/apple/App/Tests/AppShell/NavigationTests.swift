import CubbyKit
import SwiftUI
import Testing

@testable import Cubby
@testable import CubbyAppCore
@testable import CubbyDesignSystem
@testable import CubbyRecordUI
@testable import CubbyRecordWorkflows

@MainActor
@Suite("Navigation")
struct NavigationTests {
    #if os(iOS)
        @Test func wardrobeOpensAndReturnsToTheExistingCubbyStack() throws {
            let navigator = Navigator()
            let path: [Route] = [.entityDetail(.product, id: "PRD-1234")]
            navigator.section = .browse
            navigator.paths[.browse] = path
            #expect(navigator.wardrobeSession == nil)

            navigator.open(.wardrobe)
            let shortcut = try #require(navigator.wardrobeSession)
            #expect(navigator.section == .browse)
            #expect(navigator.paths[.browse] == path)

            navigator.wardrobeSession = nil
            navigator.openEntityList(.inventory, savedView: "wardrobe")
            let savedView = try #require(navigator.wardrobeSession)
            #expect(savedView.id != shortcut.id)
            #expect(navigator.paths[.browse] == path)

            navigator.open(.today)
            #expect(navigator.wardrobeSession == nil)
            #expect(navigator.section == .today)
            #expect(navigator.paths[.browse] == path)
        }
    #endif

    #if os(macOS)
        /// Mac Settings is a separate window, so a section stored by an older build must not put
        /// Settings back in the main window.
        @Test func restoringAStoredSettingsSectionKeepsTheMainWindowAndBrowseContext() throws {
            let navigator = Navigator()
            navigator.macDestination = .entity(.product)
            let selection = record(.product, "PRD-1")
            navigator.selectedRecords[.browse] = selection
            navigator.paths[.browse] = [.entityDetail(.product, id: "PRD-1")]
            let saved = try JSONEncoder().encode(navigator.restoration)

            let restored = Navigator()
            restored.restore(section: AppSection.settings.rawValue, navigation: saved)
            #expect(restored.section == .today)
            restored.macDestination = .entity(.product)
            #expect(restored.selectedRecords[.browse] == selection)
            #expect(restored.paths[.browse] == [.entityDetail(.product, id: "PRD-1")])
        }
    #endif

    @Test func sharedSidebarRoutesNativeListsAndPreservesConfiguredWebOrigin() throws {
        let server = try #require(URL(string: "https://cubby.example.com:8443/"))
        let destinations = SidebarManifest.sections.flatMap(\.destinations)
        for destination in destinations {
            if let entity = destination.entity {
                #expect(EntityCatalog.all.contains { $0.key == entity })
                if EntityCatalog.browsable.contains(where: { $0.key == entity }),
                    entity.nativeActions.contains(.list), destination.query.isEmpty
                {
                    #expect(destination.nativeDestination == .entity(entity))
                    continue
                }
                #expect(destination.nativeDestination == nil)
            }
            if destination.nativeDestination == nil {
                let url = WebHandoff(baseURL: server).url(destination.webTarget)
                #expect(url.scheme == server.scheme)
                #expect(url.host == server.host)
                #expect(url.port == server.port)
                #expect(url.path == destination.route)
                if !destination.query.isEmpty {
                    let parts = try #require(URLComponents(url: url, resolvingAgainstBaseURL: false))
                    let expected = destination.query.sorted { $0.key < $1.key }.map {
                        URLQueryItem(name: $0.key, value: $0.value)
                    }
                    #expect(parts.queryItems == expected)
                }
            }
        }
        #expect(SidebarManifest.destination(.today).nativeDestination == .section(.today))
        #expect(SidebarManifest.destination(.work).nativeDestination == .section(.activity))
        #expect(SidebarManifest.destination(.calendar).nativeDestination == .section(.calendar))
        #expect(SidebarManifest.destination(.explore).nativeDestination == .section(.explore))
        #expect(SidebarManifest.destination(.graph).nativeDestination == .section(.graph))
        #expect(SidebarManifest.destination(.garden).label == "Garden year")
        #expect(
            WebHandoff(baseURL: server).url(SidebarManifest.destination(.garden).webTarget).absoluteString
                == "https://cubby.example.com:8443/garden?mode=plan")
        // Maintenance is one view of Tasks, so it must not open the plain native Task list.
        let maintenance = SidebarManifest.destination(.maintenance)
        #expect(maintenance.route == SidebarManifest.destination(.tasks).route)
        #expect(maintenance.nativeDestination == nil)
    }

    /// Mac screens drop their own copies of these links, so the sidebar has to carry all of them.
    @Test func sidebarLinksCoverEveryRootDestinationTheMacScreensDrop() {
        for root in [SidebarManifest.Root.work, .plan, .explore] {
            let owned = SidebarManifest.destinations(in: root).filter {
                $0.nativeDestination != .section(root.section)
            }
            #expect(Set(root.links.map(\.id)) == Set(owned.map(\.id)))
        }
        #expect(SidebarManifest.Root.today.links.isEmpty)
    }

    /// Two rows with one selection value would both highlight, and a list can select only one.
    @Test func sidebarRowsNeverShareASelection() {
        let navigator = Navigator()
        for root in SidebarManifest.Root.allCases {
            navigator.macDestination = .section(root.section)
            var rows: [SidebarDestination] = [
                .section(.capture), .section(.photos), .section(.search),
            ]
            for listed in SidebarManifest.Root.allCases {
                rows.append(.section(listed.section))
                rows += navigator.sidebarLinks(in: listed).compactMap(\.nativeDestination)
            }
            #expect(Set(rows).count == rows.count)
        }
    }

    @Test func sidebarShowsEveryRootsVisibleLinksAndTheOpenRootsRest() {
        let navigator = Navigator()
        for root in SidebarManifest.Root.allCases {
            navigator.macDestination = .section(root.section)
            #expect(navigator.sidebarRoot == root)
            for other in SidebarManifest.Root.allCases {
                #expect(
                    navigator.sidebarLinks(in: other) == (other == root ? other.links : other.visibleLinks))
            }
            #expect(Array(root.links.prefix(root.visibleLinks.count)) == root.visibleLinks)
        }
    }

    @Test func sidebarRootFollowsTheOpenListAndStaysForDeviceTools() {
        let navigator = Navigator()
        navigator.macDestination = .entity(.task)
        #expect(navigator.section == .browse)
        #expect(navigator.sidebarRoot == .plan)

        for section in [AppSection.search, .photos, .capture] {
            navigator.section = section
            #expect(navigator.sidebarRoot == .plan)
        }

        // A list with no link of its own is added under its root while it is open.
        #expect(!SidebarManifest.Root.records.links.contains { $0.id == .locations })
        navigator.macDestination = .entity(.location)
        #expect(navigator.sidebarRoot == .records)
        #expect(navigator.sidebarLinks(in: .records).last?.id == .locations)
        navigator.macDestination = .section(.browse)
        #expect(navigator.sidebarLinks(in: .records) == SidebarManifest.Root.records.links)
    }

    @Test func sharedRootsMatchManifestOrder() {
        #expect(SidebarManifest.Root.allCases == [.today, .work, .plan, .records, .explore])
        #expect(AppSection.tabs == [.today, .activity, .calendar, .browse, .explore])
        #expect(SidebarManifest.destination(.inventory).nativeDestination == .entity(.inventory))
        #expect(SidebarManifest.destination(.sources).nativeDestination == nil)
        #expect(SidebarManifest.destination(.sources).webTarget == .route(path: "/system/sources"))
        #expect(SidebarManifest.destination(.explore).matchesSearch("Plot"))
        #expect(SidebarManifest.destination(.health).matchesSearch("Sleep"))
        #expect(SidebarManifest.destination(.garden).matchesSearch("Garden plan"))
    }

    /// A sidebar entity opens natively only when the app can browse and list it; any other entity
    /// entry falls back to its web route.
    @Test func sidebarEntityOpensNativelyOnlyWhenBrowsable() {
        for destination in SidebarManifest.sections.flatMap(\.destinations) {
            guard let entity = destination.entity else { continue }
            let native =
                EntityCatalog.browsable.contains { $0.key == entity }
                && entity.nativeActions.contains(.list) && destination.query.isEmpty
            if native {
                #expect(destination.nativeDestination == .entity(entity))
            } else {
                #expect(destination.nativeDestination == nil)
                #expect(destination.webTarget == .route(path: destination.route, query: destination.query))
            }
        }
    }

    @Test func sidebarEntitySelectionOwnsBrowseDestination() {
        let navigator = Navigator()
        navigator.selectedRecords[.browse] = record(.location, "LOC-OLD")
        navigator.paths[.browse] = [.entityDetail(.location, id: "LOC-OLD")]

        navigator.macDestination = .entity(.product)

        #expect(navigator.section == .browse)
        #expect(navigator.browseKey == .product)
        #expect(navigator.selectedRecords[.browse] == nil)
        #expect(navigator.paths[.browse] == [])
        #expect(navigator.macDestination == .entity(.product))
    }

    @Test func windowRestorationRetainsDestinationSelectionAndIndependentPaths() throws {
        let original = Navigator()
        original.macDestination = .entity(.product)
        original.selectRecord(record(.product, "PRD-2345"), in: .browse)
        original.paths[.browse] = [.entityDetail(.location, id: "LOC-2345")]
        original.paths[.capture] = [.locationPhotoPass(scope: nil)]
        original.paths[.activity] = [.entityList(.run, filters: EntityFilterState(["status": ["running"]]))]
        let data = try JSONEncoder().encode(original.restoration)
        let restored = Navigator()

        restored.restore(section: original.section.rawValue, navigation: data)
        #expect(restored.macDestination == .entity(.product))
        #expect(restored.restoration == original.restoration)
        restored.macDestination = .section(.today)
        restored.macDestination = .entity(.product)
        #expect(restored.restoration == original.restoration)

        restored.selectFirstRecordIfNeeded([record(.product, "PRD-6789")], in: .browse)
        #expect(restored.selectedRecords[.browse] == record(.product, "PRD-2345"))
        restored.open(.audit(location: LocationCode("LOC-6789")))
        restored.restore(section: original.section.rawValue, navigation: data)
        #expect(restored.section == .capture)
        #expect(restored.paths[.capture] == [])
    }

    @Test func legacyRestorationResetsTransientPathsOnceWhilePreservingSavedViews() throws {
        // A v1 snapshot omits `version` and may hold obsolete transient paths alongside a durable
        // saved-view route.
        let v1 = Navigator.Restoration(
            version: 1,
            browseKey: .product,
            paths: [
                .browse: [
                    .entityDetail(.location, id: "LOC-STALE"),
                    .entityList(.task, savedView: "my-tasks"),
                ],
                .today: [.auditHistory],
            ],
            selectedRecords: [.browse: record(.product, "PRD-2345")],
            selectedActivity: nil)
        let v1Data = try JSONEncoder().encode(v1)

        let migrated = Navigator()
        migrated.restore(section: AppSection.browse.rawValue, navigation: v1Data)
        #expect(migrated.browseKey == .product)
        #expect(migrated.selectedRecords[.browse] == record(.product, "PRD-2345"))
        #expect(migrated.paths[.browse] == [.entityList(.task, savedView: "my-tasks")])
        #expect(migrated.paths[.today] == nil)
        #expect(migrated.restoration.version == Navigator.Restoration.currentVersion)

        // Subsequent saves encode v2, so transient paths restore normally after the one-time reset.
        migrated.paths[.browse]?.append(.entityDetail(.product, id: "PRD-2345"))
        let v2Data = try JSONEncoder().encode(migrated.restoration)
        let second = Navigator()
        second.restore(section: migrated.section.rawValue, navigation: v2Data)
        #expect(second.paths[.browse] == migrated.paths[.browse])
    }

    @Test func initialRecordSelectionFillsDetailWithoutDiscardingHistory() {
        let navigator = Navigator()
        navigator.paths[.browse] = [.entityDetail(.location, id: "LOC-2345")]
        navigator.selectFirstRecordIfNeeded([], in: .browse)
        #expect(navigator.selectedRecords[.browse] == nil)
        navigator.selectFirstRecordIfNeeded([record(.product, "PRD-2345")], in: .browse)
        #expect(navigator.selectedRecords[.browse] == record(.product, "PRD-2345"))
        #expect(navigator.paths[.browse] == [.entityDetail(.location, id: "LOC-2345")])
    }

    @Test func selectingSameSidebarEntityPreservesRecordContext() {
        let navigator = Navigator()
        let selection = record(.product, "PRD-1")
        navigator.macDestination = .entity(.product)
        navigator.selectedRecords[.browse] = selection
        navigator.paths[.browse] = [.entityDetail(.location, id: "LOC-RELATED")]

        navigator.macDestination = .entity(.product)

        #expect(navigator.selectedRecords[.browse] == selection)
        #expect(navigator.paths[.browse] == [.entityDetail(.location, id: "LOC-RELATED")])
    }

    @Test func selectingBrowseRootClearsSpecializedBrowseDestination() {
        let navigator = Navigator()
        navigator.macDestination = .entity(.location)
        navigator.selectedRecords[.browse] = record(.product, "PRD-1")
        navigator.paths[.browse] = [.entityDetail(.location, id: "LOC-1")]

        navigator.macDestination = .section(.browse)

        #expect(navigator.section == .browse)
        #expect(navigator.browseKey == nil)
        #expect(navigator.macDestination == .section(.browse))
        #expect(navigator.selectedRecords[.browse] == nil)
        #expect(navigator.paths[.browse] == [])
    }

    @Test func recordSelectionClearsOnlyItsSectionsDetailHistory() {
        let navigator = Navigator()
        navigator.paths[.browse] = [.entityDetail(.location, id: "LOC-RELATED")]
        navigator.paths[.search] = [.entityDetail(.recipe, id: "RCP-RELATED")]

        navigator.selectRecord(record(.product, "PRD-1"), in: .browse)

        #expect(navigator.selectedRecords[.browse] == record(.product, "PRD-1"))
        #expect(navigator.paths[.browse] == [])
        #expect(navigator.paths[.search] == [.entityDetail(.recipe, id: "RCP-RELATED")])
    }

    @Test func pathBindingsRemainIndependentAcrossSections() {
        let navigator = Navigator()
        let browsePath = navigator.path(for: .browse)
        let searchPath = navigator.path(for: .search)

        browsePath.wrappedValue = [.entityList(.product)]
        searchPath.wrappedValue = [.entityDetail(.recipe, id: "RCP-1")]

        #expect(browsePath.wrappedValue == [.entityList(.product)])
        #expect(searchPath.wrappedValue == [.entityDetail(.recipe, id: "RCP-1")])
    }

    @Test func openingRecordUsesPlatformNavigationContract() {
        let navigator = Navigator()
        navigator.section = .today
        let base = record(.product, "PRD-1")
        let related = record(.location, "LOC-2")
        var destination: RecordSelection?
        let binding = Binding(get: { destination }, set: { destination = $0 })
        navigator.selectedRecords[.search] = related
        navigator.paths[.search] = [.entityDetail(.location, id: related.id)]

        navigator.open(base, from: .column(.search, compactDestination: binding))
        #if os(macOS)
            #expect(navigator.selectedRecords[.search] == base)
            #expect(navigator.paths[.search] == [])
            #expect(destination == nil)
        #else
            #expect(destination == base)
            #expect(navigator.selectedRecords[.search] == related)
            #expect(navigator.paths[.search] == [.entityDetail(.location, id: related.id)])
        #endif
        #expect(navigator.section == .today)

        // A nested list, including one in a sheet, owns its destination. Opening a row must
        // neither pop Browse's root list nor navigate behind the sheet in Today or Activity.
        for section in [AppSection.today, .activity, .browse] {
            navigator.section = section
            navigator.paths[section] = [.entityList(.product)]
            navigator.selectedRecords[section] = base
            let before = navigator.restoration
            destination = nil

            navigator.open(related, from: .stack(binding))

            #expect(destination == related)
            #expect(navigator.restoration == before)
            #expect(navigator.section == section)
        }
    }

    @Test func entityDeepLinkReplacesWarmBrowseDetail() {
        let navigator = Navigator()
        navigator.section = .browse
        navigator.browseKey = .location
        navigator.selectedRecords[.browse] = record(.location, "LOC-OLD")
        navigator.paths[.browse] = [.entityDetail(.recipe, id: "RCP-OLD")]

        navigator.open(.entity(.product, id: "PRD-NEW"))

        #expect(navigator.launchLinkApplied)
        #expect(navigator.section == .browse)
        #if os(macOS)
            #expect(navigator.browseKey == .product)
            #expect(navigator.selectedRecords[.browse] == record(.product, "PRD-NEW"))
            #expect(navigator.paths[.browse] == [])
        #else
            #expect(navigator.paths[.browse] == [.entityDetail(.product, id: "PRD-NEW")])
        #endif
    }

    @Test(arguments: [AppSection.today, .search])
    func inPlaceEntityLinkRetainsOriginatingHistory(section: AppSection) {
        let navigator = Navigator()
        navigator.section = section
        navigator.paths[section] = [.locationPhotoPass(scope: nil)]

        navigator.openInPlace(.entity(.product, id: "PRD-1"))

        #expect(navigator.section == section)
        #expect(
            navigator.paths[section] == [
                .locationPhotoPass(scope: nil),
                .entityDetail(.product, id: "PRD-1"),
            ])
    }

    @Test func workflowDeepLinksSelectTheirSectionAndRootPath() {
        let navigator = Navigator()
        let location = LocationCode("LOC-1")

        // A sweep link names its location; an unscoped one leaves Camera in its last mode.
        navigator.open(.capture(location: location))
        #expect(navigator.section == .capture)
        #expect(navigator.paths[.capture] == [])
        #expect(
            navigator.takeCameraRequest() == CameraRequest(mode: .count, count: .sweep, location: location))
        #expect(navigator.takeCameraRequest() == nil)
        navigator.open(.capture(location: nil))
        #expect(navigator.takeCameraRequest() == CameraRequest(mode: nil, count: nil, location: nil))

        // A walk link opens the recount, never the sweep that writes on each read.
        navigator.open(.audit(location: location))
        #expect(navigator.section == .capture)
        #expect(navigator.paths[.capture] == [])
        #expect(
            navigator.takeCameraRequest() == CameraRequest(mode: .count, count: .recount, location: location))

        navigator.open(.identify)
        #expect(navigator.section == .capture)
        #expect(navigator.takeCameraRequest() == CameraRequest(mode: .identify, count: nil, location: nil))

        navigator.open(.search)
        #if os(iOS)
            #expect(navigator.showsSearch)
        #else
            #expect(navigator.section == .search)
            #expect(navigator.paths[.search] == [])
        #endif

        navigator.open(.today)
        #expect(navigator.section == .today)
        #expect(navigator.paths[.today] == [])
        #expect(!navigator.showsSearch)

        // A calendar link selects Plan and leaves its period and day for the screen to take once.
        navigator.open(.calendar(period: .month, date: "2026-03-14"))
        #expect(navigator.section == .calendar)
        #expect(navigator.takeCalendarRequest() == CalendarRequest(period: .month, date: "2026-03-14"))
        #expect(navigator.takeCalendarRequest() == nil)

        // An Explore link selects Explore and passes saved-report parameters once.
        navigator.open(.explore(query: ["report": "carrier-volume", "v": "2"]))
        #expect(navigator.section == .explore)
        #expect(navigator.paths[.explore] == [])
        #expect(navigator.takeExploreRequest()?.query == ["report": "carrier-volume", "v": "2"])
        #expect(navigator.takeExploreRequest() == nil)
    }

    @Test func exploreLinksIssueDistinctReloadTokensAndPreservePlainTabSwitch() throws {
        let navigator = Navigator()

        // Navigating to Explore without a link query (for example from Search) leaves any open
        // report intact rather than queuing a forced reload.
        navigator.openExplore()
        #expect(navigator.section == .explore)
        #expect(navigator.takeExploreRequest() == nil)

        navigator.open(.explore(query: ["report": "carrier-volume", "v": "2"]))
        let first = try #require(navigator.takeExploreRequest())
        #expect(first.query == ["report": "carrier-volume", "v": "2"])

        // Reopening the same Explore link gets a fresh token so edits in the web view are reset.
        navigator.open(.explore(query: ["report": "carrier-volume", "v": "2"]))
        let repeated = try #require(navigator.takeExploreRequest())
        #expect(repeated.query == first.query)
        #expect(repeated.token != first.token)

        // Opening a different Explore link replaces the target query with its own fresh token.
        navigator.open(.explore(query: ["preset": "spending"]))
        let different = try #require(navigator.takeExploreRequest())
        #expect(different.query == ["preset": "spending"])
        #expect(different.token != repeated.token)

        // Opening a bare `cubby://explore` link still issues a fresh request to reset the query.
        navigator.open(.explore(query: [:]))
        let bare = try #require(navigator.takeExploreRequest())
        #expect(bare.query.isEmpty)
        #expect(bare.token != different.token)
    }

    @Test func exploreOpenOnWebPrefersLiveEditedURLMinusNativeWorkspace() throws {
        let handoff = WebHandoff(baseURL: try #require(URL(string: "https://cubby.example.invalid")))
        let openingQuery = ["report": "carrier-volume"]

        let fallbackTarget = ExploreWorkspaceView.webTarget(currentURL: nil, query: openingQuery)
        #expect(
            handoff.url(fallbackTarget).absoluteString
                == "https://cubby.example.invalid/explore?report=carrier-volume")

        let editedURL = try #require(
            URL(
                string:
                    "https://cubby.example.invalid/explore?nativeWorkspace=explore&report=carrier-volume&granularity=week&formula=a%2Bb"
            ))
        let editedTarget = ExploreWorkspaceView.webTarget(currentURL: editedURL, query: openingQuery)
        #expect(
            handoff.url(editedTarget).absoluteString
                == "https://cubby.example.invalid/explore?report=carrier-volume&granularity=week&formula=a%2Bb"
        )
    }

    @Test func workExposesSharedManifestDestinationsEvenWithoutOpenReviews() throws {
        let server = try #require(URL(string: "https://cubby.example.com:8443/"))
        let handoff = WebHandoff(baseURL: server)
        let destinations = ActivityView.manifestDestinations

        #expect(
            destinations == SidebarManifest.destinations(in: .work).filter { $0.id != .work })
        #expect(!destinations.contains { $0.id == .work })
        #expect(
            destinations.map(\.id)
                == [.suggestedCategories, .transactionImports, .financeTriage, .sources])

        for (id, expectedPath) in [
            (SidebarManifest.DestinationID.suggestedCategories, "/categories/suggested"),
            (.transactionImports, "/transaction-imports"),
            (.financeTriage, "/finance/triage"),
            (.sources, "/system/sources"),
        ] {
            let destination = SidebarManifest.destination(id)
            #expect(destination.nativeDestination == nil)
            let target = destination.webTarget
            #expect(handoff.url(target).absoluteString == "https://cubby.example.com:8443\(expectedPath)")
        }
    }

    @Test func pendingValuesAreConsumedOnce() {
        let navigator = Navigator()
        navigator.pendingCaptureCode = "0123456789012"
        navigator.pendingSearchQuery = "tomatoes"

        #expect(navigator.takeCaptureCode() == "0123456789012")
        #expect(navigator.takeCaptureCode() == nil)
        #expect(navigator.takeSearchQuery() == "tomatoes")
        #expect(navigator.takeSearchQuery() == nil)
    }

    @Test func developerDestinationFollowsPlatformShell() {
        let navigator = Navigator()
        navigator.section = .browse

        navigator.open(.dev)

        #if os(iOS)
            #expect(navigator.section == .browse)
            #expect(navigator.paths[.browse] == [.dev])
            #expect(!AppSection.tabs.contains(.dev))
        #else
            #expect(navigator.section == .dev)
            #expect(navigator.paths[.dev] == [])
            // ⌘0 is Dev's own command; it is not numbered beside the sidebar's roots.
            #expect(!AppSection.tabs.contains(.dev))
        #endif
    }

    @Test func designSystemDeepLinkAndHelperFollowPlatformShell() {
        let navigator = Navigator()
        navigator.section = .browse

        navigator.open(.designSystem(layer: "machinery"))

        #expect(navigator.launchLinkApplied)
        #if os(iOS)
            #expect(navigator.section == .browse)
            #expect(navigator.paths[.browse] == [.designSystem(layer: "machinery")])
        #else
            #expect(navigator.section == .dev)
            #expect(navigator.paths[.dev] == [.designSystem(layer: "machinery")])
        #endif

        navigator.openDesignSystem()
        #if os(iOS)
            #expect(navigator.paths[.browse]?.last == .designSystem(layer: nil))
        #else
            #expect(navigator.section == .dev)
            #expect(navigator.paths[.dev] == [.designSystem(layer: nil)])
        #endif
    }

    @Test func menuCommandsTargetTheRecordInFrontThenTheList() {
        let navigator = Navigator()
        let handoff = WebHandoff(baseURL: URL(string: "https://cubby.example.invalid")!)
        func url() -> String? { navigator.commandTarget.map { handoff.url($0.webTarget).absoluteString } }

        navigator.section = .browse
        navigator.browseKey = .expense
        #expect(url() == "https://cubby.example.invalid/finance/expenses")

        navigator.selectedRecords[.browse] = record(.expense, "EXP-4K7M")
        #expect(url() == "https://cubby.example.invalid/EXP-4K7M")

        navigator.paths[.browse] = [.entityDetail(.product, id: "PRD-4K7M")]
        #expect(url() == "https://cubby.example.invalid/PRD-4K7M")

        navigator.section = .activity
        navigator.selectedActivity = .serverRun("RUN-4K7M")
        #expect(url() == "https://cubby.example.invalid/RUN-4K7M")

        navigator.section = .today
        #expect(navigator.commandTarget == nil)
    }

    @Test func narrowingTheWindowAlwaysSelectsAVisibleTab() {
        for previous in PhoneTab.allCases where previous != .capture {
            for tab in PhoneTab.allCases {
                let selection = tab.visibleSelection(behindCapture: previous, compact: true)
                #expect(PhoneTab.primary.contains(selection))
                if PhoneTab.primary.contains(tab) {
                    #expect(selection == tab)
                } else if PhoneTab.primary.contains(previous) {
                    #expect(selection == previous)
                }
            }
            #expect(PhoneTab.capture.visibleSelection(behindCapture: previous, compact: false) == previous)
        }
    }

    #if os(iOS)
        @Test func compactSettingsRetainsItsDetailAndOtherTabHistory() {
            let navigator = Navigator()
            navigator.paths[.today] = [.activityList]
            navigator.paths[.browse] = [.auditHistory]
            navigator.phoneTab = .settings
            navigator.paths[.settings] = [.dev]

            navigator.adaptSettingsToCompactNavigation()

            #expect(navigator.phoneTab == .today)
            #expect(navigator.paths[.today] == [.activityList, .settings, .dev])
            #expect(navigator.paths[.browse] == [.auditHistory])
            navigator.adaptSettingsToCompactNavigation()
            #expect(navigator.paths[.today] == [.activityList, .settings, .dev])
        }

        @Test func phoneTabsKeepIndependentNavigationPaths() {
            let navigator = Navigator()
            let today = navigator.path(for: PhoneTab.today)
            let records = navigator.path(for: PhoneTab.records)
            let explore = navigator.path(for: PhoneTab.explore)
            today.wrappedValue = [.activityList]
            records.wrappedValue = [.photos, .entityDetail(.image, id: "IMG-4K7M")]
            explore.wrappedValue = [.entityDetail(.product, id: "PRD-4K7M")]

            navigator.phoneTab = .plan
            #expect(navigator.phoneTab == .plan)
            #expect(today.wrappedValue == [.activityList])
            #expect(records.wrappedValue == [.photos, .entityDetail(.image, id: "IMG-4K7M")])
            #expect(explore.wrappedValue == [.entityDetail(.product, id: "PRD-4K7M")])
        }

        @Test func legacyLinksAndGlobalSearchLandInConsolidatedPhoneDestinations() {
            let navigator = Navigator()

            #expect(PhoneTab.primary == [.today, .work, .plan, .records, .explore])
            #expect(AppSection.tabs == PhoneTab.primary.map(\.rootSection))
            #expect(PhoneTab.today.title == "Today")
            #expect(PhoneTab.today.symbol == .today)
            #expect(PhoneTab.work.title == "Work")
            #expect(PhoneTab.plan.title == "Plan")
            #expect(PhoneTab.records.title == "Records")
            #expect(PhoneTab.explore.title == "Explore")

            // Photos lives first in Records: a link selects Records and pushes Photos at its root.
            navigator.paths[.today] = [.auditHistory]
            navigator.open(.photos)
            #expect(navigator.phoneTab == .records)
            #expect(navigator.section == .browse)
            #expect(navigator.path(for: PhoneTab.records).wrappedValue == [.photos])
            #expect(navigator.path(for: PhoneTab.today).wrappedValue == [.auditHistory])

            // Calendar opens the primary Plan tab directly on both iPhone and iPad.
            navigator.open(.calendar(period: .week, date: "2026-03-14"))
            #expect(navigator.phoneTab == .plan)
            #expect(navigator.section == .calendar)
            #expect(navigator.takeCalendarRequest() == CalendarRequest(period: .week, date: "2026-03-14"))

            // Global Search overlays the active root without leaving it, and dismisses Capture.
            navigator.openCamera(mode: .code)
            #expect(navigator.phoneTab == .capture)
            navigator.open(.search)
            #expect(navigator.showsSearch)
            #expect(navigator.phoneTab == .plan)

            navigator.open(.activity(run: "RUN-4K7M"))
            #expect(navigator.phoneTab == .work)
            #expect(!navigator.showsSearch)
            #expect(navigator.path(for: PhoneTab.work).wrappedValue == [])
            #expect(navigator.selectedActivity == .serverRun("RUN-4K7M"))

            navigator.openCamera(mode: .photo)
            #expect(navigator.phoneTab == .capture)
        }

        @Test func legacyStoredPhoneSectionsMigrateToConsolidatedRoots() {
            let photosNav = Navigator()
            photosNav.restore(section: AppSection.photos.rawValue, navigation: nil)
            #expect(photosNav.phoneTab == .records)
            #expect(photosNav.paths[.browse] == [.photos])

            let searchNav = Navigator()
            searchNav.restore(section: AppSection.search.rawValue, navigation: nil)
            #expect(searchNav.phoneTab == .today)
        }

        @Test func everyHomeScreenQuickActionIsALinkAndPhotosOpensPhotosInRecords() throws {
            let items = try #require(
                Bundle.main.object(forInfoDictionaryKey: "UIApplicationShortcutItems") as? [[String: Any]])
            let links = try items.map { item in
                let type = try #require(item["UIApplicationShortcutItemType"] as? String)
                return try #require(URL(string: type).flatMap { CubbyLink(url: $0) }, "\(type)")
            }
            #expect(links.contains(.photos))

            let navigator = Navigator()
            navigator.section = .today
            navigator.open(try #require(CubbyLink(url: URL(string: "cubby://photos")!)))
            #expect(navigator.phoneTab == .records)
            #expect(navigator.paths[.browse] == [.photos])
        }
    #endif

    @Test func workspaceReplacementRemovesTheAbsorbedRecordFromBackHistory() throws {
        let message = try NativeWorkspaceMessage.decode([
            "version": 1, "type": "navigate", "entity": "inventory", "id": "INV-4K7M", "replace": true,
        ])
        let destination = try #require(message.record)
        #expect(message.replace)
        let navigator = Navigator()
        navigator.section = .browse
        navigator.paths[.browse] = [.entityList(.inventory), .entityDetail(.inventory, id: "INV-7M4K")]

        navigator.replaceCurrentRecord(with: record(destination.entity, destination.id))

        #expect(
            navigator.paths[.browse] == [.entityList(.inventory), .entityDetail(.inventory, id: "INV-4K7M")])
    }

    @Test func closingARecordPopsItAndLeavesTheRest() {
        let navigator = Navigator()
        navigator.section = .browse
        navigator.paths[.browse] = [.entityList(.product), .entityDetail(.product, id: "PRD-4K7M")]
        navigator.closeRecord(record(.product, "PRD-7M4K"))
        #expect(navigator.paths[.browse]?.count == 2)
        navigator.closeRecord(record(.product, "PRD-4K7M"))
        #expect(navigator.paths[.browse] == [.entityList(.product)])
        navigator.selectedRecords[.browse] = record(.product, "PRD-4K7M")
        navigator.closeRecord(record(.product, "PRD-4K7M"))
        #expect(navigator.selectedRecords[.browse] == nil)
    }

    #if os(macOS)
        @Test func workspaceReplacementUpdatesTheSelectedRecordWithoutAddingHistory() {
            let navigator = Navigator()
            navigator.section = .browse
            navigator.selectedRecords[.browse] = record(.inventory, "INV-7M4K")

            navigator.replaceCurrentRecord(with: record(.inventory, "INV-4K7M"))

            #expect(navigator.selectedRecords[.browse] == record(.inventory, "INV-4K7M"))
            #expect(navigator.paths[.browse]?.isEmpty != false)
        }
    #endif

    // A briefing row nested its title link inside the row link, and one tap pushed two
    // screens. The row is now exactly one link to its task; the project it mentions is a menu
    // reference and Done is a command beside the link.
    @Test func aBriefingRowIsExactlyOneLinkToItsTask() throws {
        let report = try JSONDecoder().decode(
            EntityReportOut.self,
            from: Data(
                #"""
                {"blocks":[{"kind":"records","empty":"No tasks","rows":[{"entity":"task","id":"TSK-2345",
                 "title":"Water seedlings","trailing":null,
                 "lines":[{"text":"Garden refresh","ref":{"entity":"project","id":"PRJ-2345"}}],
                 "commands":[{"id":"complete","label":"Done","prominent":true,"confirm":null,
                  "request":{"kind":"operation","operation":"entity.mutate","body":{"action":"update",
                  "entity":"task","id":"TSK-2345","data":{"status":"done"}}}}]}]}]}
                """#.utf8))
        let rows = ReportPresentation(report).blocks.flatMap { block -> [ReportPresentation.RecordRow] in
            if case .records(let records) = block { return records.rows }
            return []
        }
        let row = try #require(rows.first)
        let links = RecordRowLinks(row)
        #expect(links.destination == .entityDetail(.task, id: "TSK-2345"))
        #expect(links.references == [.init(label: "Garden refresh", record: record(.project, "PRJ-2345"))])
        #expect(links.list == nil && links.urls.isEmpty)
        #expect(row.commands.map(\.id) == ["complete"])
    }

    private func record(_ key: EntityKey, _ id: String) -> RecordSelection {
        RecordSelection(key: key, id: id)
    }
}
