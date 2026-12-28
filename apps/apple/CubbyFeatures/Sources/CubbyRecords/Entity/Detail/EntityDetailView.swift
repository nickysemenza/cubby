import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// One entity's detail screen, rendered from the catalog's `presentation`: hero, the declared
/// sections in order (`fields`, `relation`, `timeline`, `slot`), then the derived Relationships
/// graph and the raw record. Owns a `GenericEntityDetailModel` created per host, mirroring
/// `EntityListView`.
package struct EntityDetailView: View {
    package let key: EntityKey
    package let id: String

    @Environment(AppModel.self) private var appModel
    @Environment(\.developerOverlays) private var developerOverlays
    @Environment(\.dismiss) private var dismiss
    @State private var model: GenericEntityDetailModel?
    @State private var relationSections: [RelationSectionModel] = []
    @State private var connectedRecords: ConnectedRecordsPreviewModel?
    @State private var quality: DetailQualityModel?
    @State private var attachingPhotos: PhotoPickerRequest?
    private struct EditorRequest: Identifiable {
        let id = UUID()
        var field: String? = nil
    }
    @State private var editing: EditorRequest?
    @State private var creatingRelation: RelationSectionModel?
    @State private var actions: RecordActionPresenter?
    @State private var quickField: InlineEditSession?
    @State private var showingRunEvidence = false
    /// Pull-to-refresh. Summary record cells and activity load on their own
    /// tasks, so a pull has to change something they watch.
    @State private var detailRefreshToken = 0
    /// The last mutation revision this screen has seen. A pop back to this screen re-runs every
    /// `.task(id:)`; only a revision newer than this one, naming this entity, refetches.
    /// The record `setup` finished for; a re-appearance skips the side loads.
    @State private var setUpID: String?
    @State private var sidecarLoadState = FullRecordSidecarState()
    @State private var pageMoreItems: [DetailPagePlanner.MoreItem] = []
    @State private var revealSectionID: String?
    @State private var openTabID: String?
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var widthClass
        @State private var showingConnections = false
    #endif

    private var descriptor: EntityDescriptor { EntityCatalog[key] }

    /// Migrated entities render through the shared planner-driven `RecordPageContent`; other
    /// entity types retain `EntityDetailContent` until they migrate.
    package static func usesRecordPage(_ key: EntityKey) -> Bool {
        key == .productCategory || key == .run || EntityCatalog[key].presentation.detailSections.isEmpty
    }

    package init(key: EntityKey, id: String) {
        self.key = key
        self.id = id
    }

    /// The real screen over an already loaded model and relation sections (the preview catalog),
    /// so its toolbar, action bar and More render without a detail read.
    package init(loaded model: GenericEntityDetailModel, relationSections: [RelationSectionModel]) {
        key = model.descriptor.key
        id = model.row?.id ?? ""
        _model = State(initialValue: model)  // state-init-ok: injected preview model
        _relationSections = State(initialValue: relationSections)  // state-init-ok: injected preview model
    }

    package var body: some View {
        let model = model
        let titled =
            content
            .cubbyScreen()
            #if os(iOS)
                .navigationTitle(descriptor.singular)
                .navigationBarTitleDisplayMode(.inline)
            #else
                // The window title, Window menu and Back history name the record; the kind is the
                // subtitle. The cramped iPhone bar keeps the kind alone.
                .navigationTitle(model?.row?.title ?? descriptor.singular)
                .navigationSubtitle(model?.row == nil ? "" : descriptor.singular)
                .copyable(
                    model?.row.map { [RecordCopyText.text(key: key, id: $0.id, title: $0.title)] } ?? []
                )
                .focusedSceneValue(\.recordCommands, model?.row.map(recordCommands))
            #endif
            .toolbar { detailToolbar }
        sheets(on: lifecycle(on: titled, model: model))
    }

    /// Extracted so `body` stays under the project's 200ms type-check budget: the load/refresh
    /// `.task`s, pull-to-refresh, and the Handoff `.userActivity`.
    private func lifecycle<V: View>(on view: V, model: GenericEntityDetailModel?) -> some View {
        view
            .task(id: id) { await setup() }
            .task(id: model?.row?.id) {
                await loadFullRecordSidecarsIfNeeded()
            }
            .reloadsForEntityChanges(of: [key]) {
                if model?.phase == .loaded { await refresh() }
            }
            .reloadsForImageChanges { change in
                await model?.settle()
                guard let row = model?.row else { return false }
                if change.concerns([row], of: key) { return true }
                for section in relationSections {
                    section.list.receiveChange(change.rowChange(for: section.target.key))
                }
                return false
            } reload: {
                await refresh()
            }
            .refreshControl {
                await pullToRefresh()
            }
            .environment(\.detailRefreshToken, detailRefreshToken)
            .userActivity(NSUserActivityTypeBrowsingWeb, isActive: model?.row != nil) { activity in
                guard let row = model?.row else { return }
                activity.webpageURL = appModel.webHandoff.url(.record(key: key, id: row.id))
                activity.title = row.title
                activity.isEligibleForHandoff = true
                // Spotlight indexing is a separate path (`SpotlightIndexer`); this activity is
                // Handoff-only.
                activity.isEligibleForSearch = false
            }
    }

    /// Extracted so `body` stays under the project's 200ms type-check budget: the sheets.
    private func sheets<V: View>(on view: V) -> some View {
        view
            .sheet(item: $attachingPhotos) { request in
                AppHooks.photoPicker(request.mode)
            }
            .sheet(item: $editing) { request in
                EntityEditorSheet(
                    key: key, mode: .update(id: model?.row?.id ?? id), original: model?.row?.raw,
                    initialField: request.field
                ) { _ in
                    Task { await refresh() }
                }
                .environment(appModel)
            }
            .sheet(item: $quickField) { session in
                InlineFieldEditorSheet(session: session).environment(appModel)
            }
            .recordActionPresentation(
                actions, onFinished: finishAction, onEditorSaved: { Task { await refresh() } }
            )
            .sheet(isPresented: $showingRunEvidence) {
                NavigationStack {
                    RunEvidenceView(runID: model?.row?.id ?? id, context: model?.row?.title)
                }
            }
            #if os(iOS)
                .fullScreenCover(isPresented: $showingConnections) {
                    NavigationStack {
                        HostedWorkspaceView(
                            surface: .connections(entity: key.rawValue, id: model?.row?.id ?? id),
                            title: "Connections", context: model?.row?.title)
                    }
                }
            #endif
            .sheet(item: $creatingRelation) { section in
                EntityEditorSheet(
                    key: section.target.key, mode: .create(prefill: section.createPrefill),
                    createFields: section.createFields
                ) { _ in
                    Task {
                        await section.list.refresh()
                        await section.loadConnectionEvidence()
                    }
                }
                .environment(appModel)
            }
    }

    private var compactPhone: Bool {
        #if os(iOS)
            widthClass == .compact
        #else
            false
        #endif
    }

    private var showsChecklist: Bool { key == .task && compactPhone }

    @ToolbarContentBuilder
    private var detailToolbar: some ToolbarContent {
        if developerOverlays, let row = model?.row {
            ToolbarItem { copyDiagnosticsButton(row: row, fetchedAt: model?.fetchedAt) }
        }
        if model?.row != nil {
            ToolbarItem(placement: .principal) {
                Text(descriptor.singular)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(2)
                    .accessibilityAddTraits(.isHeader)
            }
        }
        if let row = model?.row {
            if key.nativeActions.contains(.update) {
                ToolbarItem(placement: .primaryAction) {
                    Button("Edit") { editing = EditorRequest() }
                        .accessibilityIdentifier("detail.\(key.rawValue).edit")
                }
            }
            #if os(iOS)
                // A compact screen has no floating Capture button: the camera is one tap here and
                // Share stays in More. Regular widths keep Share beside More.
                if compactPhone {
                    ToolbarItem {
                        Button {
                            addPhoto(row)
                        } label: {
                            Label("Add photo", icon: .camera)
                        }
                        .accessibilityIdentifier("detail.\(key.rawValue).camera")
                    }
                } else {
                    ToolbarItem {
                        ShareLink(item: appModel.webHandoff.url(.record(key: key, id: row.id))) {
                            Label("Share", icon: .share)
                        }
                    }
                }
            #endif
            ToolbarItem {
                Menu {
                    moreMenu(row: row)
                } label: {
                    Label("More", icon: .more)
                }
                .accessibilityIdentifier("detail.\(key.rawValue).more")
            }
        }
    }

    /// More renders `ActionPlacement.more` in its groups: declared verbs (unavailable ones dimmed
    /// with the server's reason), flows and Add photo with Create related, Copy and Share, Open on
    /// web with every handoff, then Delete and other destructive verbs last.
    @ViewBuilder private func moreMenu(row: EntityRow) -> some View {
        let groups = ActionPlacement(entity: descriptor, row: row).more
        let createGroup = groups.firstIndex { group in
            group.contains { action in
                switch action.kind {
                case .addPhoto: true
                case .plan(let plan): if case .flow = plan.kind { true } else { false }
                default: false
                }
            }
        }
        ForEach(Array(groups.enumerated()), id: \.offset) { index, group in
            let isShare = group.contains { $0.kind == .copyLink }
            if isShare, createGroup == nil {
                Section { createItems(row: row) }
            }
            Section {
                ForEach(group) { action in moreItem(action, row: row) }
                if index == createGroup { createItems(row: row) }
                if isShare {
                    Button {
                        Clipboard.copy(row.id)
                    } label: {
                        Label("Copy shortcode", icon: .number)
                    }
                }
                if group.contains(where: { $0.kind == .openOnWeb }) {
                    ForEach(
                        NativePresentationCoverage.recordHandoffs(descriptor, row: row),
                        id: \.label
                    ) { handoff in
                        OpenOnWebButton(target: handoff.target(key: key, id: row.id), label: handoff.label)
                    }
                }
            }
        }
        if Self.usesRecordPage(key) {
            pageMoreMenuItems
        }
    }

    @ViewBuilder private var pageMoreMenuItems: some View {
        let sections = pageMoreItems.compactMap { item -> (String, String)? in
            if case .section(let id, let title) = item { return (id, title) }
            return nil
        }
        let adds = pageMoreItems.compactMap { item -> (String, String, [String])? in
            if case .add(let id, let title, let actions) = item { return (id, title, actions) }
            return nil
        }
        if !sections.isEmpty || pageMoreItems.contains(.all) {
            Section("Sections") {
                ForEach(sections, id: \.0) { id, title in
                    Button(title) { openTabID = id }
                }
                if pageMoreItems.contains(.all) {
                    Button("All sections") { openTabID = "__all__" }
                }
            }
        }
        if !adds.isEmpty {
            Section("Add") {
                ForEach(adds, id: \.0) { id, title, actions in
                    Button("Add \(title.lowercased())", systemImage: CubbyIcon.add.systemName) {
                        handlePageAdd(sectionID: id, actions: actions)
                    }
                }
            }
        }
    }

    private func handlePageAdd(sectionID: String, actions: [String]) {
        if let rel = relationSections.first(where: { $0.id == sectionID }),
            rel.target.key.nativeActions.contains(.create),
            rel.spec.plan.seed != nil
        {
            creatingRelation = rel
            return
        }
        if actions.contains("edit"), key.nativeActions.contains(.update) {
            editing = EditorRequest()
            return
        }
        revealSectionID = sectionID
    }

    @ViewBuilder private func moreItem(_ action: PlacedAction, row: EntityRow) -> some View {
        switch action.kind {
        case .share:
            ShareLink(item: appModel.webHandoff.url(.record(key: key, id: row.id))) {
                Label(action.label, icon: action.symbol)
            }
        case .openOnWeb:
            OpenOnWebButton(target: .record(key: key, id: row.id), label: action.label)
        default:
            PlacedActionMenuItem(entity: key, action: action, perform: perform)
        }
    }

    /// Create related records, the Run's evidence, and Connections: beside Add photo in More.
    @ViewBuilder private func createItems(row: EntityRow) -> some View {
        relationCreationMenuItems
        if key == .run {
            // The evidence sheet is presented from this view: a sheet owned by a menu item is
            // torn down with the menu.
            Button("Transcript, logs and AI usage", systemImage: CubbyIcon.evidence.systemName) {
                showingRunEvidence = true
            }
        }
        #if os(iOS)
            // The record owns presentation; menu-item state disappears when the menu closes.
            Button("Open connections", systemImage: CubbyIcon.maximize.systemName) {
                showingConnections = true
            }
        #else
            ConnectionsWorkspaceLink(entity: key.rawValue, recordID: row.id, recordTitle: row.title)
        #endif
    }

    @ViewBuilder private var relationCreationMenuItems: some View {
        let declared = relationSections.filter { section in
            let inSpec =
                Self.usesRecordPage(key)
                ? descriptor.presentation.page.sections.contains(where: { $0.id == section.id })
                : descriptor.presentation.detailSections.contains(where: { $0.id == section.id })
            return inSpec
                && section.target.key.nativeActions.contains(.create)
                && section.spec.plan.seed != nil
        }
        ForEach(Self.relationCreationGroups(declared), id: \.first!.target.key) { group in
            if let first = group.first {
                if group.count == 1 {
                    Button(
                        first.id == journalRelationID ? "Log entry" : "New \(first.target.singular)",
                        systemImage: CubbyIcon.add.systemName
                    ) { creatingRelation = first }
                } else {
                    Menu("New \(first.target.singular)", systemImage: CubbyIcon.add.systemName) {
                        ForEach(group) { section in
                            Button(section.section.title ?? section.target.plural) {
                                creatingRelation = section
                            }
                        }
                    }
                }
            }
        }
    }

    /// Identical create drafts appear once; distinct prefills share a target submenu in declaration order.
    package static func relationCreationGroups(_ sections: [RelationSectionModel]) -> [[RelationSectionModel]]
    {
        var groups: [[RelationSectionModel]] = []
        for section in sections {
            if let index = groups.firstIndex(where: { $0.first?.target.key == section.target.key }) {
                if !groups[index].contains(where: {
                    $0.createPrefill == section.createPrefill && $0.createFields == section.createFields
                }) {
                    groups[index].append(section)
                }
            } else {
                groups.append([section])
            }
        }
        return groups
    }

    private var journalRelationID: String? {
        guard descriptor.presentation.detailVariant == .journal else { return nil }
        return descriptor.presentation.detailSections.first {
            if case .relation = $0.kind { return true }
            return false
        }?.id
    }

    @ViewBuilder
    private var content: some View {
        if let model, let row = model.row {
            VStack(spacing: 0) {
                if let error = model.refreshError {
                    InlineLoadFailure(message: error) { await model.refresh(id: row.id) }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(CubbyTokens.Space.md)
                }
                if Self.usesRecordPage(key) {
                    RecordPageContent(
                        descriptor: descriptor,
                        row: row,
                        requestedID: id,
                        relationSections: relationSections,
                        connectedRecords: connectedRecords,
                        quality: quality,
                        onChanged: { Task { await refresh() } },
                        onAction: perform,
                        actionsBusy: actions?.isBusy ?? false,
                        onAddPhoto: key.acceptsImageAttach ? { addPhoto(row) } : nil,
                        onEdit: key.nativeActions.contains(.update) ? { editing = EditorRequest() } : nil,
                        onCreateRelation: { creatingRelation = $0 },
                        onOpenConnections: { openConnections(row: row) },
                        onMoreItemsChanged: { pageMoreItems = $0 },
                        externalRevealSectionID: $revealSectionID,
                        externalOpenTabID: $openTabID
                    )
                } else {
                    EntityDetailContent(
                        descriptor: descriptor, row: row, requestedID: id,
                        relationSections: relationSections,
                        connectedRecords: connectedRecords,
                        quality: quality,
                        onChanged: { Task { await refresh() } },
                        onAction: perform,
                        actionsBusy: actions?.isBusy ?? false,
                        checklist: showsChecklist,
                        onAddPhoto: { addPhoto(row) }
                    )
                }
            }
        } else if let model {
            switch model.phase {
            case .idle, .loading:
                LoadingIndicator.screen(label: "Loading \(descriptor.singular)")
            case .unavailable(let message):
                missingRecord(message, icon: entitySymbol(for: key))
            case .failed(let message):
                LoadFailureView(title: "Couldn't load \(descriptor.singular)", message: message) {
                    await setup()
                }
            case .loaded:
                missingRecord("Not found", icon: .unfiled)
            }
        } else {
            LoadingIndicator.screen(label: "Loading \(descriptor.singular)")
        }
    }

    /// A record this app cannot show still has two ways forward: search for it, or open the web
    /// record, which may render what native does not.
    private func missingRecord(_ title: String, icon: CubbyIcon) -> some View {
        ContentUnavailableView {
            Label(title, icon: icon)
        } actions: {
            Button("Search Cubby", systemImage: CubbyIcon.search.systemName) {
                appModel.navigator.pendingSearchQuery = id
                appModel.navigator.open(.search)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("detail.\(key.rawValue).missing.search")
            OpenOnWebButton(target: .record(key: key, id: id), label: "Open on web")
                .accessibilityIdentifier("detail.\(key.rawValue).missing.web")
        }
    }

    /// Extracted so `body`'s toolbar closure stays under the project's 200ms type-check budget.
    private func copyDiagnosticsButton(row: EntityRow, fetchedAt: Date?) -> some View {
        CopyDiagnosticsButton { EntityDetailDiagnostics(shortcode: row.id, fetchedAt: fetchedAt) }
    }

    private func setup() async {
        guard setUpID != id || model?.row == nil else { return }
        if model == nil { model = GenericEntityDetailModel(descriptor: descriptor, client: appModel.client) }
        if actions == nil { actions = RecordActionPresenter(entity: key) }
        guard let model else { return }
        await model.loadInitial(id: id)
        guard let row = model.row else { return }
        let survivorID = row.id
        if relationSections.isEmpty || (setUpID != nil && relationSections.first?.recordID != survivorID) {
            relationSections =
                Self.usesRecordPage(key)
                ? RelationSectionModel.pageSections(
                    of: descriptor, recordID: survivorID, client: appModel.client)
                : RelationSectionModel.sections(
                    of: descriptor, recordID: survivorID, client: appModel.client)
        }
        ensureFullRecordSidecars(for: survivorID)
        if !Task.isCancelled { setUpID = id }
    }

    /// Instantiates the Full Record sidecar models without issuing network reads.
    private func ensureFullRecordSidecars(for survivorID: String) {
        if connectedRecords?.source.id != survivorID, !descriptor.presentation.connectedViews.isEmpty {
            connectedRecords = ConnectedRecordsPreviewModel(
                source: EntityRef(entity: key, id: survivorID),
                client: appModel.client,
                allowedDirectRelations: Self.usesRecordPage(key)
                    ? descriptor.nativeConnectedDirectRelations
                    : nil
            )
        }
        if quality?.subject.id != survivorID, DetailQualityModel.applies(to: descriptor) {
            quality = DetailQualityModel(
                subject: EntityRef(entity: key, id: survivorID), client: appModel.client)
        }
    }

    private func loadFullRecordSidecarsIfNeeded() async {
        guard let row = model?.row else { return }
        ensureFullRecordSidecars(for: row.id)
        guard let action = sidecarLoadState.action(for: row.id, showsFullRecord: true) else { return }
        await EntityDetailConcurrency.loadFullRecordSidecars(
            connectedRecords: connectedRecords,
            quality: quality,
            row: row,
            refreshing: action == .refresh
        )
        if !Task.isCancelled, connectedRecords?.error == nil, quality?.error == nil {
            sidecarLoadState.markLoaded(rowID: row.id)
        }
    }

    /// Pull-to-refresh is a `@Sendable` closure, so the token bump stays on the
    /// main actor beside the reload.
    private func pullToRefresh() async {
        detailRefreshToken += 1
        await refresh()
    }

    private func refresh() async {
        guard let model else { return }
        let survivorID = model.row?.id ?? id
        await model.refresh(id: survivorID)
        let row = model.row
        if let row {
            ensureFullRecordSidecars(for: row.id)
        }
        await EntityDetailConcurrency.refreshSecondary(
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            quality: quality,
            row: row,
            includeConnectionEvidence: true
        )
        if let row, !Task.isCancelled,
            connectedRecords?.error == nil, quality?.error == nil
        {
            sidecarLoadState.markLoaded(rowID: row.id)
        }
    }

    /// Runs one placed action from the action bar, More or a menu command.
    private func perform(_ action: PlacedAction) {
        guard let row = model?.row else { return }
        switch action.kind {
        case .plan(let plan):
            actions?.start(plan, row: row, appModel: appModel, onFinished: finishAction)
        case .edit:
            editing = EditorRequest()
        case .quickField(let fieldKey):
            // A field native cannot edit in place still opens the whole-record editor.
            guard let field = descriptor.field(fieldKey), field.editsInline(on: key),
                field.applicabilityRefusal(in: row.raw) == nil
            else {
                if key.nativeActions.contains(.update) {
                    editing = EditorRequest(field: showsChecklist ? fieldKey : nil)
                }
                return
            }
            quickField = InlineEditSession(
                field: field, row: row, descriptor: descriptor, client: appModel.client)
        case .copyLink:
            Clipboard.copy(appModel.webHandoff.url(.record(key: key, id: row.id)).absoluteString)
        case .openOnWeb, .share:
            RecordActionPresenter.open(appModel.webHandoff.url(.record(key: key, id: row.id)))
        case .addPhoto:
            addPhoto(row)
        case .select, .bulkEdit, .merge, .more:
            // List and selection actions; detail never places them.
            break
        }
    }

    /// Cubby's picker in attach mode. The upload continues in the background with Undo, and the
    /// photos show on this record right away while they upload.
    private func addPhoto(_ row: EntityRow) {
        attachingPhotos = PhotoPickerRequest(mode: .attach(descriptor: descriptor, row: row))
    }

    private func openConnections(row: EntityRow) {
        #if os(iOS)
            showingConnections = true
        #else
            appModel.navigator.push(.graph(EntityRef(entity: key, id: row.id)))
        #endif
    }

    /// A deleted record leaves its screen; anything else re-reads it.
    private func finishAction(_ plan: HeroActionPlan, _ outcome: HeroActionOutcome) {
        if case .completed = outcome, plan.kind == .delete {
            dismiss()
        } else if case .completed = outcome {
            Task { await refresh() }
        }
    }

    /// The menu bar's view of this record: Edit, confirmed Delete, and the Actions menu.
    private func recordCommands(_ row: EntityRow) -> RecordCommandActions {
        let placed = ActionPlacement(entity: descriptor, row: row).more.joined()
        return RecordCommandActions(
            title: row.title,
            edit: key.nativeActions.contains(.update) ? { editing = EditorRequest() } : nil,
            delete: placed.first { $0.id == "delete" },
            actions: placed.filter { action in
                guard action.id != "delete", case .plan = action.kind else { return false }
                return true
            },
            perform: perform)
    }
}

/// Plain-data detail rendering, shared by the real screen and `#Preview`s so neither needs a
/// network round trip to render. One continuous list on every platform: hero, action bar,
/// glance, Needs you, the lead section, Properties, open standalone sections, Relations,
/// Evidence, Activity, then the Operator inspector. At 700 points or wider on Mac and iPad,
/// Properties moves into the system inspector column beside the record. A pinned explanation takes
/// that column over, and Properties returns to the list until it is unpinned.
struct EntityDetailContent: View {
    let descriptor: EntityDescriptor
    let row: EntityRow
    var requestedID: String? = nil
    var relationSections: [RelationSectionModel] = []
    var connectedRecords: ConnectedRecordsPreviewModel? = nil
    var quality: DetailQualityModel? = nil
    var onChanged: () -> Void = {}
    /// Runs a placed action (action bar, section handoff); nil (previews) draws no action bar.
    var onAction: ((PlacedAction) -> Void)? = nil
    var actionsBusy = false
    /// The band a Summary bridge chip opened the Full Record at.
    var initialSectionID: String? = nil
    /// The compact task checklist leads in place of the hero, action bar, glance and Properties.
    var checklist = false
    /// Opens the attach picker; the empty hero tile offers it.
    var onAddPhoto: (() -> Void)? = nil

    /// The narrowest detail that seats Properties beside the record.
    nonisolated static let inspectorMinimumWidth: CGFloat = 700

    @Environment(AppModel.self) private var appModel
    @Environment(\.developerOverlays) private var developerOverlays
    @Environment(\.detailRefreshToken) private var detailRefreshToken
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @AppStorage("detail.showsPropertiesInspector") private var showsInspector = true
    /// The field whose explanation is pinned, kept across records so the next one opens on it too.
    @SceneStorage("detail.inspector.field") private var pinnedField = ""
    @State private var dock = InspectorDock()
    @State private var wide = false
    @State private var timeline: EntityTimelineOut?
    @State private var timelineError: String?
    @State private var activityEvents: [DetailActivityEvent] = []
    @State private var activityCursor: String?
    @State private var activityError: String?
    @State private var activityLoaded = false
    @State private var loadingOlderActivity = false
    @State private var trace: RecordTraceModel?
    @State private var diagnosticsExpanded = false
    @State private var rawExpanded = false
    @State private var openEvidence: Set<String> = []
    @State private var moreDetailsExpanded = false
    @State private var reportBatches = ReportBatchStore()

    private var presentation: EntityPresentation { descriptor.presentation }
    private var subject: EntityRef { EntityRef(entity: descriptor.key, id: row.id) }
    private var placement: ActionPlacement { ActionPlacement(entity: descriptor, row: row) }

    private var bands: DetailBands {
        DetailBands(sections: presentation.detailSections, isEmpty: isKnownEmpty)
    }

    /// A section already known to hold nothing: a relation that loaded empty, an empty timeline,
    /// a slot this record has no view for, or a `fields` section without a recorded value.
    private func isKnownEmpty(_ section: DetailSection) -> Bool {
        switch section.kind {
        case .fields(let keys):
            !FieldsSectionView(descriptor: descriptor, row: row, keys: keys).hasVisibleRows
        case .relation:
            relationSections.first { $0.id == section.id }?.isLoadedEmpty ?? true
        case .timeline:
            timelineIsEmpty
        case .slot:
            DetailSlotRegistry.view(slot: section.id, row: row) == nil
        }
    }

    private var hasProperties: Bool { bands.properties.contains { !isKnownEmpty($0) } }

    /// Whether the system draws the inspector as a trailing column here.
    private var seatsColumn: Bool {
        #if os(iOS)
            wide && horizontalSizeClass == .regular
        #else
            wide
        #endif
    }

    /// Properties sits in the column unless an explanation is pinned there.
    private var usesInspector: Bool {
        seatsColumn && showsInspector && hasProperties && dock.visible == nil
    }

    /// Opens the pinned field on this record when it has one. A record without it shows its
    /// Properties and the choice waits for the next record that does.
    private func seatInspector() {
        dock.hasRoom = seatsColumn
        dock.onFieldChange = { pinnedField = $0 ?? "" }
        guard seatsColumn, dock.pinned == nil, let field = descriptor.field(pinnedField),
            field.explanation != nil
        else { return }
        dock.pin(InspectionTrail(FieldInspection(field: field, subject: subject)))
    }

    private var shouldShowTrace: Bool {
        guard RecordTraceModel.isTraced(descriptor.key) else { return false }
        return trace?.isVisible ?? true
    }

    private var shouldShowActivity: Bool {
        !presentation.activityRelations.isEmpty
            && (!activityLoaded || activityError != nil || !activityEvents.isEmpty || activityCursor != nil)
    }

    var body: some View {
        record
            .inspector(
                isPresented: Binding(
                    get: { usesInspector || dock.visible != nil },
                    set: { shown in
                        if !shown { dock.unpin() }
                        showsInspector = shown
                    })
            ) {
                Group {
                    if let trail = dock.visible {
                        FieldInspectorColumn(trail: trail, dock: dock)
                    } else {
                        Form {
                            propertySections(anchored: false)
                        }
                        .formStyle(.grouped)
                        .navigationLinkIndicatorVisibility(.hidden)
                        .accessibilityIdentifier("detail.\(descriptor.key.rawValue).properties")
                    }
                }
                .inspectorColumnWidth(min: 280, ideal: 340, max: 480)
            }
            .environment(dock)
            // Measured outside the inspector, so showing the column never changes the answer.
            .onGeometryChange(for: Bool.self) {
                $0.size.width >= Self.inspectorMinimumWidth
            } action: {
                wide = $0
            }
            .onChange(of: seatsColumn, initial: true) { _, _ in seatInspector() }
            .toolbar {
                if wide, hasProperties {
                    ToolbarItem {
                        Button {
                            if dock.visible != nil {
                                dock.unpin()
                                showsInspector = true
                            } else {
                                showsInspector.toggle()
                            }
                        } label: {
                            Label("Properties", icon: .inspector)
                        }
                        .help(usesInspector ? "Hide Properties" : "Show Properties")
                        .accessibilityIdentifier("detail.properties.toggle")
                    }
                }
            }
            .environment(\.detailInlineEdit, true)
            .environment(\.reportBatchStore, reportBatches)
            .task { reportBatches.onRecordStale = onChanged }
            .task(id: row.id) {
                async let timelineLoad: Void = loadTimelineIfDeclared()
                async let activityLoad: Void = loadActivity()
                async let traceLoad: Void = loadTrace(replacing: true)
                _ = await (timelineLoad, activityLoad, traceLoad)
            }
            .onChange(of: detailRefreshToken) { _, token in
                guard token > 0 else { return }
                Task {
                    async let activityReload: Void = loadActivity(replacing: false)
                    async let traceReload: Void = loadTrace(replacing: false)
                    _ = await (activityReload, traceReload)
                }
            }
    }

    /// The action bar under the hero (`ActionPlacement.actionBar`, at most four tiles).
    @ViewBuilder private var actionBar: some View {
        if let onAction {
            DetailActionBar(
                entity: descriptor.key, actions: placement.actionBar, busy: actionsBusy, perform: onAction
            )
            .detailCanvasRow()
        }
    }

    /// The declared state's lifecycle as a stepper, matching web's `RecordLifecycle`: the state
    /// field's options without stuck or closed ones (the current option always stays), drawn only
    /// when at least three steps remain. A finished record marks its current step done without
    /// advancing the active ring onto the next option.
    private var lifecycle: (steps: [String], current: Int, finished: Bool, failed: Bool)? {
        guard let spec = presentation.recordState, let field = descriptor.field(spec.field),
            let roster = field.optionRoster, let state = descriptor.recordState(in: row.raw)
        else { return nil }
        let steps = roster.filter {
            $0.value == state.option.value || ($0.stage != .stuck && $0.closed != true)
        }
        guard steps.count >= 3, let index = steps.firstIndex(where: { $0.value == state.option.value })
        else { return nil }
        return (steps.map(\.label), index, state.phase == .finished, state.option.stage == .stuck)
    }

    /// Hero, then the action bar (unless it follows the glance), then the lifecycle stepper.
    @ViewBuilder private var heroSections: some View {
        Section {
            EntityHeroView(
                descriptor: descriptor, row: row, showsNeeds: false, requestedID: requestedID,
                onAddPhoto: onAddPhoto
            ) { EmptyView() }
            .detailCanvasRow()
            actionBar
        }
        if let lifecycle {
            Section {
                LifecycleStepperView(
                    steps: lifecycle.steps, current: lifecycle.current,
                    finished: lifecycle.finished, failed: lifecycle.failed
                )
                .padding(.vertical, CubbyTokens.Space.xs)
                .accessibilityIdentifier("detail.\(descriptor.key.rawValue).lifecycle")
            }
            .sunroomRowOnPhone()
        }
    }

    /// The glance and the Needs you row.
    @ViewBuilder private var glanceSections: some View {
        if !presentation.summarySlots.isEmpty {
            Section { DetailGlanceGrid(descriptor: descriptor, row: row) }
                .sunroomRowOnPhone()
        }
        needsSection
    }

    @ViewBuilder private var needsSection: some View {
        if DetailNeedsRow.waits(descriptor: descriptor, row: row, quality: quality) {
            Section {
                DetailNeedsRow(descriptor: descriptor, row: row, quality: quality)
            }
            .sunroomRowOnPhone()
        }
    }

    private var record: some View {
        List {
            if checklist {
                TaskChecklistSections(
                    descriptor: descriptor, row: row, onAction: onAction, actionsBusy: actionsBusy)
                needsSection
            } else {
                heroSections
                glanceSections
            }
            bandSections.sunroomRowOnPhone()
        }
        #if os(iOS)
            .listStyle(.insetGrouped)
            .contentMargins(.top, 0, for: .scrollContent)
            .listSectionMargins(.top, 0)
        #else
            .listStyle(.inset)
        #endif
        .cubbyDetailDensity()
        .sunroomListCanvas()
        .frame(maxWidth: 900)
        .frame(maxWidth: .infinity, alignment: .top)
        .accessibilityIdentifier("detail.\(descriptor.key.rawValue)")
        .onChange(of: initialSectionID, initial: true) { _, id in
            if let id, [DetailBandID.trace, "operator", "provenance", "raw-record"].contains(id) {
                diagnosticsExpanded = true
            }
        }
        .modifier(
            DetailContentsNavigation(entries: contentsEntries(bands), initialSectionID: initialSectionID))
    }

    private var inventoryGallery: [PhotoAttachment] {
        guard descriptor.key == .inventory else { return [] }
        return DetailHeroMedia.gallery(descriptor: descriptor, row: row)
    }

    /// The lead, Properties, open standalone sections, Relations, Evidence, Provenance, Activity,
    /// the Operator inspector and the developer's raw record, in reading order.
    @ViewBuilder private var bandSections: some View {
        let bands = bands
        Group {
            if let lead = bands.lead {
                leadSection(lead).detailContentsAnchor(lead.id)
            }
            if checklist {
                moreDetails
            } else if !usesInspector {
                propertySections(anchored: true)
            }
            ForEach(bands.prose + bands.standalone) { section in
                declared(section).detailContentsAnchor(section.id)
            }
            if hasRelations(bands) {
                DetailRelationsSection(
                    descriptor: descriptor, row: row,
                    relations: bands.relations.compactMap { section in
                        relationSections.first { $0.id == section.id }
                    },
                    declaredTargets: Set(
                        relationSections.filter { !$0.isLoadedEmpty }.map(\.target.key)),
                    connected: connectedRecords
                )
                .detailContentsAnchor(DetailBandID.relations)
            }
            let photoGallery = inventoryGallery
            if !photoGallery.isEmpty {
                Section {
                    DetailPhotoGallery(
                        photos: DetailHeroMedia.summaryPhotos(
                            gallery: photoGallery, descriptor: descriptor, row: row),
                        gallery: photoGallery)
                } header: {
                    Text("Photos").detailContentsHeader()
                }
                .detailContentsAnchor(DetailBandID.photos)
            }
            if !visibleEvidence(bands).isEmpty {
                Section {
                    ForEach(visibleEvidence(bands)) { evidenceRow($0) }
                } header: {
                    Text("Evidence").detailContentsHeader()
                }
                .detailContentsAnchor(DetailBandID.evidence)
            }
            if shouldShowActivity {
                Section {
                    if let activityError {
                        InlineLoadFailure(message: activityError) { await loadActivity() }
                    } else if !activityLoaded {
                        LoadingIndicator(label: "Loading activity")
                    } else {
                        DetailActivitySection(
                            events: activityEvents, isLoadingMore: loadingOlderActivity,
                            hasMore: activityCursor != nil,
                            onLoadMore: { Task { await loadOlderActivity() } })
                    }
                } header: {
                    Text("Activity").detailContentsHeader()
                }
                .detailContentsAnchor(DetailBandID.activity)
            }
            Section {
                DisclosureGroup("How Cubby knows this", isExpanded: $diagnosticsExpanded) {
                    DetailQualityFoot(descriptor: descriptor, row: row, quality: quality)
                    DetailSystemGroup(descriptor: descriptor, row: row)
                }
            }
            .detailContentsAnchor("diagnostics")
            if diagnosticsExpanded {
                if shouldShowTrace {
                    DetailTraceSection(model: trace) {
                        await loadTrace(replacing: false)
                    }
                    .detailContentsAnchor(DetailBandID.trace)
                }
                if EntityProvenanceModel.applies(to: descriptor.key) {
                    EntityProvenanceSection(descriptor: descriptor, subject: subject)
                        .detailContentsAnchor("provenance")
                }
                if developerOverlays {
                    OperatorSectionView(entity: descriptor.key, row: row, onChanged: onChanged)
                        .detailContentsAnchor("operator")
                    DisclosureGroup("Raw record", isExpanded: $rawExpanded) {
                        RawRecordDisclosure(raw: row.raw)
                    }
                    .detailContentsAnchor("raw-record")
                }
            }
        }
    }

    // MARK: Lead

    /// The journal variant leads with its first declared relation as entry cards.
    @ViewBuilder
    private func leadSection(_ section: DetailSection) -> some View {
        if presentation.detailVariant == .journal, case .relation = section.kind,
            let journal = relationSections.first(where: { $0.id == section.id })
        {
            EntityJournalSectionView(model: journal)
        } else {
            declared(section)
        }
    }

    // MARK: Properties

    /// The declared `fields` sections as titled groups. In the record list each group is a
    /// Contents target; in the inspector's Form they are plain sections.
    @ViewBuilder
    private func propertySections(anchored: Bool) -> some View {
        ForEach(bands.properties) { section in
            if case .fields(let keys) = section.kind {
                fieldSection(section, keys: keys, placement: anchored ? .contents : .inspector)
            }
        }
    }

    private enum FieldSectionPlacement { case standalone, contents, inspector }

    @ViewBuilder
    private func fieldSection(
        _ section: DetailSection, keys: [String], placement: FieldSectionPlacement
    ) -> some View {
        let fields = FieldsSectionView(descriptor: descriptor, row: row, keys: keys)
        if fields.hasVisibleRows {
            let content = Group {
                fields
                sectionHandoffs(section)
            }
            let title = section.title ?? (placement == .standalone ? "" : "Details")
            switch placement {
            case .standalone:
                ContinuousDetailSection(title: title) { content }
            case .contents:
                ContinuousDetailSection(title: title) { content }
                    .detailContentsAnchor(section.id)
            case .inspector:
                Section(title) { content }
            }
        }
    }

    /// The checklist's remaining fields, closed: every declared `fields` key the checklist does
    /// not already draw, in declared order.
    @ViewBuilder private var moreDetails: some View {
        let fields = moreDetailsFields
        if fields.hasVisibleRows {
            Section {
                DisclosureGroup(isExpanded: $moreDetailsExpanded) {
                    fields
                } label: {
                    Text("More details").detailContentsHeader()
                }
                .accessibilityIdentifier("detail.\(descriptor.key.rawValue).moreDetails")
            }
            .detailContentsAnchor(Self.moreDetailsID)
        }
    }

    private var moreDetailsFields: FieldsSectionView {
        let keys = bands.properties.flatMap { section -> [String] in
            if case .fields(let keys) = section.kind { return keys }
            return []
        }.filter { !TaskChecklistSections.ownedKeys.contains($0) }
        return FieldsSectionView(descriptor: descriptor, row: row, keys: keys)
    }

    static let moreDetailsID = "properties"

    /// A record handoff declared for `section`: one inline web row in that section.
    @ViewBuilder private func sectionHandoffs(_ section: DetailSection) -> some View {
        if let onAction {
            ForEach(placement.sectionHandoffs[section.id] ?? []) { action in
                Button {
                    onAction(action)
                } label: {
                    HStack {
                        Label(action.label, icon: action.symbol)
                        Spacer(minLength: CubbyTokens.Space.sm)
                        Image(.open).foregroundStyle(.secondary).accessibilityHidden(
                            true)
                    }
                    .frame(minHeight: CubbyTokens.touchTarget)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Opens in your browser")
                .accessibilityIdentifier("detail.handoff.\(action.id)")
            }
        }
    }

    // MARK: Declared sections

    /// One declared section as its own open section: the lead, prose, and standalone sections.
    @ViewBuilder
    private func declared(_ section: DetailSection) -> some View {
        switch section.kind {
        case .fields(let keys):
            fieldSection(section, keys: keys, placement: .standalone)
        case .relation:
            if let model = relationSections.first(where: { $0.id == section.id }) {
                RelationSectionView(model: model, row: row)
            }
        case .timeline:
            if !timelineIsEmpty {
                ContinuousDetailSection(title: section.title ?? "Timeline") { timelineRows }
            }
        case .slot:
            if let view = DetailSlotRegistry.view(slot: section.id, row: row) {
                if let field = section.explanationField.flatMap(descriptor.field) {
                    ExplainedDetailSection {
                        view
                    } header: { empty in
                        FieldExplanationLabel(
                            field: field, subject: subject, labelOverride: section.title, emptyLabel: empty)
                    }
                } else if section.title == nil, section.group == .standalone,
                    NativePresentationCoverage.detailSlot(section.id) == .implemented
                {
                    view
                } else {
                    ContinuousDetailSection(title: section.title ?? "") { view }
                }
            }
        }
    }

    @ViewBuilder private var timelineRows: some View {
        if let timelineError {
            InlineLoadFailure(message: timelineError) { await loadTimelineIfDeclared() }
        } else if let timeline {
            EntityTimelineView(timeline: timeline)
        } else {
            LoadingIndicator(label: "Loading timeline")
        }
    }

    private var timelineIsEmpty: Bool {
        guard let timeline else { return false }
        return timeline.groups.isEmpty && (timeline.rows ?? []).isEmpty && timelineError == nil
    }

    // MARK: Relations and Evidence

    private func hasRelations(_ bands: DetailBands) -> Bool {
        !bands.relations.isEmpty || connectedRecords != nil || descriptor.hasRelatedness
    }

    private func visibleEvidence(_ bands: DetailBands) -> [DetailSection] {
        bands.evidence.filter { !isKnownEmpty($0) }
    }

    /// One Evidence row: the section's title, closed until opened. A web handoff is already one
    /// row, so it draws in place rather than behind a disclosure.
    @ViewBuilder
    private func evidenceRow(_ section: DetailSection) -> some View {
        switch section.kind {
        case .slot:
            if let view = DetailSlotRegistry.view(slot: section.id, row: row) {
                if NativePresentationCoverage.detailSlot(section.id) == .implemented {
                    DisclosureGroup(isExpanded: evidenceBinding(section.id)) {
                        view
                    } label: {
                        if let field = section.explanationField.flatMap(descriptor.field) {
                            // The click belongs to the disclosure; Explain stays in its menu.
                            FieldExplanationLabel(
                                field: field, subject: subject, labelOverride: section.title,
                                opensOnClick: false)
                        } else {
                            Text(section.title ?? section.id)
                        }
                    }
                    .accessibilityIdentifier("detail.evidence.\(section.id)")
                } else {
                    view
                }
            }
        case .timeline:
            DisclosureGroup(section.title ?? "Timeline", isExpanded: evidenceBinding(section.id)) {
                timelineRows
            }
            .accessibilityIdentifier("detail.evidence.\(section.id)")
        case .fields, .relation:
            EmptyView()
        }
    }

    private func evidenceBinding(_ id: String) -> Binding<Bool> {
        Binding(
            get: { openEvidence.contains(id) },
            set: { open in
                if open { openEvidence.insert(id) } else { openEvidence.remove(id) }
            })
    }

    // MARK: Contents

    /// The outline lists the record in reading order. Properties in the inspector has no scroll
    /// target in the record list, so its groups are listed only while they sit in the list.
    private func contentsEntries(_ bands: DetailBands) -> [DetailContentsEntry] {
        func entry(_ section: DetailSection, _ group: String) -> DetailContentsEntry? {
            let fallbackTitle = section.id == "product.product-group" ? "Sizes" : section.id
            guard !isKnownEmpty(section) else { return nil }
            return DetailContentsEntry(
                id: section.id, title: section.title ?? fallbackTitle, group: group)
        }
        var entries: [DetailContentsEntry] = []
        if checklist, onAction != nil || !(row.raw["blockedByIds"]?.arrayValue ?? []).isEmpty {
            entries.append(.init(id: "dependencies", title: "Prerequisites", group: "Record"))
        }
        if let lead = bands.lead, let item = entry(lead, "Record") { entries.append(item) }
        if checklist {
            if moreDetailsFields.hasVisibleRows {
                entries.append(.init(id: Self.moreDetailsID, title: "More details", group: "Properties"))
            }
        } else if !usesInspector {
            entries += bands.properties.compactMap { entry($0, "Properties") }
        }
        entries += (bands.prose + bands.standalone).compactMap { entry($0, "Record") }
        if hasRelations(bands) {
            entries.append(.init(id: DetailBandID.relations, title: "Relations", group: "Record"))
        }
        if !inventoryGallery.isEmpty {
            entries.append(.init(id: DetailBandID.photos, title: "Photos", group: "Record"))
        }
        if !visibleEvidence(bands).isEmpty {
            entries.append(.init(id: DetailBandID.evidence, title: "Evidence", group: "Record"))
        }
        entries.append(.init(id: "diagnostics", title: "How Cubby knows this", group: "Record"))
        if diagnosticsExpanded && shouldShowTrace {
            entries.append(.init(id: DetailBandID.trace, title: "Trace", group: "Record"))
        }
        if shouldShowActivity {
            entries.append(.init(id: DetailBandID.activity, title: "Activity", group: "Record"))
        }
        if diagnosticsExpanded && developerOverlays {
            entries.append(.init(id: "raw-record", title: "Raw record", group: "Provenance"))
        }
        return entries
    }

    // MARK: Loads

    private func loadTimelineIfDeclared() async {
        let declares = presentation.detailSections.contains {
            if case .timeline = $0.kind { return true }
            return false
        }
        guard declares, descriptor.key.nativeActions.contains(.timeline) else { return }
        timelineError = nil
        do {
            timeline = try await appModel.client.timeline(
                descriptor, filters: EntityFilterState(["ids": [row.id]]))
        } catch  where error.isCancellation {
        } catch {
            timelineError = error.userMessage
            Diagnostics.report(error, context: "detail.timeline")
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

    private func loadActivity(replacing: Bool = true) async {
        guard !presentation.activityRelations.isEmpty else { return }
        if replacing {
            activityError = nil
            activityLoaded = false
        }
        do {
            let output = try await appModel.client.detailActivity(
                .init(
                    source: EntityGraphRootInput(entityKind: descriptor.key, entityId: row.id), limit: 30))
            activityEvents = output.items
            activityCursor = output.nextCursor
            activityLoaded = true
            activityError = nil
        } catch  where error.isCancellation {
        } catch {
            activityError = error.userMessage
        }
    }

    private func loadOlderActivity() async {
        guard let cursor = activityCursor, !loadingOlderActivity else { return }
        loadingOlderActivity = true
        defer { loadingOlderActivity = false }
        do {
            let output = try await appModel.client.detailActivity(
                .init(
                    source: EntityGraphRootInput(entityKind: descriptor.key, entityId: row.id),
                    limit: 30, cursor: cursor))
            activityEvents.append(contentsOf: output.items)
            activityCursor = output.nextCursor
        } catch  where error.isCancellation {
        } catch {
            activityError = error.userMessage
        }
    }
}

/// Tracks whether the Full Record sidecars (`connectedRecords` and `quality`) match the latest
/// loaded row. Summary lens skips fetching them; switching into Full Record loads them on demand
/// (or refreshes them if a refresh ran while Summary was active).
struct FullRecordSidecarState: Equatable {
    enum Action: Equatable {
        case loadInitial
        case refresh
    }

    private(set) var loadedRowID: String?
    private(set) var needsRefresh = false

    func action(for rowID: String, showsFullRecord: Bool) -> Action? {
        guard showsFullRecord else { return nil }
        if loadedRowID != rowID { return .loadInitial }
        if needsRefresh { return .refresh }
        return nil
    }

    mutating func markStaleIfLoaded() {
        if loadedRowID != nil {
            needsRefresh = true
        }
    }

    mutating func markLoaded(rowID: String) {
        loadedRowID = rowID
        needsRefresh = false
    }
}

/// Structured concurrency helpers for `EntityDetailView` and `EntityDetailContent`.
enum EntityDetailConcurrency {
    /// Loads or refreshes `connectedRecords` and `quality` in one parallel wave.
    static func loadFullRecordSidecars(
        connectedRecords: ConnectedRecordsPreviewModel?,
        quality: DetailQualityModel?,
        row: EntityRow,
        refreshing: Bool
    ) async {
        await withDiscardingTaskGroup { group in
            if let connectedRecords {
                group.addTask {
                    if refreshing {
                        await connectedRecords.refresh()
                    } else {
                        await connectedRecords.loadInitial()
                    }
                }
            }
            if let quality {
                group.addTask {
                    await quality.load(row: row)
                }
            }
        }
    }

    /// Refreshes all declared relation sections and (when Full Record is active) connection
    /// evidence, connected records, and quality checks concurrently.
    static func refreshSecondary(
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        quality: DetailQualityModel?,
        row: EntityRow?,
        includeConnectionEvidence: Bool
    ) async {
        await withDiscardingTaskGroup { group in
            for section in relationSections {
                group.addTask {
                    await section.list.refresh()
                    if includeConnectionEvidence {
                        await section.loadConnectionEvidence()
                    }
                }
            }
            if let connectedRecords {
                group.addTask {
                    await connectedRecords.refresh()
                }
            }
            if let quality, let row {
                group.addTask {
                    await quality.load(row: row)
                }
            }
        }
    }
}

/// The band ids shared with web's record page, so one deep link names the same place on both.
enum DetailBandID {
    static let relations = "relations"
    static let photos = "images"
    static let evidence = "evidence"
    static let trace = "trace"
    static let activity = "activity"
}

/// Developer overlays: shortcode plus fetched-at/age. No `uuid` field — the generic
/// entity API never exposes the underlying uuid, only the public shortcode (`row.id`).
private struct EntityDetailDiagnostics: Encodable {
    let shortcode: String
    let fetchedAt: Date?

    var caption: String {
        guard let fetchedAt else { return shortcode }
        let age = Date().timeIntervalSince(fetchedAt)
        return "\(shortcode) · fetched \(Self.ageFormatter.string(from: age) ?? "0s") ago"
    }

    private static let ageFormatter: DateComponentsFormatter = {
        let formatter = DateComponentsFormatter()
        formatter.allowedUnits = [.hour, .minute, .second]
        formatter.unitsStyle = .abbreviated
        formatter.maximumUnitCount = 1
        return formatter
    }()
}

extension EnvironmentValues {
    /// Bumped by a record detail's pull-to-refresh. Cells that load on their
    /// own task watch it; a mutation still uses `reloadsForEntityChanges`.
    @Entry var detailRefreshToken = 0
}

extension View {
    /// A hero or action-bar row drawn straight on the canvas. iPhone and iPad drop the row's
    /// horizontal inset so the title, status strip and tiles share the edge of the sheets below
    /// instead of floating a second gutter inside the grouped List's own margin.
    func detailCanvasRow() -> some View {
        self
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            #if os(iOS)
                .listRowInsets(
                    EdgeInsets(
                        top: CubbyTokens.Space.xs, leading: 0, bottom: CubbyTokens.Space.xs, trailing: 0))
            #endif
    }
}
