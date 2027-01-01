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
    @State private var pageLoads: RecordPageLoadStore?
    @State private var attachingPhotos: PhotoPickerRequest?
    private struct EditorRequest: Identifiable {
        let id = UUID()
        var field: String? = nil
    }
    @State private var editing: EditorRequest?
    @State private var actions: RecordActionPresenter?
    @State private var quickField: InlineEditSession?
    @State private var showingRunEvidence = false
    /// Pull-to-refresh. Summary record cells and activity load on their own
    /// tasks, so a pull has to change something they watch.
    @State private var detailRefreshToken = 0
    /// When `detailRefreshToken` was bumped by an entity mutation, carries its revision so the
    /// shared report batch refreshes at most once across the page and all mounted report slots.
    @State private var detailRefreshMutationRevision: Int?
    /// The record identity bound to this detail task.
    /// The record `setup` finished for; a re-appearance skips the side loads.
    @State private var setUpID: String?
    @State private var catchUpBaselineID: String?
    @State private var entityChangeCatchUp = ScreenCatchUp()
    @State private var sidecarLoadState = FullRecordSidecarState()
    @State private var pageMenu = RecordPageMenu()
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var widthClass
        @State private var showingConnections = false
    #endif

    private var descriptor: EntityDescriptor { EntityCatalog[key] }

    private func canEdit(_ row: EntityRow) -> Bool {
        guard appModel.phase == .signedIn, key.nativeActions.contains(.update), row.allowsOrdinaryEdit
        else { return false }
        return row.nativePresentation?.updateFields.map { fields in
            fields.compactMap(descriptor.field).contains { $0.inUpdate && $0.controlKind != nil }
        } ?? true
    }

    package init(key: EntityKey, id: String) {
        self.key = key
        self.id = id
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
            .reloadsForEntityChanges(
                of: [key],
                catchUp: entityChangeCatchUp,
                ready: model?.phase == .loaded && setUpID == id
            ) {
                await refresh(mutationRevision: appModel.entityMutationRevision)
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
            .environment(\.detailRefreshMutationRevision, detailRefreshMutationRevision)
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
                    RunEvidenceView(
                        runID: model?.row?.id ?? id,
                        context: model?.row?.title,
                        section: RunEvidenceView.section(for: model?.row))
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
    }

    private var compactPhone: Bool {
        #if os(iOS)
            widthClass == .compact
        #else
            false
        #endif
    }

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
            if canEdit(row) {
                ToolbarItem(placement: .primaryAction) {
                    Button("Edit") { editing = EditorRequest() }
                        .accessibilityIdentifier("detail.\(key.rawValue).edit")
                }
            }
            #if os(iOS)
                // A compact screen has no floating Capture button: the camera is one tap here and
                // Share stays in More. Regular widths keep Share beside More.
                if compactPhone && key.acceptsImageAttach {
                    ToolbarItem {
                        Button {
                            addPhoto(row)
                        } label: {
                            Label("Add photo", icon: .camera)
                        }
                        .accessibilityIdentifier("detail.\(key.rawValue).camera")
                    }
                } else if !compactPhone {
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
        let shareGroup = groups.firstIndex { $0.contains { $0.kind == .copyLink } }
        ForEach(groups.stableKeyed { $0.map(\.id).joined(separator: ",") }) { entry in
            let index = entry.position
            let group = entry.value
            let isShare = index == shareGroup
            if isShare, createGroup == nil {
                Section { createItems(row: row) }
            }
            // Above the generic actions, where a phone shows them without scrolling the menu.
            if isShare { RecordPageMenuItems(menu: pageMenu) }
            Section {
                ForEach(group) { action in moreItem(action, row: row) }
                if index == createGroup { createItems(row: row) }
                if isShare {
                    Button {
                        Clipboard.copy(row.id)
                    } label: {
                        Label("Copy shortcode", icon: .copy)
                    }
                }
                if group.contains(where: { $0.kind == .openOnWeb }) {
                    if let mailCoverage = VendorMailCoverageHandoff.target(for: key, rowID: row.id) {
                        OpenOnWebButton(target: mailCoverage, label: "Mail coverage")
                            .accessibilityIdentifier("detail.\(key.rawValue).mailCoverage")
                    }
                    ForEach(
                        NativePresentationCoverage.recordHandoffs(descriptor, row: row),
                        id: \.label
                    ) { handoff in
                        OpenOnWebButton(target: handoff.target(key: key, id: row.id), label: handoff.label)
                    }
                }
            }
        }
        if shareGroup == nil { RecordPageMenuItems(menu: pageMenu) }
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

    /// Run evidence and Connections: beside Add photo in More. Record-page Add items live in
    /// `RecordPageMenuItems`.
    @ViewBuilder private func createItems(row: EntityRow) -> some View {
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

    @ViewBuilder
    private var content: some View {
        if let model, let row = model.row {
            VStack(spacing: 0) {
                if let error = model.refreshError {
                    InlineLoadFailure(message: error) { await model.refresh(id: row.id) }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(CubbyTokens.Space.md)
                }
                let matchingRelations =
                    relationSections.first?.recordID == row.id ? relationSections : []
                let matchingConnected =
                    connectedRecords?.source.id == row.id ? connectedRecords : nil
                let matchingQuality = quality?.subject.id == row.id ? quality : nil
                let matchingLoads = pageLoads?.recordID == row.id ? pageLoads : nil
                RecordPageContent(
                    descriptor: descriptor,
                    row: row,
                    relationSections: matchingRelations,
                    connectedRecords: matchingConnected,
                    quality: matchingQuality,
                    onChanged: { Task { await refresh() } },
                    onAction: perform,
                    actionsBusy: actions?.isBusy ?? false,
                    onAddPhoto: key.acceptsImageAttach ? { addPhoto(row) } : nil,
                    onEdit: canEdit(row) ? { editing = EditorRequest() } : nil,
                    onOpenConnections: { openConnections(row: row) },
                    menu: pageMenu,
                    preloadedLoads: matchingLoads
                )
                // The page's loads and open tab belong to one record.
                .id(row.id)
            }
        } else if let model {
            switch model.phase {
            case .idle, .loading:
                LoadingIndicator.screen(label: "Loading \(descriptor.singular)")
            case .unavailable(let message):
                missingRecord(message, icon: entitySymbol(for: key))
            case .failed(let message):
                LoadFailureView(title: descriptor.singular, message: message) {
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
        if model == nil {
            model = GenericEntityDetailModel(
                descriptor: descriptor, client: appModel.client, nativePresentation: true)
        }
        if actions == nil { actions = RecordActionPresenter(entity: key) }
        guard let model else { return }
        prepareRowIndependentSidecars(for: id)
        guard let pageLoads else { return }
        // Record the entity revision observed right before the initial read begins for `id`,
        // preserving it across interrupted setup attempts for the same record so remote changes
        // arriving after `model` already loaded `id` stay unacknowledged until catch-up runs.
        if catchUpBaselineID != id || entityChangeCatchUp.writes == nil {
            entityChangeCatchUp.writes = ([key], appModel.entityRevision(of: [key]))
            catchUpBaselineID = id
        }
        let row = await EntityDetailConcurrency.loadInitialWave(
            id: id,
            model: model,
            client: appModel.client,
            relationSections: relationSections,
            connectedRecords: connectedRecords,
            pageLoads: pageLoads,
            currentMutationRevision: { [appModel] in appModel.entityMutationRevision }
        )
        guard let row, !Task.isCancelled else { return }
        let survivorID = row.id
        if survivorID != id {
            // Merged alias redirected to another shortcode: rebuild for the survivor so
            // `RecordPageContent` and `.task(id: model?.row?.id)` load it cleanly once.
            sidecarLoadState = FullRecordSidecarState()
            prepareRowIndependentSidecars(for: survivorID)
        }
        if !Task.isCancelled { setUpID = id }
    }

    /// Instantiates the row-independent sidecar models (`relationSections`, `connectedRecords`,
    /// `quality`, `pageLoads`) for `recordID` without waiting for `entity.detail`.
    private func prepareRowIndependentSidecars(for recordID: String) {
        if relationSections.isEmpty || relationSections.first?.recordID != recordID {
            relationSections = RelationSectionModel.pageSections(
                of: descriptor, recordID: recordID, client: appModel.client)
        }
        ensureFullRecordSidecars(for: recordID)
        if pageLoads?.recordID != recordID {
            let store = RecordPageLoadStore(descriptor: descriptor, recordID: recordID)
            store.attach(client: appModel.client) { [appModel] in appModel.entityMutationRevision }
            pageLoads = store
        }
    }

    /// Instantiates the Full Record sidecar models without issuing network reads.
    private func ensureFullRecordSidecars(for survivorID: String) {
        if connectedRecords?.source.id != survivorID, !descriptor.presentation.connectedViews.isEmpty {
            connectedRecords = ConnectedRecordsPreviewModel(
                source: EntityRef(entity: key, id: survivorID),
                client: appModel.client,
                allowedDirectRelations: descriptor.nativeConnectedDirectRelations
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
        guard sidecarLoadState.needsInitialLoad(for: row.id) else { return }
        await EntityDetailConcurrency.loadFullRecordSidecars(
            connectedRecords: connectedRecords,
            quality: quality,
            row: row,
            refreshing: false
        )
        if !Task.isCancelled, connectedRecords?.error == nil, quality?.error == nil {
            sidecarLoadState.markLoaded(rowID: row.id)
        }
    }

    /// Pull-to-refresh is a `@Sendable` closure, so the token bump stays on the
    /// main actor beside the reload.
    private func pullToRefresh() async {
        await refresh()
    }

    private func refresh(mutationRevision: Int? = nil) async {
        guard let model else { return }
        let survivorID = model.row?.id ?? id
        await model.refresh(id: survivorID)
        let row = model.row
        if let row {
            ensureFullRecordSidecars(for: row.id)
        }
        // The record page rereads everything it declares, its tables included.
        detailRefreshMutationRevision = mutationRevision
        detailRefreshToken += 1
        await EntityDetailConcurrency.refreshSecondary(
            connectedRecords: connectedRecords,
            quality: quality,
            row: row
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
            if canEdit(row) { editing = EditorRequest() }
        case .quickField(let fieldKey):
            guard canEdit(row), row.allowsOrdinaryEdit(of: fieldKey) else { return }
            // A field native cannot edit in place still opens the whole-record editor.
            guard let field = descriptor.field(fieldKey), field.editsInline(on: key),
                field.applicabilityRefusal(in: row.raw) == nil
            else {
                if canEdit(row) {
                    editing = EditorRequest(field: key == .task && compactPhone ? fieldKey : nil)
                }
                return
            }
            quickField = InlineEditSession(
                field: field, row: row, descriptor: descriptor, appModel: appModel)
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
        guard key.acceptsImageAttach, model?.row?.id == row.id else { return }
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
            edit: canEdit(row) ? { editing = EditorRequest() } : nil,
            delete: placed.first { $0.id == "delete" },
            actions: placed.filter { action in
                guard action.id != "delete", case .plan = action.kind else { return false }
                return true
            },
            perform: perform)
    }
}

/// Tracks which row's Full Record sidecars (`connectedRecords` and `quality`) have been loaded.
struct FullRecordSidecarState: Equatable {
    private(set) var loadedRowID: String?

    func needsInitialLoad(for rowID: String) -> Bool {
        loadedRowID != rowID
    }

    mutating func markLoaded(rowID: String) {
        loadedRowID = rowID
    }
}

/// Structured concurrency helpers for `EntityDetailView`.
enum EntityDetailConcurrency {
    /// Preloads all row-independent sidecars (`connectedRecords`, relation tables, secondary page
    /// reads, eager report batch, and closed-evidence report batch) concurrently.
    static func preloadRowIndependentSidecars(
        client: CubbyClient,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        pageLoads: RecordPageLoadStore,
        currentMutationRevision: (@MainActor () -> Int)? = nil
    ) async {
        await withDiscardingTaskGroup { group in
            if let connectedRecords {
                group.addTask { await connectedRecords.loadInitial() }
            }
            group.addTask {
                await pageLoads.preload(
                    client: client,
                    relationSections: relationSections,
                    currentMutationRevision: currentMutationRevision)
            }
        }
    }

    /// Runs `model.loadInitial(id:)` concurrently with row-independent sidecars in one wave so
    /// slow detail screens skip the 2-wave waterfall. Cancels speculative preloads immediately if
    /// `entity.detail` fails, is cancelled, or resolves to a merged survivor (`row.id != id`).
    @discardableResult
    static func loadInitialWave(
        id: String,
        model: GenericEntityDetailModel,
        client: CubbyClient,
        relationSections: [RelationSectionModel],
        connectedRecords: ConnectedRecordsPreviewModel?,
        pageLoads: RecordPageLoadStore,
        currentMutationRevision: (@MainActor () -> Int)? = nil
    ) async -> EntityRow? {
        let preload = Task { @MainActor in
            await preloadRowIndependentSidecars(
                client: client,
                relationSections: relationSections,
                connectedRecords: connectedRecords,
                pageLoads: pageLoads,
                currentMutationRevision: currentMutationRevision)
        }
        return await withTaskCancellationHandler {
            await model.loadInitial(id: id)
            guard !Task.isCancelled, let row = model.row else {
                preload.cancel()
                _ = await preload.value
                return nil
            }
            if row.id != id {
                preload.cancel()
                _ = await preload.value
                return row
            }
            await preload.value
            return row
        } onCancel: {
            preload.cancel()
        }
    }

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

    /// Refreshes connected records and quality checks concurrently.
    static func refreshSecondary(
        connectedRecords: ConnectedRecordsPreviewModel?,
        quality: DetailQualityModel?,
        row: EntityRow?
    ) async {
        await withDiscardingTaskGroup { group in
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
    /// Optional `entityMutationRevision` associated with the latest `detailRefreshToken` bump,
    /// nil for explicit pull-to-refresh or manual reload.
    @Entry var detailRefreshMutationRevision: Int?
}
