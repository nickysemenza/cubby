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
    var requestedID: String? = nil
    let relationSections: [RelationSectionModel]
    let connectedRecords: ConnectedRecordsPreviewModel?
    let quality: DetailQualityModel?
    /// Optional screen-owned Run batch & session when rendering a Run.
    var reportBatch: ReportBatchModel? = nil
    var reportBatchStore: ReportBatchStore? = nil
    var runSession: RunConsoleSession? = nil
    var runCommands: [RunCommand] = []
    var busyRunCommandID: String? = nil
    var runCommandError: String? = nil
    var runOpening: DetailPagePlanner.Opening? = nil
    var onRunCommand: ((RunCommand) -> Void)? = nil
    var onChanged: () -> Void = {}
    var onAction: ((PlacedAction) -> Void)? = nil
    var actionsBusy = false
    var onAddPhoto: (() -> Void)? = nil
    var onEdit: (() -> Void)? = nil
    var onCreateRelation: (RelationSectionModel) -> Void = { _ in }
    var onOpenConnections: () -> Void = {}
    var onMoreItemsChanged: ([DetailPagePlanner.MoreItem]) -> Void = { _ in }
    @Binding var externalRevealSectionID: String?
    @Binding var externalOpenTabID: String?

    nonisolated static let wideMinimumWidth: CGFloat = 700
    private static let overviewTab = "__overview__"
    private static let allTab = "__all__"

    @Environment(AppModel.self) private var appModel
    @Environment(\.developerOverlays) private var developerOverlays
    @Environment(\.detailRefreshToken) private var detailRefreshToken
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @AppStorage("detail.showsPropertiesInspector") private var showsInspector = true
    @SceneStorage("detail.inspector.field") private var pinnedField = ""

    @State private var loads: RecordPageLoadStore
    @State private var dock = InspectorDock()
    @State private var wide = false
    @State private var activeTab = RecordPageContent.overviewTab
    @State private var detailsExpanded = false
    @State private var expandedFolds: Set<String> = []
    @State private var machineryExpanded = false
    @State private var rawExpanded = false
    @State private var revealedSectionID: String?
    @State private var scrollTargetID: String?
    @State private var scrollRevision = 0
    @State private var showingPhotosSheet = false
    @State private var creatingProductInCategory = false
    @State private var confirmingRunCommand: RunCommand?
    @State private var trace: RecordTraceModel?

    init(
        descriptor: EntityDescriptor,
        row: EntityRow,
        requestedID: String? = nil,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        quality: DetailQualityModel?,
        reportBatch: ReportBatchModel? = nil,
        reportBatchStore: ReportBatchStore? = nil,
        runSession: RunConsoleSession? = nil,
        runCommands: [RunCommand] = [],
        busyRunCommandID: String? = nil,
        runCommandError: String? = nil,
        runOpening: DetailPagePlanner.Opening? = nil,
        onRunCommand: ((RunCommand) -> Void)? = nil,
        onChanged: @escaping () -> Void = {},
        onAction: ((PlacedAction) -> Void)? = nil,
        actionsBusy: Bool = false,
        onAddPhoto: (() -> Void)? = nil,
        onEdit: (() -> Void)? = nil,
        onCreateRelation: @escaping (RelationSectionModel) -> Void = { _ in },
        onOpenConnections: @escaping () -> Void = {},
        onMoreItemsChanged: @escaping ([DetailPagePlanner.MoreItem]) -> Void = { _ in },
        externalRevealSectionID: Binding<String?> = .constant(nil),
        externalOpenTabID: Binding<String?> = .constant(nil)
    ) {
        self.descriptor = descriptor
        self.row = row
        self.requestedID = requestedID
        self.relationSections = relationSections
        self.connectedRecords = connectedRecords
        self.quality = quality
        self.reportBatch = reportBatch
        self.reportBatchStore = reportBatchStore
        self.runSession = runSession
        self.runCommands = runCommands
        self.busyRunCommandID = busyRunCommandID
        self.runCommandError = runCommandError
        self.runOpening = runOpening
        self.onRunCommand = onRunCommand
        self.onChanged = onChanged
        self.onAction = onAction
        self.actionsBusy = actionsBusy
        self.onAddPhoto = onAddPhoto
        self.onEdit = onEdit
        self.onCreateRelation = onCreateRelation
        self.onOpenConnections = onOpenConnections
        self.onMoreItemsChanged = onMoreItemsChanged
        self._externalRevealSectionID = externalRevealSectionID
        self._externalOpenTabID = externalOpenTabID
        _loads = State(initialValue: RecordPageLoadStore(descriptor: descriptor, recordID: row.id))
    }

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

    private func load(_ output: String) -> DetailPagePlanner.ReadLoad? {
        loads.loadOf(
            output,
            row: row,
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            quality: quality,
            reportBatch: reportBatch,
            opening: runOpening)
    }

    private var plan: DetailPagePlanner.Plan {
        DetailPagePlanner.plan(
            page: descriptor.presentation.page,
            actions: descriptor.presentation.heroActions.map(\.rawValue),
            loadOf: load,
            can: { action in
                Self.allows(
                    action, row: row, canEdit: onEdit != nil,
                    pageActions: descriptor.presentation.heroActions.map(\.rawValue))
            },
            opening: runOpening,
            reveal: revealedSectionID
        )
    }

    var body: some View {
        let currentPlan = plan
        ScrollViewReader { proxy in
            mainLayout(plan: currentPlan)
                .background(CubbyTokens.canvas)
                .onGeometryChange(for: Bool.self) {
                    $0.size.width >= Self.wideMinimumWidth
                } action: {
                    wide = $0
                }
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
                                ScrollView {
                                    factsRail(plan: currentPlan)
                                    .padding(CubbyTokens.Space.md)
                                }
                                .background(CubbyTokens.canvas)
                                .accessibilityIdentifier("detail.\(descriptor.key.rawValue).properties")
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
                .onChange(of: scrollRevision) { _, _ in
                    guard let target = scrollTargetID else { return }
                    Task { @MainActor in
                        await Task.yield()
                        proxy.scrollTo(target, anchor: .top)
                    }
                }
        }
        .environment(dock)
        .environment(\.detailInlineEdit, descriptor.key.nativeActions.contains(.update))
        .modifier(OptionalReportBatchStoreModifier(store: reportBatchStore))
        .onChange(of: externalRevealSectionID) { _, sectionID in
            guard let sectionID else { return }
            externalRevealSectionID = nil
            jump(to: sectionID, in: plan)
        }
        .onChange(of: externalOpenTabID) { _, tabID in
            guard let tabID else { return }
            externalOpenTabID = nil
            if tabID == "__all__" {
                activeTab = Self.allTab
            } else {
                activeTab = tabID
            }
        }
        .onChange(of: currentPlan.more) { _, items in
            onMoreItemsChanged(items)
        }
        .onAppear {
            onMoreItemsChanged(currentPlan.more)
        }
        .onChange(of: runCommands) { _, updated in
            if RunCommandRunner.shouldCloseConfirmation(confirming: confirmingRunCommand, available: updated)
            {
                confirmingRunCommand = nil
            }
        }
        .confirmationDialog(
            confirmingRunCommand?.label ?? "",
            isPresented: Binding(
                get: { confirmingRunCommand != nil },
                set: { if !$0 { confirmingRunCommand = nil } }),
            titleVisibility: .visible,
            presenting: confirmingRunCommand
        ) { command in
            Button(command.label, role: command.tone == .destructive ? .destructive : nil) {
                confirmingRunCommand = nil
                onRunCommand?(command)
            }
        } message: { command in
            Text(command.description)
        }
        .sheet(isPresented: $showingPhotosSheet) {
            RecordPhotosSheet(descriptor: descriptor, row: row)
        }
        .sheet(isPresented: $creatingProductInCategory) {
            EntityEditorSheet(
                key: .product,
                mode: .create(prefill: ["categoryId": .string(row.id)]),
                createFields: nil
            ) { _ in
                onChanged()
            }
            .environment(appModel)
        }
        .task(id: Self.loadKey(rowID: row.id, relationSections: relationSections)) {
            async let secondary: Void = loads.loadSecondary(
                client: appModel.client,
                relationSections: relationSections,
                replacing: true)
            async let traceLoad: Void = loadTrace(replacing: true)
            _ = await (secondary, traceLoad)
        }
        .onChange(of: detailRefreshToken) { _, token in
            guard token > 0 else { return }
            Task {
                async let secondary: Void = loads.loadSecondary(
                    client: appModel.client,
                    relationSections: relationSections,
                    replacing: false)
                async let traceLoad: Void = loadTrace(replacing: false)
                _ = await (secondary, traceLoad)
            }
        }
        .accessibilityIdentifier("detail.\(descriptor.key.rawValue)")
    }

    /// Whether this member may run `action`, matching web's `resolvePageActionAllowed`. Without the
    /// server's word on a create, a member who may edit the record may add to it; unknown is no.
    static func allows(_ action: String, row: EntityRow, canEdit: Bool, pageActions: [String]) -> Bool {
        let states = row.actionAvailability
        let mayEdit = canEdit && states?.first { $0.id == "edit" }?.enabled != false
        if action == "edit" { return mayEdit }
        if action.hasPrefix("create:") {
            let target = EntityKey(rawValue: String(action.dropFirst("create:".count)))
            guard target?.nativeActions.contains(.create) == true else { return false }
            return states?.first { $0.id == action }?.enabled
                ?? (pageActions.contains("edit") && mayEdit)
        }
        return true
    }

    /// Identifies one page load. The row can arrive before its relation sections, so a section that
    /// appears later starts the load again instead of staying on its loading line forever.
    static func loadKey(rowID: String, relationSections: [RelationSectionModel]) -> [String] {
        [rowID] + relationSections.map { "\($0.recordID):\($0.id)" }
    }

    // MARK: Layout (iPhone / Wide iPad / Mac)

    @ViewBuilder
    private func mainLayout(plan: DetailPagePlanner.Plan) -> some View {
        if usesSideColumn {
            // Wide iPad: main column on left, facts rail on right.
            ScrollView {
                HStack(alignment: .top, spacing: CubbyTokens.Space.lg) {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                        headerBlock
                        tabBar(plan: plan)
                        mainColumnSections(plan: plan)
                    }
                    .frame(maxWidth: .infinity, alignment: .topLeading)

                    factsRail(plan: plan)
                        .frame(width: 320, alignment: .topLeading)
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: 1200)
                .frame(maxWidth: .infinity, alignment: .top)
            }
            #if os(iOS)
                .contentMargins(.bottom, 88, for: .scrollContent)
            #endif
        } else if usesMacInspector {
            // Mac wide: facts rail lives in `.inspector`; main column fills the window cleanly.
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    headerBlock
                    tabBar(plan: plan)
                    mainColumnSections(plan: plan)
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: 920)
                .frame(maxWidth: .infinity, alignment: .top)
            }
        } else {
            // iPhone & narrow windows: title, action bar, figures, first 4 facts, All details fold,
            // then main content.
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    headerBlock
                    phoneFactsRegion(plan: plan)
                    tabBar(plan: plan)
                    mainColumnSections(plan: plan)
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: 780)
                .frame(maxWidth: .infinity, alignment: .top)
            }
            #if os(iOS)
                .contentMargins(.bottom, 88, for: .scrollContent)
            #endif
        }
    }

    // MARK: Header & Action Bar

    private var headerBlock: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
            EntityHeroView(
                descriptor: descriptor,
                row: row,
                showsNeeds: false,
                requestedID: requestedID,
                onAddPhoto: onAddPhoto
            ) { EmptyView() }
            if descriptor.key == .run {
                runActionBar
            } else if let onAction, !placement.actionBar.isEmpty {
                DetailActionBar(
                    entity: descriptor.key,
                    actions: placement.actionBar,
                    busy: actionsBusy,
                    perform: onAction
                )
            }
            if let error = runSession?.error {
                InlineLoadFailure(message: error) { onChanged() }
            }
            if let error = runCommandError ?? runSession?.actionError {
                ActionFailureNotice(title: "Couldn’t update run", message: error)
            }
        }
        .id(DetailPagePlanner.headerID)
    }

    /// Run's action bar drawn strictly from server-provided `availableCommands` via
    /// `RunCommandPlacement.partition` so bar buttons are never repeated in the More menu.
    @ViewBuilder
    private var runActionBar: some View {
        let barCommands = RunCommandPlacement.partition(runCommands).bar
        if !barCommands.isEmpty {
            HStack(spacing: CubbyTokens.Space.sm) {
                ForEach(barCommands) { command in
                    Button {
                        if command.confirm {
                            confirmingRunCommand = command
                        } else {
                            onRunCommand?(command)
                        }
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
        let fullViews = Dictionary(
            uniqueKeysWithValues: (plan.tabs + plan.moreTabs).map { ($0.id, $0) })
        if !plan.tabs.isEmpty || activeTab != Self.overviewTab {
            ScrollView(.horizontal) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    tabChip(id: Self.overviewTab, label: "Overview", count: nil)
                    ForEach(plan.tabs) { tab in
                        tabChip(id: tab.id, label: tab.title, count: tab.count)
                    }
                    if activeTab != Self.overviewTab,
                        !plan.tabs.contains(where: { $0.id == activeTab })
                    {
                        if let extra = fullViews[activeTab] {
                            tabChip(id: extra.id, label: extra.title, count: extra.count)
                        } else if activeTab == Self.allTab {
                            tabChip(id: Self.allTab, label: "All sections", count: nil)
                        }
                    }
                }
                .padding(.vertical, 2)
            }
            .scrollIndicators(.hidden)
            .accessibilityIdentifier("recordPage.tabs")
        }
    }

    private func tabChip(id: String, label: String, count: Int?) -> some View {
        let selected = activeTab == id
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
        .accessibilityIdentifier("recordPage.tab.\(id)")
    }

    // MARK: Phone Facts (figures -> first 4 facts -> All details fold)

    private func recordedFactCount(for section: DetailPagePlanner.PlannedSection) -> Int {
        switch section.body {
        case .custom:
            return 1
        case .facts(let keys), .details(let keys):
            return FieldsSectionView(
                descriptor: descriptor,
                row: row,
                keys: keys,
                exactKeys: true,
                missingFieldChecks: missingChecks(for: section.id)
            ).visibleFields.count
        default:
            return 0
        }
    }

    @ViewBuilder
    private func phoneFactsRegion(plan: DetailPagePlanner.Plan) -> some View {
        let figureSections = plan.side.filter {
            if case .figures = $0.body { true } else { false }
        }
        let nonFigureSide = plan.side.filter {
            if case .figures = $0.body { false } else { true }
        }
        let counts = nonFigureSide.map(recordedFactCount)
        let allotted = DetailPagePlanner.allotPhoneFacts(counts)
        let hasFoldedDetails =
            zip(nonFigureSide, allotted).enumerated().contains { index, pair in
                let (section, allowed) = pair
                let total = counts[index]
                if case .facts = section.body { return total > allowed }
                if case .details = section.body { return total > allowed }
                return allowed == 0
            } || !unplacedQualityGaps.isEmpty || true

        ForEach(figureSections) { figSection in
            if case .figures(let items) = figSection.body {
                RecordPageFiguresView(
                    descriptor: descriptor,
                    row: row,
                    title: figSection.title,
                    figures: items,
                    loads: loads,
                    loadOf: load,
                    reportBatch: reportBatch,
                    onJump: { jump(to: $0, in: plan) }
                )
                .id(figSection.id)
            }
        }

        needsCard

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
                    factSlice: isFactBody && allowed < total ? (0..<allowed) : nil,
                    showsUnrecordedSummary: allowed >= total
                )
                .id(section.id)
            }
        }

        if hasFoldedDetails {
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
                        sectionView(section, place: .side)
                            .id(section.id)
                    } else if allowed < total {
                        sectionView(
                            section,
                            place: .side,
                            factSlice: allowed..<total,
                            showsUnrecordedSummary: true
                        )
                    }
                }
                gapsCard
                machineryFold
            }
        }
    }

    // MARK: Wide Facts Rail (iPad side column & Mac inspector)

    private func factsRail(plan: DetailPagePlanner.Plan) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
            ForEach(plan.side) { section in
                if case .figures(let items) = section.body {
                    RecordPageFiguresView(
                        descriptor: descriptor,
                        row: row,
                        title: section.title,
                        figures: items,
                        loads: loads,
                        loadOf: load,
                        reportBatch: reportBatch,
                        onJump: { jump(to: $0, in: plan) }
                    )
                    .id(section.id)
                }
            }
            needsCard
            ForEach(plan.side) { section in
                if case .figures = section.body {
                    EmptyView()
                } else {
                    sectionView(section, place: .side)
                        .id(section.id)
                }
            }
            gapsCard
            machineryFold
        }
    }

    // MARK: Main Column

    @ViewBuilder
    private func mainColumnSections(plan: DetailPagePlanner.Plan) -> some View {
        let fullViews = Dictionary(
            uniqueKeysWithValues: (plan.tabs + plan.moreTabs).map { ($0.id, $0) })

        if activeTab == Self.overviewTab {
            ForEach(plan.main) { section in
                sectionView(section, place: .main)
                    .id(section.id)
            }
        } else if activeTab == Self.allTab {
            let extraTabs = (plan.tabs + plan.moreTabs).filter { tab in
                !plan.main.contains(where: { $0.id == tab.id })
            }
            ForEach(plan.main + extraTabs) { section in
                let full = fullViews[section.id] ?? section
                sectionView(full, place: .main, forceOpen: true)
                    .id(section.id)
            }
        } else if let solo = fullViews[activeTab] {
            sectionView(solo, place: .main, forceOpen: true)
                .id(solo.id)
        } else {
            ForEach(plan.main) { section in
                sectionView(section, place: .main)
                    .id(section.id)
            }
        }
    }

    // MARK: Section Builder

    private func sectionView(
        _ section: DetailPagePlanner.PlannedSection,
        place: RecordPagePlace,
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
            loads: loads,
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            quality: quality,
            reportBatch: reportBatch,
            runSession: runSession,
            factSlice: factSlice,
            showsUnrecordedSummary: showsUnrecordedSummary,
            isExpanded: foldBinding,
            onChanged: onChanged,
            onCreateRelation: onCreateRelation,
            onCreateProductInCategory: { creatingProductInCategory = true },
            onOpenFullSection: { sectionID in
                activeTab = sectionID
                scrollTargetID = sectionID
                scrollRevision += 1
            },
            onOpenPhotosSheet: { showingPhotosSheet = true },
            onOpenConnections: onOpenConnections
        )
    }

    // MARK: Needs, Gaps & Machinery

    /// Quality checks already drawn inside a field row on this page.
    private var fieldPlacedCheckIDs: Set<String> {
        let qualityMap = descriptor.presentation.page.quality
        let activeSections = Set(descriptor.presentation.page.sections.map(\.id))
        var placed = Set<String>()
        for (checkID, target) in qualityMap {
            if activeSections.contains(target.section), target.field != nil {
                placed.insert(checkID)
            }
        }
        return placed
    }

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

    private var unplacedQualityGaps: [DetailQualityModel.Check] {
        (quality?.failing ?? []).filter { !fieldPlacedCheckIDs.contains($0.id) }
    }

    @ViewBuilder
    private var needsCard: some View {
        let declaredNeeds = descriptor.declaredNeeds(in: row.raw)
        if !declaredNeeds.isEmpty || !unplacedQualityGaps.isEmpty || quality?.error != nil {
            SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.xs) {
                DetailNeedsRow(descriptor: descriptor, row: row, quality: quality)
            }
        }
    }

    @ViewBuilder
    private var gapsCard: some View {
        if !unplacedQualityGaps.isEmpty {
            SheetCard(padding: CubbyTokens.Space.md, spacing: CubbyTokens.Space.xs) {
                Text("Gaps")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(CubbyTokens.foreground)
                ForEach(unplacedQualityGaps) { check in
                    VStack(alignment: .leading, spacing: 2) {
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
                    DetailQualityFoot(descriptor: descriptor, row: row, quality: quality)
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
                        DisclosureGroup("Raw record", isExpanded: $rawExpanded) {
                            RawRecordDisclosure(raw: row.raw)
                        }
                    }
                }
                .padding(.top, CubbyTokens.Space.xs)
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text("How Cubby knows this")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(CubbyTokens.foreground)
                    if !machineryExpanded,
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

    // MARK: Navigation / Link Targets

    private func jump(to sectionID: String, in plan: DetailPagePlanner.Plan) {
        if sectionID == DetailPagePlanner.headerID {
            scrollTargetID = DetailPagePlanner.headerID
            scrollRevision += 1
            return
        }
        guard let target = plan.linkTargets[sectionID] else { return }
        switch target.place {
        case .hidden:
            revealedSectionID = sectionID
            if descriptor.presentation.page.sections.first(where: { $0.id == sectionID })?.weight
                == .reference
            {
                detailsExpanded = true
                showsInspector = true
            }
        case .side:
            detailsExpanded = true
            showsInspector = true
        case .tab:
            activeTab = sectionID
        case .main:
            if activeTab != Self.overviewTab && activeTab != Self.allTab {
                activeTab = Self.overviewTab
            }
        case .header, .record:
            break
        }
        if target.folded {
            expandedFolds.insert(sectionID)
        }
        scrollTargetID = sectionID
        scrollRevision += 1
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
