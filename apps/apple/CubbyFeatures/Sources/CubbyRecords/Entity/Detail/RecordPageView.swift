import CubbyAPI
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// The one planner-driven record page renderer shared by iPhone, iPad, and Mac.
///
/// - **iPhone / compact**: hero + action bar, figures, Needs you, first four facts, "All details"
///   fold (remaining facts, Connected, Photos strip of 4, Gaps, How Cubby knows this), then main
///   content (`answer` → `content` → `evidence`).
/// - **Wide iPad**: two columns side by side — main content on the left, facts rail on the right.
/// - **Mac**: main content in the primary column, facts rail in the system `.inspector` column.
struct RecordPageContent: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    let relationSections: [RelationSectionModel]
    let connectedRecords: ConnectedRecordsPreviewModel?
    let quality: DetailQualityModel?
    /// The Run screen's own polled batch and session. Any other page reads its own reports.
    var runReportBatch: ReportBatchModel? = nil
    var runReportBatches: ReportBatchStore? = nil
    var runSession: RunConsoleSession? = nil
    var runCommands: [RunCommand] = []
    var busyRunCommandID: String? = nil
    var runCommandError: String? = nil
    var runLoadError: String? = nil
    var runOpening: DetailPagePlanner.Opening? = nil
    var onRunCommand: ((RunCommand) -> Void)? = nil
    var onChanged: () -> Void = {}
    var onAction: ((PlacedAction) -> Void)? = nil
    var actionsBusy = false
    var onAddPhoto: (() -> Void)? = nil
    var onEdit: (() -> Void)? = nil
    var onOpenConnections: () -> Void = {}
    let menu: RecordPageMenu

    nonisolated static let wideMinimumWidth: CGFloat = 700

    @Environment(AppModel.self) private var appModel
    @Environment(\.developerOverlays) private var developerOverlays
    @Environment(\.detailRefreshToken) private var detailRefreshToken
    @Environment(\.detailRefreshMutationRevision) private var detailRefreshMutationRevision
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @AppStorage("detail.showsPropertiesInspector") private var showsInspector = true
    @SceneStorage("detail.inspector.field") private var pinnedField = ""

    @State private var loads: RecordPageLoadStore
    @State private var dock = InspectorDock()
    @State private var wide = false
    @State private var activeTab = RecordPageTabs.overview
    @State private var detailsExpanded = false
    @State private var inventoryHistoryExpanded = false
    @State private var expandedFolds: Set<String> = []
    @State private var machineryExpanded = false
    @State private var rawExpanded = false
    @State private var revealedSectionID: String?
    @State private var scrollTargetID: String?
    @State private var scrollRevision = 0
    @State private var showingPhotosSheet = false
    @State private var showingCategorySpendingSheet = false
    @State private var creating: RecordPageCreate?
    @State private var trace: RecordTraceModel?
    @State private var purchaseReceipt: PurchaseReceiptModel?
    @State private var recordNeedsYou = RecordNeedsYouModel()
    /// Per-target entity mutation revisions last seen by this page, so returning from editing a
    /// related record (e.g. a Planting's garden entry) refreshes only matching relation sections.
    @State private var seenRelationTargetRevisions: [EntityKey: Int] = [:]

    init(
        descriptor: EntityDescriptor,
        row: EntityRow,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        quality: DetailQualityModel?,
        runReportBatch: ReportBatchModel? = nil,
        runReportBatches: ReportBatchStore? = nil,
        runSession: RunConsoleSession? = nil,
        runCommands: [RunCommand] = [],
        busyRunCommandID: String? = nil,
        runCommandError: String? = nil,
        runLoadError: String? = nil,
        runOpening: DetailPagePlanner.Opening? = nil,
        onRunCommand: ((RunCommand) -> Void)? = nil,
        onChanged: @escaping () -> Void = {},
        onAction: ((PlacedAction) -> Void)? = nil,
        actionsBusy: Bool = false,
        onAddPhoto: (() -> Void)? = nil,
        onEdit: (() -> Void)? = nil,
        onOpenConnections: @escaping () -> Void = {},
        menu: RecordPageMenu,
        preloadedLoads: RecordPageLoadStore? = nil
    ) {
        self.descriptor = descriptor
        self.row = row
        self.relationSections = relationSections
        self.connectedRecords = connectedRecords
        self.quality = quality
        self.runReportBatch = runReportBatch
        self.runReportBatches = runReportBatches
        self.runSession = runSession
        self.runCommands = runCommands
        self.busyRunCommandID = busyRunCommandID
        self.runCommandError = runCommandError
        self.runLoadError = runLoadError
        self.runOpening = runOpening
        self.onRunCommand = onRunCommand
        self.onChanged = onChanged
        self.onAction = onAction
        self.actionsBusy = actionsBusy
        self.onAddPhoto = onAddPhoto
        self.onEdit = onEdit
        self.onOpenConnections = onOpenConnections
        self.menu = menu
        let initialLoads =
            if let preloadedLoads, preloadedLoads.recordID == row.id {
                preloadedLoads
            } else {
                RecordPageLoadStore(descriptor: descriptor, recordID: row.id)
            }
        _loads = State(initialValue: initialLoads)  // state-init-ok: keyed by `.id(row.id)` at caller
    }

    private var reportBatch: ReportBatchModel? { runReportBatch ?? loads.reportBatch }
    private var effectiveReportBatches: ReportBatchStore? { runReportBatches ?? loads.reportBatches }

    private var subject: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }
    private var placement: ActionPlacement { ActionPlacement(entity: descriptor, row: row) }

    /// Wide iPad uses a trailing facts column beside main; Mac uses the system `.inspector` column.
    private var usesSideColumn: Bool {
        #if os(iOS)
            wide && horizontalSizeClass == .regular
        #else
            false
        #endif
    }

    private var usesMacInspector: Bool {
        #if os(macOS)
            wide
        #else
            false
        #endif
    }

    /// Whether the current width has a trailing column for facts or a pinned explanation.
    private var seatsColumn: Bool { usesSideColumn || usesMacInspector }

    /// Keeps `InspectorDock` in sync with column availability and restores the member's pinned
    /// field across records when the new record carries an explanation for it.
    private func seatInspector() {
        dock.hasRoom = seatsColumn
        dock.onFieldChange = { pinnedField = $0 ?? "" }
        guard seatsColumn, dock.pinned == nil, let field = descriptor.field(pinnedField),
            field.explanation != nil
        else { return }
        dock.pin(InspectionTrail(FieldInspection(field: field, subject: subject)))
    }

    /// Compact phone Tasks keep the checklist header (44pt completion toggle beside title) and
    /// quick-tap Due / Status / Assignee rows.
    private var usesCompactTaskChecklist: Bool {
        #if os(iOS)
            descriptor.key == .task && horizontalSizeClass == .compact && !wide
        #else
            false
        #endif
    }

    private var usesCompactInventory: Bool {
        #if os(iOS)
            descriptor.key == .inventory && horizontalSizeClass == .compact && !wide
        #else
            false
        #endif
    }

    private var usesInlinePurchaseReceipt: Bool {
        #if os(iOS)
            descriptor.key == .purchase && UIDevice.current.userInterfaceIdiom == .phone
                && !usesSideColumn
        #else
            false
        #endif
    }

    private var usesRecordStory: Bool {
        #if os(iOS)
            true
        #else
            false
        #endif
    }

    private var usesPurchaseStory: Bool { usesRecordStory && descriptor.key == .purchase }

    private var purchaseTab: RecordPageTabs.Purchase? {
        guard usesPurchaseStory else { return nil }
        return RecordPageTabs.Purchase(rawValue: activeTab) ?? .overview
    }

    private var showsOverview: Bool { activeTab == RecordPageTabs.overview }

    private var headerScore: RecordHeaderScore {
        RecordHeaderScore(descriptor: descriptor, raw: row.raw, explained: quality?.score)
    }

    private func selectTab(_ id: String) {
        activeTab = id
        scrollTargetID = "recordPage.tabBar"
        scrollRevision += 1
    }

    private func taskQuickAction(_ key: String) -> PlacedAction? {
        guard onAction != nil, let field = descriptor.field(key) else { return nil }
        return placement.actionBar.first { $0.kind == .quickField(key) }
            ?? PlacedAction(
                id: "field.\(key)", kind: .quickField(key), label: field.label, symbol: .edit)
    }

    private func excludedFactKeys(for sectionID: String) -> Set<String> {
        if usesCompactTaskChecklist && sectionID == "about" { return ["due", "assigneeId"] }
        guard usesCompactInventory else { return [] }
        let overviewKeys = compactInventoryOverviewFields.visibleFields.map(\.key)
        return Set(overviewKeys).subtracting(missingChecks(for: sectionID).keys)
    }

    /// Long text in a facts-column section, which reads in the main column wherever there is a
    /// facts column to keep it out of.
    private func proseFields(in section: DetailPagePlanner.PlannedSection) -> FieldsSectionView? {
        guard seatsColumn else { return nil }
        let keys: [String]
        switch section.body {
        case .facts(let fields), .details(let fields): keys = fields
        default: return nil
        }
        let prose = FieldsSectionView(descriptor: descriptor, row: row, keys: keys, exactKeys: true)
            .longProseFields.map(\.key)
        guard !prose.isEmpty else { return nil }
        return FieldsSectionView(
            descriptor: descriptor, row: row, keys: prose, exactKeys: true,
            showsUnrecordedSummary: false, showsFieldIcons: false)
    }

    /// Whether a facts-column section still holds anything once its long text has moved out.
    private func keepsSideCard(_ section: DetailPagePlanner.PlannedSection) -> Bool {
        guard let prose = proseFields(in: section) else { return true }
        switch section.body {
        case .facts(let fields), .details(let fields):
            return fields.contains { !prose.keys.contains($0) }
        default: return true
        }
    }

    private func load(_ output: String) -> DetailPagePlanner.ReadLoad? {
        loads.loadOf(
            output,
            row: row,
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            quality: quality,
            reportBatch: reportBatch,
            reportBatches: effectiveReportBatches,
            opening: runOpening)
    }

    private var effectivePresentation: NativeDetailPresentation {
        row.nativePresentation
            ?? Self.fallbackPresentation(for: descriptor, row: row, canEdit: onEdit != nil)
    }

    /// Minimal explicit placement for non-kernel callers (USDA Food, Run snapshot before detail
    /// lands, and SwiftUI previews) that have no server `presentation`.
    private static func fallbackPresentation(
        for descriptor: EntityDescriptor, row: EntityRow, canEdit: Bool
    ) -> NativeDetailPresentation {
        let can: (String) -> Bool = { RecordPageAdd.allows($0, row: row, canEdit: canEdit) }
        var mainByWeight: [SectionWeight: [NativeDetailPresentation.Section]] = [:]
        var side: [NativeDetailPresentation.Section] = []
        var tab: [NativeDetailPresentation.Section] = []
        for section in descriptor.presentation.page.sections {
            let place: NativeDetailPresentation.Section.Place =
                section.tab ? .tab : (section.weight == .reference ? .side : .main)
            let isWorkflow: Bool =
                if case .custom(_, let workflow, _) = section.body { workflow } else { false }
            let isAnswerReport: Bool =
                if case .report = section.body, section.weight == .answer { true } else { false }
            var seenEmpty = Set<String>()
            let emptyActions =
                ([section.emptyKeep].compactMap { $0 } + section.emptyOffer)
                .filter { seenEmpty.insert($0).inserted && can($0) }
            let entry = NativeDetailPresentation.Section(
                id: section.id,
                place: place,
                folded: place != .tab && section.folded,
                keepWhenEmpty: isAnswerReport || isWorkflow || (section.emptyKeep.map(can) ?? false),
                emptyActions: emptyActions
            )
            switch place {
            case .main: mainByWeight[section.weight, default: []].append(entry)
            case .side: side.append(entry)
            case .tab: tab.append(entry)
            case .record: break
            }
        }
        let orderedMain: [NativeDetailPresentation.Section] = [SectionWeight.answer, .content, .evidence]
            .flatMap { mainByWeight[$0] ?? [] }
        return NativeDetailPresentation(
            actions: descriptor.presentation.heroActions.map(\.rawValue).filter(can),
            sections: orderedMain + side + tab
        )
    }

    private var plan: DetailPagePlanner.Plan {
        DetailPagePlanner.plan(
            page: descriptor.presentation.page,
            actions: descriptor.presentation.heroActions.map(\.rawValue),
            loadOf: load,
            can: { action in
                RecordPageAdd.allows(action, row: row, canEdit: onEdit != nil)
            },
            opening: runOpening,
            reveal: revealedSectionID,
            presentation: effectivePresentation
        )
    }

    var body: some View {
        let currentPlan = plan
        recordViewport(plan: currentPlan)
            .background(CubbyTokens.canvas)
            #if os(macOS)
                .inspector(
                    isPresented: Binding(
                        get: { (usesMacInspector && showsInspector) || dock.visible != nil },
                        set: { shown in
                            if !shown { dock.unpin() }
                            showsInspector = shown
                        })
                ) {
                    Group {
                        if let trail = dock.visible {
                            FieldInspectorColumn(trail: trail, dock: dock)
                        } else {
                            ScrollViewReader { inspectorProxy in
                                ScrollView {
                                    factsRail(plan: currentPlan)
                                    .padding(CubbyTokens.Space.md)
                                }
                                .background(CubbyTokens.canvas)
                                .accessibilityIdentifier("detail.\(descriptor.key.rawValue).properties")
                                .onChange(of: scrollRevision) { _, _ in
                                    scrollToTarget(in: inspectorProxy)
                                }
                            }
                        }
                    }
                    .inspectorColumnWidth(min: 280, ideal: 340, max: 460)
                }
                .toolbar {
                    if usesMacInspector {
                        ToolbarItem {
                            Button {
                                if dock.visible != nil {
                                    dock.unpin()
                                    showsInspector = true
                                } else {
                                    showsInspector.toggle()
                                }
                            } label: {
                                Label("Details", icon: .inspector)
                            }
                            .help(showsInspector ? "Hide Details" : "Show Details")
                            .accessibilityIdentifier("detail.properties.toggle")
                        }
                    }
                }
            #endif
            // Measured outside `.inspector`, so opening/closing the details column never narrows
            // the measured width and flips `wide` back to false.
            .onGeometryChange(for: Bool.self) {
                $0.size.width >= Self.wideMinimumWidth
            } action: {
                wide = $0
            }
            .onChange(of: seatsColumn, initial: true) { _, _ in seatInspector() }
            .environment(dock)
            .environment(
                \.detailInlineEdit,
                appModel.phase == .signedIn && descriptor.key.nativeActions.contains(.update)
                    && row.allowsOrdinaryEdit
            )
            .modifier(OptionalReportBatchStoreModifier(store: effectiveReportBatches))
            .onChange(of: menu.choice) { _, choice in
                guard let choice else { return }
                menu.choice = nil
                switch choice {
                case .tab(let id):
                    inventoryHistoryExpanded = true
                    if usesPurchaseStory {
                        if let tab = RecordPageTabs.Purchase.destination(for: id, from: nil) {
                            activeTab = tab.rawValue
                            scrollTargetID = id
                            scrollRevision += 1
                        } else if let direct = RecordPageTabs.Purchase(rawValue: id) {
                            activeTab = direct.rawValue
                        } else {
                            activeTab = RecordPageTabs.Purchase.overview.rawValue
                        }
                    } else {
                        activeTab = id
                    }
                case .add(let sectionID, let actions): add(actions, to: sectionID, in: plan)
                }
            }
            .onChange(of: currentPlan.more, initial: true) { _, items in
                menu.items = items
            }
            .sheet(isPresented: $showingPhotosSheet) {
                RecordPhotosSheet(descriptor: descriptor, row: row)
            }
            .sheet(isPresented: $showingCategorySpendingSheet) {
                CategorySpendingReviewSheet(row: row, onChanged: onChanged)
            }
            .sheet(item: $creating) { draft in
                EntityEditorSheet(
                    key: draft.target,
                    mode: .create(prefill: draft.prefill),
                    createFields: draft.createFields
                ) { _ in
                    if let relation = relationSections.first(where: { $0.id == draft.sectionID }) {
                        Task { await relation.refresh() }
                    } else {
                        onChanged()
                    }
                }
                .environment(appModel)
            }
            .task(id: Self.loadKey(rowID: row.id, relationSections: relationSections)) {
                async let secondary: Void = loads.loadSecondary(
                    client: appModel.client,
                    relationSections: relationSections,
                    replacing: true)
                async let traceLoad: Void = loadTrace(replacing: true)
                async let receiptLoad: Void = loadPurchaseReceipt(replacing: true)
                _ = await (secondary, traceLoad, receiptLoad)
            }
            // The page's eager reports load once and poll while any is live, whether or not a
            // section that draws one is on screen: figures and open sections read them too.
            .task(id: row.id) {
                loads.attach(client: appModel.client) { [appModel] in appModel.entityMutationRevision }
                await loads.reportBatch?.hold(preloaded: true)
            }
            // Closed evidence reports load once in their own batch beside the page: never blocking
            // figures or main content, never polling while closed, hidden when empty, catching up
            // on return if another record mutated while away.
            .task(id: "\(row.id):closedEvidence") {
                loads.attach(client: appModel.client) { [appModel] in appModel.entityMutationRevision }
                await loads.closedEvidenceBatch?.loadOnce()
            }
            .task(id: "\(row.id):needsYou:\(detailRefreshToken)") {
                await recordNeedsYou.load(
                    recordID: row.id, descriptor: descriptor, client: appModel.client)
            }
            // Closed evidence spans other record types (e.g. a Product's Runs fold); refresh loaded
            // closed evidence on each new mutation revision and catch up on return.
            .task(id: appModel.entityMutationRevision) {
                let revision = appModel.entityMutationRevision
                loads.attach(client: appModel.client) { [appModel] in appModel.entityMutationRevision }
                guard let aside = loads.closedEvidenceBatch, aside.isLoaded else { return }
                await aside.refresh(forMutationRevision: revision)
            }
            .onChange(of: detailRefreshToken) { _, token in
                guard token > 0 else { return }
                Task {
                    async let secondary: Void = loads.loadSecondary(
                        client: appModel.client,
                        relationSections: relationSections,
                        replacing: false,
                        reportMutationRevision: detailRefreshMutationRevision)
                    async let traceLoad: Void = loadTrace(replacing: false)
                    async let receiptLoad: Void = loadPurchaseReceipt(replacing: false)
                    _ = await (secondary, traceLoad, receiptLoad)
                }
            }
            .onChange(of: relationTargetKeys, initial: true) { _, keys in
                syncSeenRelationTargetRevisions(for: keys)
            }
            .reloadsForEntityChanges(of: relationTargetKeys) {
                let revisions = Dictionary(
                    uniqueKeysWithValues: relationTargetKeys.map {
                        ($0, appModel.entityRevision(of: [$0]))
                    })
                let changed = Set(
                    revisions.keys.filter { key in
                        guard let seen = seenRelationTargetRevisions[key] else { return false }
                        return revisions[key] != seen
                    })
                await loads.refreshRelations(for: changed, in: relationSections)
                guard !Task.isCancelled else { return }
                seenRelationTargetRevisions.merge(revisions) { max($0, $1) }
            }
            .accessibilityIdentifier("detail.\(descriptor.key.rawValue)")
    }

    private var relationTargetKeys: Set<EntityKey> {
        loads.relationTargetKeys(in: relationSections)
    }

    private func syncSeenRelationTargetRevisions(for keys: Set<EntityKey>) {
        for key in keys where seenRelationTargetRevisions[key] == nil {
            seenRelationTargetRevisions[key] = appModel.entityRevision(of: [key])
        }
    }

    /// Identifies one page load. The row can arrive before its relation sections, so a section that
    /// appears later starts the load again instead of staying on its loading line forever.
    static func loadKey(rowID: String, relationSections: [RelationSectionModel]) -> [String] {
        [rowID] + relationSections.map { "\($0.recordID):\($0.id)" }
    }

    // MARK: Layout (iPhone / Wide iPad / Mac)

    private var effectiveNotices: [RecordPageNoticeItem] {
        RecordPageNotice.pageLevelNotices(
            descriptor: descriptor,
            row: row,
            reportBatch: reportBatch,
            runPresentation: runSession?.snapshot?.presentation,
            runCommands: runCommands,
            busyRunCommandID: busyRunCommandID,
            onRunCommand: onRunCommand)
    }

    @ViewBuilder
    private func recordViewport(plan: DetailPagePlanner.Plan) -> some View {
        if usesInlinePurchaseReceipt {
            // Take the size offered between the navigation and tab bars. A nested scroll view
            // can extend under those bars to draw its scroll edge, so clip at this viewport.
            GeometryReader { viewport in
                mainLayout(plan: plan)
                    .frame(width: viewport.size.width, height: viewport.size.height)
                    .clipped()
            }
        } else {
            mainLayout(plan: plan)
        }
    }

    /// One stable container for the main column at every width so rotating an iPad, resizing a Mac
    /// window across 700pt, or toggling the details column never tears down main-column view state
    /// (recipe view/scale/checkoffs/timers, drafts, etc.).
    private func mainLayout(plan: DetailPagePlanner.Plan) -> some View {
        HStack(alignment: .top, spacing: 0) {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                        headerBlock
                        if purchaseTab == nil {
                            RecordPageNoticeStack(notices: effectiveNotices)
                        }
                        #if os(macOS)
                            if descriptor.key == .product {
                                DetailQualityFoot(descriptor: descriptor, row: row, quality: quality)
                            }
                        #endif
                        if purchaseTab != nil {
                            tabBar(plan: plan)
                            purchaseStory(plan: plan)
                        } else {
                            if !RecordPageTabs.recordTabs.contains(where: { $0.id == activeTab }) {
                                if usesCompactInventory {
                                    if showsOverview {
                                        compactInventoryOverview
                                        compactInventoryHistory(plan: plan)
                                    }
                                } else if !usesSideColumn && !usesMacInspector {
                                    phoneFactsRegion(plan: plan)
                                } else if usesMacInspector && !showsInspector {
                                    figuresCards(plan: plan)
                                    needsCard
                                }
                            }
                            tabBar(plan: plan)
                            switch activeTab {
                            case RecordPageTabs.checklist: checklist(plan: plan)
                            case RecordPageTabs.storedRecord:
                                StoredRecordView(entity: descriptor.key, raw: row.raw)
                            default: EmptyView()
                            }
                            if !usesCompactInventory || !showsOverview {
                                mainColumnSections(plan: plan)
                            }
                        }
                    }
                    .padding(CubbyTokens.Space.md)
                    .frame(maxWidth: usesSideColumn ? 860 : (usesMacInspector ? 920 : 780))
                    .frame(maxWidth: .infinity, alignment: .top)
                }
                #if os(iOS)
                    .contentMargins(.bottom, usesInlinePurchaseReceipt ? 0 : 88, for: .scrollContent)
                #endif
                .onChange(of: scrollRevision) { _, _ in
                    scrollToTarget(in: proxy)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)

            if usesSideColumn {
                Group {
                    if let trail = dock.visible {
                        FieldInspectorColumn(trail: trail, dock: dock)
                            .background(CubbyTokens.surface)
                    } else {
                        ScrollViewReader { sideProxy in
                            ScrollView {
                                factsRail(plan: plan)
                                    .padding(CubbyTokens.Space.md)
                            }
                            #if os(iOS)
                                .contentMargins(.bottom, 88, for: .scrollContent)
                            #endif
                            .onChange(of: scrollRevision) { _, _ in
                                scrollToTarget(in: sideProxy)
                            }
                        }
                    }
                }
                .frame(width: 340)
                .background(CubbyTokens.canvas)
                .overlay(alignment: .leading) {
                    Rectangle().fill(CubbyTokens.hairline).frame(width: CubbyTokens.hairlineWidth)
                }
            }
        }
    }

    private func scrollToTarget(in proxy: ScrollViewProxy) {
        guard let target = scrollTargetID else { return }
        Task { @MainActor in
            await Task.yield()
            proxy.scrollTo(target, anchor: .top)
        }
    }

    // MARK: Header & Action Bar

    private var suppressesHeaderStateReason: Bool {
        RecordPageNotice.suppressesHeaderReason(
            notices: effectiveNotices,
            state: descriptor.recordState(for: row))
    }

    private var headerBlock: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            if usesCompactTaskChecklist {
                TaskRecordPageHeader(
                    descriptor: descriptor,
                    row: row,
                    completion: placement.rowCommand
                        ?? placement.actionBar.first { $0.prominence == .filled },
                    busy: actionsBusy,
                    editProject: taskQuickAction("projectId"),
                    hidesStateReason: suppressesHeaderStateReason,
                    perform: onAction
                )
            } else {
                EntityHeroView(
                    descriptor: descriptor,
                    row: row,
                    hidesStateReason: suppressesHeaderStateReason,
                    onAddPhoto: onAddPhoto,
                    title: usesCompactInventory ? row.raw.pathText("product.name") : nil,
                    showsHeaderCaption: !usesCompactInventory
                        && (!usesInlinePurchaseReceipt
                            || purchaseReceipt?.receipt?.totals.unpricedLineNote == nil)
                ) { EmptyView() }
            }
            if usesRecordStory {
                RecordHeaderScoreView(presentation: headerScore) { selectTab(RecordPageTabs.checklist) }
            }
            if descriptor.key == .run {
                runActionBar
            } else if let onAction {
                let completionID =
                    (placement.rowCommand
                    ?? placement.actionBar.first { $0.prominence == .filled })?.id
                let barActions: [PlacedAction] =
                    usesCompactTaskChecklist
                    ? placement.actionBar.filter { action in
                        action.id != completionID
                            && action.kind != .quickField("status")
                            && action.kind != .quickField("assigneeId")
                            && action.kind != .quickField("due")
                    }
                    : placement.actionBar
                if !barActions.isEmpty {
                    DetailActionBar(
                        entity: descriptor.key,
                        actions: barActions,
                        busy: actionsBusy,
                        primaryActionID: usesCompactInventory ? "moveTo" : nil,
                        perform: onAction
                    )
                }
            }
            if let error = runSession?.error ?? runLoadError {
                InlineLoadFailure(message: error) { onChanged() }
            }
            if let error = runCommandError ?? runSession?.actionError {
                ActionFailureNotice(title: "Couldn’t update run", message: error)
            }
        }
        .id(DetailPagePlanner.headerID)
    }

    /// Run's action bar drawn strictly from server-provided `availableCommands` via
    /// `RunCommandPlacement.partition`, excluding commands already presented inside an active
    /// page notice directly beneath the header.
    @ViewBuilder
    private var runActionBar: some View {
        let noticeActionIDs = Set(effectiveNotices.flatMap { $0.actions.map(\.id) })
        let barCommands = RunCommandPlacement.partition(
            runCommands, presentation: runSession?.snapshot?.presentation
        ).bar.filter {
            !noticeActionIDs.contains($0.id)
        }
        if !barCommands.isEmpty {
            HStack(spacing: CubbyTokens.Space.sm) {
                ForEach(barCommands) { command in
                    Button {
                        onRunCommand?(command)
                    } label: {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            Text(command.label)
                                .font(.footnote.weight(.semibold))
                                .lineLimit(1)
                            if busyRunCommandID == command.id {
                                LoadingIndicator(label: command.label)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 28)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(command.tone == .primary ? CubbyTokens.cta : CubbyTokens.surface)
                    .foregroundStyle(
                        command.tone == .primary ? CubbyTokens.onAccent : CubbyTokens.interaction
                    )
                    .disabled(busyRunCommandID != nil)
                    .help(command.description)
                    .accessibilityHint(command.description)
                    .accessibilityIdentifier("detail.run.bar.\(command.id)")
                }
            }
        }
    }

    // MARK: Tabs

    @ViewBuilder
    private func tabBar(plan: DetailPagePlanner.Plan) -> some View {
        let page = descriptor.presentation.page
        let current = purchaseTab?.rawValue ?? RecordPageTabs.current(activeTab, in: plan, page: page)
        if usesRecordStory || !plan.tabs.isEmpty || current != RecordPageTabs.overview {
            ScrollViewReader { tabs in
                ScrollView(.horizontal) {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        if purchaseTab != nil {
                            ForEach(RecordPageTabs.Purchase.allCases, id: \.self) { tab in
                                tabChip(id: tab.rawValue, label: tab.label, count: nil, current: current)
                            }
                        } else {
                            tabChip(
                                id: RecordPageTabs.overview, label: "Overview", count: nil, current: current)
                            ForEach(plan.tabs) { tab in
                                tabChip(id: tab.id, label: tab.title, count: tab.count, current: current)
                            }
                            if usesRecordStory {
                                ForEach(RecordPageTabs.recordTabs, id: \.id) { tab in
                                    tabChip(id: tab.id, label: tab.label, count: nil, current: current)
                                }
                            }
                            if let extra = RecordPageTabs.extraTabChip(for: current, in: plan, page: page) {
                                tabChip(
                                    id: extra.id, label: extra.title, count: extra.count, current: current)
                            } else if current == RecordPageTabs.all {
                                tabChip(id: current, label: "All sections", count: nil, current: current)
                            }
                        }
                    }
                    .padding(.vertical, CubbyTokens.Space.xs)
                }
                .scrollIndicators(.hidden)
                .onChange(of: current) { _, tab in tabs.scrollTo(tab) }
            }
            .id("recordPage.tabBar")
            .accessibilityIdentifier("recordPage.tabs")
        }
    }

    private func checklist(plan: DetailPagePlanner.Plan) -> some View {
        RecordChecklistView(
            presentation: headerScore,
            quality: quality,
            load: { await quality?.load(row: row, showingChecklist: true) },
            nextSection: { check in
                guard let id = descriptor.presentation.page.quality[check]?.section,
                    plan.linkTargets[id] != nil
                else { return nil }
                return descriptor.presentation.page.sections.first { $0.id == id }?.title
            },
            openSection: { check in
                if let id = descriptor.presentation.page.quality[check]?.section { jump(to: id, in: plan) }
            }
        )
    }

    @ViewBuilder
    private func purchaseStory(plan: DetailPagePlanner.Plan) -> some View {
        if let tab = purchaseTab {
            switch tab {
            case .overview:
                RecordPageNoticeStack(notices: effectiveNotices)
                needsCard
                purchaseReceiptStatus(plan: plan)
            case .checklist:
                checklist(plan: plan)
            case .work:
                RecordPageNoticeStack(notices: effectiveNotices)
                needsCard
                PurchaseWorkReceipts(purchaseID: row.id, revision: detailRefreshToken)
            case .stored:
                StoredRecordView(entity: descriptor.key, raw: row.raw)
            case .payment, .evidence, .changes:
                EmptyView()
            }
        }
        mainColumnSections(plan: plan)
        if purchaseTab == .evidence {
            machineryFold
        }
        if purchaseTab == .changes {
            SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.xs) {
                CubbySectionHeader("Import undo and history", style: .group)
                Text("Undo an import or inspect the full pipeline history on web.")
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.foregroundSecondary)
                OpenOnWebButton(
                    target: .record(id: row.id, section: RecordSectionKey.Purchase.activity),
                    label: "Open purchase activity and undo on web"
                )
                .frame(minHeight: CubbyTokens.touchTarget)
            }
        }
        if purchaseTab == .overview && !usesSideColumn {
            phoneFactsRegion(plan: plan)
        }
    }

    private func tabChip(id: String, label: String, count: Int?, current: String) -> some View {
        let selected = current == id
        return Button {
            activeTab = id
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(label)
                    .font(.subheadline.weight(selected ? .semibold : .regular))
                if let count, count > 0 {
                    Text(ValueFormat.count(count))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(selected ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary)
                }
            }
            .foregroundStyle(selected ? CubbyTokens.interaction : CubbyTokens.foregroundSecondary)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.xs)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                    .fill(selected ? CubbyTokens.surface : Color.clear)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control, style: .continuous)
                    .strokeBorder(
                        selected ? CubbyTokens.interaction : CubbyTokens.hairline,
                        lineWidth: CubbyTokens.hairlineWidth)
            )
            .frame(minHeight: CubbyTokens.hitTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .id(id)
        .accessibilityIdentifier("recordPage.tab.\(id)")
    }

    // MARK: Phone Facts (figures -> first 4 facts -> All details fold)

    private var compactInventoryOverviewFields: FieldsSectionView {
        var keys = ["amount"]
        if let location = descriptor.field("locationId"),
            let reference = EntityFieldValue.reference(in: row.raw, field: location),
            !RecordBreadcrumb(row: row).links.contains(where: {
                $0.entity == reference.entity && $0.id == reference.id
            })
        {
            keys.append("locationId")
        }
        if let owner = descriptor.field("ownerLedgerPartyId") {
            let envelope = FieldEnvelope.of(row.raw, field: owner)
            let isExplicitHousehold = envelope?.decision?.outcome == .empty(.explicitNone)
            if EntityFieldValue.reference(in: row.raw, field: owner) != nil || isExplicitHousehold {
                keys.append(owner.key)
            }
        }
        return FieldsSectionView(
            descriptor: descriptor,
            row: row,
            keys: keys,
            exactKeys: true,
            showsUnrecordedSummary: false)
    }

    @ViewBuilder
    private var compactInventoryOverview: some View {
        let fields = compactInventoryOverviewFields
        if fields.hasVisibleRows {
            SheetCard(padding: CubbyTokens.Space.md, spacing: 0) {
                fields
            }
        }
    }

    private func compactInventoryHistory(plan: DetailPagePlanner.Plan) -> some View {
        SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
            DisclosureGroup(isExpanded: $inventoryHistoryExpanded) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    phoneFactsRegion(plan: plan)
                    if !usesRecordStory {
                        tabBar(plan: plan)
                    }
                    mainColumnSections(plan: plan)
                }
                .padding(.top, CubbyTokens.Space.sm)
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("Details & history")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    Text("Purchase, evidence, and activity")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                .frame(minHeight: CubbyTokens.hitTarget, alignment: .leading)
            }
            .accessibilityIdentifier("detail.inventory.history")
        }
    }

    private func recordedFactCount(for section: DetailPagePlanner.PlannedSection) -> Int {
        switch section.body {
        case .custom:
            return 1
        case .facts(let keys), .details(let keys):
            let excluded = excludedFactKeys(for: section.id)
            let filtered = excluded.isEmpty ? keys : keys.filter { !excluded.contains($0) }
            return FieldsSectionView(
                descriptor: descriptor,
                row: row,
                keys: filtered,
                exactKeys: true,
                missingFieldChecks: missingChecks(for: section.id)
            ).visibleFields.count
        default:
            return 0
        }
    }

    @ViewBuilder
    private func figuresCards(plan: DetailPagePlanner.Plan) -> some View {
        let showsInventoryAmount =
            usesCompactInventory
            && compactInventoryOverviewFields.visibleFields.contains { $0.key == "amount" }
        ForEach(plan.side) { figSection in
            if case .figures(let items) = figSection.body {
                let figures =
                    showsInventoryAmount
                    ? items.filter { $0.outputKey != "field:amount" || $0.jump != nil }
                    : items
                RecordPageFiguresView(
                    descriptor: descriptor,
                    row: row,
                    retry: figSection.retry,
                    figures: figures,
                    loads: loads,
                    loadOf: load,
                    relationSections: relationSections,
                    connectedRecords: connectedRecords,
                    reportBatch: reportBatch,
                    reportBatches: effectiveReportBatches,
                    onJump: { jump(to: $0, in: plan) }
                )
                .id(figSection.id)
            }
        }
    }

    @ViewBuilder
    private func phoneFactsRegion(plan: DetailPagePlanner.Plan) -> some View {
        let nonFigureSide = plan.side.filter {
            if case .figures = $0.body { false } else { true }
        }
        let counts = nonFigureSide.map(recordedFactCount)
        let allotted = DetailPagePlanner.allotPhoneFacts(counts)

        let receiptIsVisible =
            usesInlinePurchaseReceipt
            && plan.linkTargets["expenses"].map {
                $0.place != .hidden
            } == true
        if !receiptIsVisible {
            if usesInlinePurchaseReceipt, let totals = purchaseReceipt?.receipt?.totals,
                totals.unpricedLineNote != nil
            {
                SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.xs) {
                    PurchaseReceiptTotals(totals: totals)
                }
                .id("totals")
            } else {
                figuresCards(plan: plan)
            }
        }
        if purchaseTab == nil {
            needsCard
        }

        if usesCompactTaskChecklist {
            TaskQuickFieldsCard(descriptor: descriptor, row: row, onAction: onAction)
        }

        // First 4 recorded facts above "All details".
        ForEach(Array(nonFigureSide.enumerated()), id: \.element.id) { index, section in
            let allowed = allotted[index]
            if allowed > 0 {
                let total = counts[index]
                let isFactBody: Bool = {
                    if case .facts = section.body { return true }
                    if case .details = section.body { return true }
                    return false
                }()
                sectionView(
                    section,
                    place: .side,
                    plan: plan,
                    factSlice: isFactBody && allowed < total ? (0..<allowed) : nil,
                    showsUnrecordedSummary: allowed >= total
                )
                .id(section.id)
            }
        }

        Button {
            detailsExpanded.toggle()
        } label: {
            HStack(spacing: CubbyTokens.Space.xs) {
                Image(detailsExpanded ? .chevronDown : .chevronRight)
                    .font(.caption.weight(.semibold))
                Text(detailsExpanded ? "Fewer details" : "All details")
                    .font(.subheadline.weight(.medium))
                Spacer(minLength: 0)
            }
            .foregroundStyle(CubbyTokens.interaction)
            .padding(.horizontal, CubbyTokens.Space.md)
            .frame(minHeight: CubbyTokens.hitTarget)
            .background(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                    .fill(CubbyTokens.surface)
            )
            .overlay(
                RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                    .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityValue(detailsExpanded ? "Expanded" : "Collapsed")
        .accessibilityIdentifier("detail.allDetails")

        if detailsExpanded {
            ForEach(Array(nonFigureSide.enumerated()), id: \.element.id) { index, section in
                let allowed = allotted[index]
                let total = counts[index]
                if allowed == 0 {
                    sectionView(section, place: .side, plan: plan)
                        .id(section.id)
                } else if allowed < total {
                    sectionView(
                        section,
                        place: .side,
                        plan: plan,
                        factSlice: allowed..<total,
                        showsUnrecordedSummary: true
                    )
                }
            }
            gapsCard(plan: plan)
            if !usesInlinePurchaseReceipt { machineryFold }
            if descriptor.hasRelatedness {
                SimilarRecordsCard(subject: subject)
            }
        }
    }

    // MARK: Wide Facts Rail (iPad side column & Mac inspector)

    private func factsRail(plan: DetailPagePlanner.Plan) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            figuresCards(plan: plan)
            needsCard
            ForEach(plan.side) { section in
                if case .figures = section.body {
                    EmptyView()
                } else if keepsSideCard(section) {
                    sectionView(section, place: .side, plan: plan)
                        .id(section.id)
                }
            }
            gapsCard(plan: plan)
            machineryFold
            if descriptor.hasRelatedness {
                SimilarRecordsCard(subject: subject)
            }
        }
    }

    // MARK: Main Column

    /// One list whatever the tab: a kept section stays the same view, only hidden, so what a member
    /// typed in it survives.
    private func mainColumnSections(plan: DetailPagePlanner.Plan) -> some View {
        let page = descriptor.presentation.page
        let drawn =
            purchaseTab.map { RecordPageTabs.Purchase.drawn(plan, page: page, tab: $0) }
            ?? RecordPageTabs.drawn(plan, page: page, tab: activeTab)
        let first = drawn.first { !$0.hidden }?.id
        return VStack(alignment: .leading, spacing: 0) {
            ForEach(drawn) { item in
                sectionView(item.section, place: .main, plan: plan, forceOpen: item.full)
                    .padding(.top, item.hidden || item.id == first ? 0 : CubbyTokens.Space.md)
                    .keptMounted(hidden: item.hidden)
                    .id(item.id)
            }
            if RecordPageTabs.current(activeTab, in: plan, page: descriptor.presentation.page)
                == RecordPageTabs.overview
            {
                ForEach(plan.side) { section in
                    if let prose = proseFields(in: section) {
                        proseCard(prose, of: section)
                    }
                }
            }
        }
    }

    /// The long text of a facts-column section, under that section's own title.
    @ViewBuilder
    private func proseCard(
        _ prose: FieldsSectionView, of section: DetailPagePlanner.PlannedSection
    ) -> some View {
        let card = SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
            Text(section.title)
                .font(.headline)
                .foregroundStyle(CubbyTokens.foreground)
                .accessibilityAddTraits(.isHeader)
            prose
        }
        .padding(.top, CubbyTokens.Space.md)
        // A section whose every fact moved here is where its links land.
        if keepsSideCard(section) { card } else { card.id(section.id) }
    }

    // MARK: Section Builder

    private func sectionView(
        _ section: DetailPagePlanner.PlannedSection,
        place: RecordPagePlace,
        plan: DetailPagePlanner.Plan,
        factSlice: Range<Int>? = nil,
        showsUnrecordedSummary: Bool = true,
        forceOpen: Bool = false
    ) -> some View {
        let foldBinding: Binding<Bool>? =
            section.folded && !forceOpen
            ? Binding(
                get: { expandedFolds.contains(section.id) },
                set: { open in
                    if open { expandedFolds.insert(section.id) } else { expandedFolds.remove(section.id) }
                })
            : nil
        return RecordPageSectionView(
            descriptor: descriptor,
            row: row,
            section: section,
            place: place,
            usesInlinePurchaseReceipt: usesInlinePurchaseReceipt,
            loads: loads,
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            missingFieldChecks: missingChecks(for: section.id),
            reportBatch: reportBatch,
            reportBatches: effectiveReportBatches,
            runSession: runSession,
            purchaseReceipt: purchaseReceipt,
            factSlice: factSlice,
            excludedFactKeys: excludedFactKeys(for: section.id)
                .union(place == .side ? proseFields(in: section)?.keys ?? [] : []),
            showsUnrecordedSummary: showsUnrecordedSummary,
            isExpanded: foldBinding,
            onChanged: onChanged,
            onAction: onAction,
            onAdd: { add($0, to: section.id, in: plan) },
            onOpenFullSection: { sectionID in
                if usesPurchaseStory {
                    if let tab = RecordPageTabs.Purchase.destination(for: sectionID, from: nil) {
                        activeTab = tab.rawValue
                    } else if let direct = RecordPageTabs.Purchase(rawValue: sectionID) {
                        activeTab = direct.rawValue
                    } else {
                        activeTab = RecordPageTabs.Purchase.overview.rawValue
                    }
                } else {
                    activeTab = sectionID
                }
                scrollTargetID = sectionID
                scrollRevision += 1
            },
            onOpenPhotosSheet: { showingPhotosSheet = true },
            onOpenConnections: onOpenConnections,
            onOpenCategorySpending: { showingCategorySpendingSheet = true }
        )
        .environment(
            \.keepsFoldedContent,
            descriptor.presentation.page.sections.first { $0.id == section.id }
                .map(RecordPageTabs.staysMounted) ?? false)
    }

    // MARK: Needs, Gaps & Machinery

    private func missingChecks(for sectionID: String) -> [String: DetailQualityModel.Check] {
        guard let failing = quality?.failing, !failing.isEmpty else { return [:] }
        var map: [String: DetailQualityModel.Check] = [:]
        let qualityMap = descriptor.presentation.page.quality
        for check in failing {
            if let target = qualityMap[check.id], target.section == sectionID, let field = target.field {
                map[field] = check
            }
        }
        return map
    }

    private func unshownQualityGaps(in plan: DetailPagePlanner.Plan) -> [DetailQualityModel.Check] {
        RecordPageGaps.unshownChecks(
            failing: quality?.failing ?? [],
            page: descriptor.presentation.page,
            plan: plan,
            activeTab: activeTab,
            expandedFolds: expandedFolds)
    }

    @ViewBuilder
    private var needsCard: some View {
        if !(quality?.failing ?? []).isEmpty || quality?.error != nil || recordNeedsYou.hasContent {
            SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.xs) {
                DetailNeedsRow(
                    descriptor: descriptor, row: row, quality: quality, needsYou: recordNeedsYou)
            }
        }
    }

    @ViewBuilder
    private func gapsCard(plan: DetailPagePlanner.Plan) -> some View {
        let gaps = unshownQualityGaps(in: plan)
        if !gaps.isEmpty {
            SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.xs) {
                Text("Gaps")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                ForEach(gaps) { check in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Label(check.label, icon: .warning)
                            .font(.subheadline)
                            .foregroundStyle(CubbyTokens.warningInk)
                        Text(check.detail)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
            }
            .accessibilityIdentifier("recordPage.gaps")
        }
    }

    private var machineryFold: some View {
        SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.sm) {
            DisclosureGroup(isExpanded: $machineryExpanded) {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                    if !usesRecordStory && descriptor.key != .product {
                        DetailQualityFoot(
                            descriptor: descriptor, row: row, quality: quality,
                            scopesToPurchase: usesInlinePurchaseReceipt)
                    }
                    DetailSystemGroup(descriptor: descriptor, row: row)
                    if RecordTraceModel.isTraced(descriptor.key) {
                        DetailTraceSection(model: trace) {
                            await loadTrace(replacing: false)
                        }
                    }
                    if EntityProvenanceModel.applies(to: descriptor.key) {
                        EntityProvenanceSection(descriptor: descriptor, subject: subject)
                    }
                    if developerOverlays {
                        OperatorSectionView(entity: descriptor.key, row: row, onChanged: onChanged)
                        if !usesRecordStory {
                            DisclosureGroup("Raw record", isExpanded: $rawExpanded) {
                                RawRecordDisclosure(raw: row.raw)
                            }
                        }
                    }
                }
                .padding(.top, CubbyTokens.Space.xs)
            } label: {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text(usesInlinePurchaseReceipt ? "Evidence trail" : "How Cubby knows this")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    if usesInlinePurchaseReceipt, !machineryExpanded,
                        let latest = trace?.steps.last(where: { !$0.isInferred && $0.at != nil }),
                        let date = latest.at
                    {
                        Text("\(latest.label) · \(DatePresentation.format(date, as: .monthDayTime))")
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    } else if descriptor.key != .product, !usesInlinePurchaseReceipt, !machineryExpanded,
                        let summary = DetailQualityFoot.label(row: row, checkCount: quality?.checkCount)
                    {
                        Text(summary)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .lineLimit(1)
                    }
                }
            }
        }
        .id("diagnostics")
        .accessibilityIdentifier("recordPage.machinery")
    }

    @ViewBuilder
    private func purchaseReceiptStatus(plan: DetailPagePlanner.Plan) -> some View {
        let receipt = purchaseReceipt?.receipt
        let visibleOrder =
            receipt?.totals.formattedStatedTotal
            ?? EntityRowPresentation.fact("statedTotal", descriptor: descriptor, row: row)
            .flatMap { EntityRowPresentation.isVisibleListFactValue($0.value) ? $0.value : nil }
        let matchedBankPayments = receipt?.payment.formattedMatchedBankPayments
        let payment = receipt?.payment.statusLabel
        let shipping = receipt?.shipping.statusLabel

        if visibleOrder != nil || matchedBankPayments != nil || payment != nil || shipping != nil {
            SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.xs) {
                if let visibleOrder {
                    LabeledContent("Order total") { Text(visibleOrder).monospacedDigit() }
                }
                if let matchedBankPayments {
                    LabeledContent("Bank payments matched") {
                        Text(matchedBankPayments).monospacedDigit()
                    }
                }
                if let payment {
                    if plan.linkTargets["financial-settlement"] != nil {
                        Button {
                            jump(to: "financial-settlement", in: plan)
                        } label: {
                            Label(payment, icon: .financialTransaction)
                                .frame(
                                    maxWidth: .infinity, minHeight: CubbyTokens.touchTarget,
                                    alignment: .leading
                                )
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .foregroundStyle(CubbyTokens.interaction)
                        .accessibilityHint("Shows settlement evidence")
                        .accessibilityIdentifier("purchase.receipt.payment")
                    } else {
                        Label(payment, icon: .financialTransaction)
                            .foregroundStyle(
                                receipt.map { PurchaseReceipt.toneColor($0.payment.tone.rawValue) }
                                    ?? CubbyTokens.foregroundSecondary)
                    }
                }
                if let shipping {
                    Label(shipping, icon: .shipment)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .foregroundStyle(
                            receipt.map { PurchaseReceipt.toneColor($0.shipping.tone.rawValue) }
                                ?? CubbyTokens.foregroundSecondary
                        )
                        .accessibilityIdentifier("purchase.receipt.shipping")
                }
            }
            .font(.footnote)
        }
    }

    // MARK: Navigation / Link Targets

    private func jump(to sectionID: String, in plan: DetailPagePlanner.Plan) {
        if sectionID == DetailPagePlanner.headerID {
            scrollTargetID = DetailPagePlanner.headerID
            scrollRevision += 1
            return
        }
        guard let target = plan.linkTargets[sectionID],
            let section = descriptor.presentation.page.sections.first(where: { $0.id == sectionID })
        else { return }
        if usesCompactInventory { inventoryHistoryExpanded = true }
        if target.place == .hidden { revealedSectionID = sectionID }
        let destination = target.place == .hidden ? self.plan.linkTargets[sectionID] ?? target : target
        if usesPurchaseStory, let tab = RecordPageTabs.Purchase.destination(for: sectionID, from: purchaseTab)
        {
            activeTab = tab.rawValue
        } else {
            activeTab = RecordPageTabs.tab(
                showing: section,
                from: RecordPageTabs.current(activeTab, in: plan, page: descriptor.presentation.page),
                place: destination.place)
        }
        if destination.place == .side {
            detailsExpanded = true
            showsInspector = true
        }
        if target.folded {
            expandedFolds.insert(sectionID)
        }
        scrollTargetID = sectionID
        scrollRevision += 1
    }

    // MARK: Add

    private func add(_ actions: [String], to sectionID: String, in plan: DetailPagePlanner.Plan) {
        guard let section = descriptor.presentation.page.sections.first(where: { $0.id == sectionID })
        else { return }
        let permitted = actions.filter { action in
            RecordPageAdd.allows(action, row: row, canEdit: onEdit != nil)
                && (row.nativePresentation?.sections.first { $0.id == sectionID }?.emptyActions.contains(
                    action)
                    ?? (row.nativePresentation == nil))
        }
        switch RecordPageAdd.resolve(
            actions: permitted, section: section, recordID: row.id, relationSections: relationSections)
        {
        case .edit: onEdit?()
        case .create(let draft): creating = draft
        case .includeDescendants(let sectionID):
            jump(to: sectionID, in: plan)
            Task {
                await relationSections.first { $0.id == sectionID }?.setIncludesDescendants(true)
            }
        case .open(let sectionID): jump(to: sectionID, in: plan)
        }
    }

    private func loadTrace(replacing: Bool) async {
        guard RecordTraceModel.isTraced(descriptor.key) else {
            trace = nil
            return
        }
        if trace?.subject != subject {
            trace = RecordTraceModel(subject: subject, client: appModel.client)
        }
        await trace?.reload(replacing: replacing)
    }

    private func loadPurchaseReceipt(replacing: Bool) async {
        guard descriptor.key == .purchase else {
            purchaseReceipt = nil
            return
        }
        if purchaseReceipt?.purchaseID != row.id {
            purchaseReceipt = PurchaseReceiptModel(purchaseID: row.id, client: appModel.client)
        }
        await purchaseReceipt?.reload(replacing: replacing)
    }
}

private struct OptionalReportBatchStoreModifier: ViewModifier {
    let store: ReportBatchStore?
    func body(content: Content) -> some View {
        if let store {
            content.environment(\.reportBatchStore, store)
        } else {
            content
        }
    }
}
