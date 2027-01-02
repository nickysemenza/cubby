import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import CubbyRecordWorkflows
import Photos
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// Cubby's own photo picker over the whole library, used everywhere a photo is chosen: the
/// Photos tab (`.library`), attaching to one record (`.attach`) and handing photos back to a
/// caller that writes nothing yet (`.selectOnly`). In attach mode the grid shows possible matches,
/// and the selection check looks for exact evidence before staging anything.
package struct CubbyPhotoPicker: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.developerOverlays) private var developerOverlays
    @Environment(\.displayScale) private var displayScale
    @Environment(\.photoPickerPresentedAsSheet) private var presentedAsSheet
    @State private var model: PhotoPickerModel
    @State private var session = UUID()
    @State private var ownsLibrarySession = false
    @State private var analysisReady = false
    @State private var width: CGFloat = 0
    @State private var mealCard: PhotoMealCard?
    @State private var preview: PhotoPreviewTarget?
    @State private var inspecting: PhotoPreviewTarget?
    @State private var assignBatch: PhotoSelectionBatch?
    @State private var pendingRun: PhotoImportRunBatch?
    @State private var runBatch: PhotoImportRunBatch?
    @State private var decision: PhotoAttachDecision?
    @State private var attachReview: PhotoAttachReview?
    @State private var showsSystemPhotos = false
    @State private var systemPhotos: [PhotosPickerItem] = []
    @State private var replacement: PhotoAttachReplacement?
    @State private var showsCamera = false
    @State private var showsCameraDenied = false
    @State private var showsFiles = false
    @State private var cameraPreparation = CameraPhotoPreparation()
    @AppStorage("photos.dimInCubby") private var dimsInCubby = true
    @AppStorage("photos.gridColumns") private var gridColumns = 5

    package init(mode: PhotoPickerMode) {
        _model = State(initialValue: PhotoPickerModel(mode: mode))
    }

    private var library: PhotoLibraryStore { appModel.photoLibrary }
    private var matches: PhotoMatchStore { appModel.photoMatches }
    private var analysisStore: PhotoAnalysisStore? { analysisReady ? appModel.photoAnalysisStore : nil }

    package var body: some View {
        content
            .safeAreaInset(edge: .top, spacing: 0) {
                if let error = model.categoryError {
                    InlineLoadFailure(message: error, isRetrying: false) {
                        model.refreshCategory(
                            analysisStore: analysisStore, library: library, matches: matches)
                    }
                }
                if let message = model.message,
                    !library.hasFullAccess || model.mode.commitsOnTap || model.selection.isEmpty
                        || cameraPreparation.pendingData != nil
                {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
                            Image(.warning)
                                .foregroundStyle(CubbyTokens.warningInk)
                                .accessibilityHidden(true)
                            Text(message)
                                .font(.callout)
                                .foregroundStyle(CubbyTokens.foreground)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Button {
                                model.message = nil
                                cameraPreparation.pendingData = nil
                            } label: {
                                Image(.close)
                                    .frame(
                                        minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget
                                    )
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.borderless)
                            .accessibilityLabel("Dismiss message")
                        }
                        if let data = cameraPreparation.pendingData {
                            Button {
                                receiveCamera(data)
                            } label: {
                                Text("Retry camera photo")
                                    .frame(minHeight: CubbyTokens.hitTarget)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.bordered)
                            .disabled(model.isPreparing)
                        }
                    }
                    .padding(CubbyTokens.Space.md)
                    .background(
                        CubbyTokens.warningSurface,
                        in: .rect(cornerRadius: CubbyTokens.Radius.sheet)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                            .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                    )
                    .padding(.horizontal, CubbyTokens.Space.md)
                    .padding(.top, CubbyTokens.Space.xs)
                }
            }
            .navigationTitle(title)
            #if os(iOS)
                .navigationBarTitleDisplayMode(model.mode.isLibrary ? .large : .inline)
            #endif
            .toolbarTitleMenu { if library.hasFullAccess { sourceMenu } }
            .toolbar { toolbar }
            #if os(iOS)
                .safeAreaBar(edge: .bottom) { dock }
            #else
                .safeAreaInset(edge: .bottom) { dock }
            #endif
            .cubbyScreen()
            .task { await start() }
            .onDisappear {
                // A record attach still resolving its destination must not hand off after the
                // picker is gone.
                model.cancelPreparation()
                cameraPreparation.pendingData = nil
                if ownsLibrarySession { library.deactivate(session) }
                ownsLibrarySession = false
                model.actions.stop()
                model.shelf.stop()
                decision?.tasks.cancel()
                decision?.manifest.cancelEagerStaging()
                if model.mode.isLibrary { appModel.photoClassificationSweep?.setActive(false) }
            }
            .onChange(of: scenePhase) { _, phase in sceneChanged(phase) }
            .onChange(of: gridPixelSize) { _, size in model.actions.pixelSize = size }
            .onChange(of: decision) { old, _ in
                old?.tasks.cancel()
                old?.manifest.cancelEagerStaging()
            }
            .navigationDestination(item: $decision) { decision in decisionScreen(decision) }
            .modifier(presentations)
            .photosPicker(
                isPresented: $showsSystemPhotos, selection: $systemPhotos,
                maxSelectionCount: model.mode.limit, selectionBehavior: .ordered,
                matching: .images, preferredItemEncoding: .current, photoLibrary: .shared()
            )
            .onChange(of: systemPhotos) { _, chosen in
                guard !chosen.isEmpty else { return }
                systemPhotos = []
                receiveSystemPhotos(chosen)
            }
            .alert(
                "Check existing photos",
                isPresented: Binding(get: { attachReview != nil }, set: { if !$0 { attachReview = nil } }),
                presenting: attachReview
            ) { review in
                if !review.items.isEmpty {
                    Button(review.skipsPhotos ? "Add Remaining Photos" : "Continue") {
                        model.removeFromSelection(review.skippedIDs)
                        model.run(context: "photos.picker.attach") {
                            await attach(review.items, target: review.target, title: review.title)
                        }
                    }
                    Button("Cancel", role: .cancel) {}
                } else {
                    Button("OK", role: .cancel) { model.removeFromSelection(review.skippedIDs) }
                }
            } message: { review in
                Text(review.message)
            }
            .confirmationDialog(
                "Replace the existing image?",
                isPresented: Binding(get: { replacement != nil }, set: { if !$0 { replacement = nil } }),
                titleVisibility: .visible, presenting: replacement
            ) { confirmation in
                Button("Replace", role: .destructive) {
                    confirmation.manifest.moveSelected(
                        to: confirmation.option, row: confirmation.row, replace: true)
                    commitAttach(
                        confirmation.manifest, target: confirmation.target, title: confirmation.title)
                }
                Button("Cancel", role: .cancel) {}
            } message: { confirmation in
                Text("\(confirmation.row.title) already has an image. This photo replaces it.")
            }
    }

    private var title: String {
        switch model.mode {
        case .library: "Photos"
        case .attach(_, let title, _, _, _): "Add to \(title)"
        case .selectOnly(_, let limit, _): limit == 1 ? "Choose Photo" : "Choose Photos"
        }
    }

    // MARK: Content

    @ViewBuilder private var content: some View {
        if library.hasFullAccess {
            grid
        } else {
            PhotoAccessEmptyState(
                onTakePhoto: PhotoCameraAccess.isAvailable ? { openCamera() } : nil,
                onChooseFiles: { showsFiles = true },
                onChoosePhotos: model.mode.isLibrary ? nil : { showsSystemPhotos = true })
        }
    }

    private var grid: some View {
        let columns = columnCount
        let pixelSize = gridPixelSize
        let selection = model.selection
        let numbers = Dictionary(
            selection.enumerated().map { ($1, $0 + 1) }, uniquingKeysWith: { first, _ in first })
        let target = model.mode.attachTarget?.shortcode
        let uploading = appModel.photoCommits.uploadingPhotoIDs
        return ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if !model.suggestedItems.isEmpty, let title = model.mode.targetTitle {
                        PhotoSuggestedStrip(
                            title: title, items: model.suggestedItems, library: library, matches: matches,
                            selectionNumbers: numbers, dimsInCubby: dimsInCubby, targetShortcode: target,
                            uploading: uploading, developerOverlays: developerOverlays)
                    }
                    PhotoPickerGrid(
                        snapshot: model.grid.snapshot, revision: model.grid.gridRevision, columns: columns,
                        pixelSize: pixelSize, selectionNumbers: numbers, dimsInCubby: dimsInCubby,
                        targetShortcode: target, uploading: uploading, developerOverlays: developerOverlays,
                        library: library, matches: matches, shelf: model.shelf,
                        shelfMonths: model.shelfMonths, width: width
                    )
                    .equatable()
                }
            }
            .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { width = $0 }
            .refreshControl {
                // SwiftUI cancels a pull-to-refresh when the grid redraws, and a cancelled library
                // refresh leaves the photo index empty.
                await Task { await refreshMatching() }.value
            }
            .overlay { PhotoEmptyGridOverlay(library: library, grid: model.grid) }
            .onAppear {
                if let id = library.scrollID, model.mode.isLibrary { proxy.scrollTo(id, anchor: .center) }
            }
        }
        .environment(\.photoGridActions, model.actions)
        .background {
            PhotoGridFeed(
                model: model, library: library, matches: matches, analysisStore: analysisStore,
                drivesLibraryWork: model.mode.isLibrary)
        }
        .safeAreaInset(edge: .top, spacing: 0) { PhotoIndexErrorStrip() }
        .disabled(model.isPreparing && model.mode.commitsOnTap)
    }

    /// The member's grid size is a floor: wide windows add columns so tiles stay near the size
    /// they are on a phone.
    private var columnCount: Int {
        let base = [3, 5, 7].contains(gridColumns) ? gridColumns : 5
        guard width > 0 else { return base }
        let gutter = PhotoPickerGrid.gutter
        let baseTile = (390 - CGFloat(base - 1) * gutter) / CGFloat(base)
        return max(base, Int((width + gutter) / (baseTile + gutter)))
    }

    private var gridPixelSize: Int {
        let columns = columnCount
        let gutter = PhotoPickerGrid.gutter
        let measured = width > 0 ? width : 390
        let tile = (measured - CGFloat(columns - 1) * gutter) / CGFloat(columns)
        return max(64, Int((tile * displayScale).rounded(.up)))
    }

    // MARK: Toolbar

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        if !model.mode.isLibrary || presentedAsSheet {
            ToolbarItem(placement: .cancellationAction) {
                Button(model.mode.isLibrary ? "Done" : "Cancel") {
                    model.cancelPreparation()
                    dismiss()
                }
                .accessibilityIdentifier("photos.picker.cancel")
            }
        }
        if library.hasFullAccess && showsStatusRing {
            ToolbarItem(placement: .primaryAction) { PhotoLibraryStatusRing() }
        }
        #if os(iOS)
            if PhotoCameraAccess.isAvailable {
                ToolbarItem(placement: .primaryAction) {
                    Button("Take Photo", systemImage: CubbyIcon.camera.systemName) { openCamera() }
                        .accessibilityIdentifier("photos.picker.camera")
                }
            }
        #else
            ToolbarItem(placement: .primaryAction) {
                Button("Choose Files", systemImage: CubbyIcon.fileImport.systemName) { showsFiles = true }
                    .accessibilityIdentifier("photos.picker.files")
            }
        #endif
        if library.hasFullAccess {
            ToolbarItem(placement: .primaryAction) { optionsMenu }
        }
    }

    private var showsStatusRing: Bool {
        PhotoLibraryStatus.showsRingLive(appModel) || developerOverlays
            || (model.mode.isLibrary && appModel.participation.answeredAt == nil)
    }

    @ViewBuilder private var sourceMenu: some View {
        let selected = Binding(
            get: { library.source },
            set: { source in Task { await library.setSource(source) } })
        Picker("Source", selection: selected) {
            Label("All Photos", icon: .photos).tag(PhotoLibrarySource.allPhotos)
            Label("Favorites", icon: .primary).tag(PhotoLibrarySource.favorites)
            Label("Screenshots", icon: .device).tag(PhotoLibrarySource.screenshots)
            if case .album = library.source { Text(library.source.title).tag(library.source) }
        }
        if !library.availableAlbums.isEmpty {
            Menu("Albums", systemImage: CubbyIcon.stack.systemName) {
                Picker("Albums", selection: selected) {
                    ForEach(library.availableAlbums) { album in
                        Text(album.title).tag(album.source)
                    }
                }
            }
        }
    }

    private var optionsMenu: some View {
        Menu {
            if model.mode.attachTarget == nil {
                Toggle("Dim photos in Cubby", isOn: $dimsInCubby)
                    .accessibilityIdentifier("photos.dimInCubby")
            }
            Picker("Grid size", selection: $gridColumns) {
                Text("Large").tag(3)
                Text("Medium").tag(5)
                Text("Small").tag(7)
            }
            .pickerStyle(.menu)
            if analysisStore != nil {
                Picker("Category", selection: categoryBinding) {
                    Label("Any category", icon: .grid).tag(String?.none)
                    ForEach(PhotoImportCatalog.categories, id: \.key) { category in
                        Label(category.label, icon: categoryIcon(category)).tag(String?.some(category.key))
                    }
                }
                .pickerStyle(.menu)
            }
            Divider()
            Button("Check for matches again", systemImage: CubbyIcon.refresh.systemName) {
                Task { await refreshMatching() }
            }
        } label: {
            Label("Options", icon: .more)
        }
        .accessibilityIdentifier("photos.options")
    }

    private func refreshMatching() async {
        model.shelf.refresh(rereadingMeals: true)
        if model.mode.attachTarget != nil {
            await matches.refresh(client: appModel.client, scheduleRepair: false)
        } else {
            await library.refresh(matches: matches, client: appModel.client, forceRematch: true)
        }
    }

    private var categoryBinding: Binding<String?> {
        Binding(
            get: { model.category?.key },
            set: { key in
                let category = PhotoImportCatalog.categories.first { $0.key == key }
                model.setCategory(
                    category, analysisStore: analysisStore, library: library, matches: matches)
            })
    }

    private func categoryIcon(_ category: PhotoCategory) -> CubbyIcon {
        category.entities.first.map(entitySymbol(for:)) ?? .grid
    }

    // MARK: Dock

    @ViewBuilder private var dock: some View {
        if library.hasFullAccess {
            PhotoPickerDock(
                model: model, canAct: !model.mode.isLibrary || analysisStore != nil,
                onAct: { prepareSelection(model.selection) },
                onOpenRun: { flow in runBatch = PhotoImportRunBatch(items: flow.selectedPhotos, flow: flow) })
        }
    }

    // MARK: Lifecycle

    private func start() async {
        model.bind(library: library)
        model.shelf.bind(library: library, matches: matches, client: appModel.client)
        wireActions()
        model.actions.pixelSize = gridPixelSize
        await appModel.preparePhotoSubsystem()
        analysisReady = true
        if model.mode.isLibrary {
            appModel.photoClassificationSweep?.setActive(true)
            appModel.photoClassificationSweep?.setSceneActive(scenePhase == .active)
        }
        if model.mode.isLibrary && appModel.participation.automaticWork {
            appModel.requestAutomaticPhotoMatching()
        } else if !ownsLibrarySession {
            ownsLibrarySession = true
            let access: PhotoLibrarySessionAccess =
                switch model.mode {
                case .library: .readWrite
                case .attach: .attach
                case .selectOnly: .readOnly
                }
            await library.activate(session, matches: matches, client: appModel.client, access: access)
        }
        model.shelf.refresh(rereadingMeals: true)
        await library.loadAlbums()
    }

    private func sceneChanged(_ phase: ScenePhase) {
        if model.mode.isLibrary {
            appModel.libraryMetadataSync?.setSceneActive(phase == .active)
            appModel.photoClassificationSweep?.setSceneActive(phase == .active)
        }
        guard phase == .active else { return }
        if model.mode.isLibrary { model.shelf.refreshRestaurants() }
        // PhotoKit's change observer keeps the library current; only a Photos access change made
        // in Settings, or a library that never loaded, needs a refresh here.
        let current = PHPhotoLibrary.authorizationStatus(for: .readWrite)
        guard current != library.authorization || library.count == 0 else { return }
        Task { await library.refresh(matches: matches, client: appModel.client) }
    }

    private func wireActions() {
        let actions = model.actions
        actions.library = library
        actions.matches = matches
        actions.isAttach = model.mode.attachTarget != nil
        actions.onTap = { id in tap(id) }
        actions.onPreview = { id in preview = PhotoPreviewTarget(id: id) }
        actions.onOpenRecord = { shortcode in openRecord(shortcode) }
        actions.onInspect = { id in inspecting = PhotoPreviewTarget(id: id) }
        actions.onVisibleMonths = { months in
            guard model.mode.isLibrary else { return }
            appModel.photoClassificationSweep?.updateVisibleMonths(months)
            model.shelf.show(months)
            Task { await library.loadAnalysisBadges(visible: months, matches: matches) }
        }
        actions.onTop = { [shelf = model.shelf] top in shelf.setTop(top) }
        actions.onOpenCard = { card in mealCard = card }
        actions.onAddCard = { chosen, original in Task { await add(chosen, original: original) } }
        actions.onReviewShelf = { month in reviewShelf(month) }
    }

    // MARK: Meal shelf

    /// Saves one card's photos to its meal, with the usual Undo. Anything that needs a decision
    /// opens Assign instead.
    private func add(_ selected: PhotoMealCard, original: PhotoMealCard) async {
        let shelf = model.shelf
        let card = selected.isLinked ? selected : shelf.checkingRestaurant(in: selected)
        if card.isLinked {
            guard let input = card.linkInput(mealID: card.id) else { return }
            if appModel.photoCommits.linkMeal(
                input, afterUndo: true, onReturned: { shelf.returnLink(card.id) })
            {
                shelf.handOffLink(card)
            }
            return
        }
        // Changing the first selected photo changes a new card's ID. Lock and recheck the
        // original sitting even if every suggested photo was deselected.
        guard shelf.beginAdding(original) else { return }
        defer { shelf.endAdding(original) }
        model.message = nil
        do {
            let batch = PhotoSelectionBatch(
                items: try await library.selection(card.photos.map(\.id)), appModel: appModel)
            let manifest = batch.manifest
            let ids = Set(manifest.items.map(\.id))
            guard !ids.isEmpty else { return }
            switch card.destination {
            case .linked:
                return
            case .recorded(let mealID, let title):
                let target = EntityRef(entity: .meal, id: mealID)
                guard
                    case .ready = await manifest.resolveAttach(
                        to: target, title: title, client: appModel.client)
                else {
                    assignBatch = batch
                    return
                }
                let current = manifest.planGroups.first?.sourceRow?.raw
                let link = card.linkInput(mealID: mealID, afterReading: current)
                let commits = appModel.photoCommits
                commits.attach(
                    manifest: manifest, target: target, title: title, makeCover: false,
                    onReturned: { shelf.giveBack($0) },
                    onConfirmed: { [weak commits] confirmation in
                        guard confirmation.isComplete, let link else { return }
                        commits?.linkMeal(link, afterUndo: false, onReturned: { shelf.refreshRestaurants() })
                    })
            case .new:
                guard try await shelf.isStillNew(original) else {
                    model.message = "A meal was recorded then. The shelf is updated."
                    shelf.refresh(rereadingMeals: true)
                    return
                }
                guard manifest.placeInNewMeal(ids, from: card, draftKey: original.draftKey) else {
                    assignBatch = batch
                    return
                }
                let title =
                    if card.venue != nil || card.homeTitle != nil {
                        card.recipeName ?? card.title
                    } else {
                        "a \(card.title.lowercased())"
                    }
                appModel.photoCommits.handOff(
                    manifest: manifest, photoIDs: ids, title: title,
                    onReturned: { shelf.giveBack($0) })
            }
            shelf.handOff(ids)
        } catch {
            guard !error.isCancellation else { return }
            model.message = error.userMessage
            Diagnostics.report(error, context: "photos.shelf.add")
        }
    }

    /// Opens Assign on the month's shelf, as many whole cards as one Assign holds, already told
    /// that they are meals.
    private func reviewShelf(_ month: Date) {
        var ids: [String] = []
        for card in model.shelf.cards[month] ?? [] where !card.isLinked {
            guard ids.count + card.photos.count <= model.mode.limit else { continue }
            ids += card.photos.map(\.id)
        }
        model.prepare(ids, library: library) { items in
            let batch = PhotoSelectionBatch(items: items, appModel: appModel)
            batch.manifest.setTypeScope(
                .type(.meal), for: Set(batch.manifest.items.map(\.id)), client: appModel.client,
                matches: matches)
            assignBatch = batch
        }
    }

    // MARK: Choosing

    private func tap(_ id: String) {
        if model.mode.isLibrary { library.scrollID = id }
        if model.mode.commitsOnTap {
            prepareSelection([id])
        } else {
            model.toggle(id)
        }
    }

    private func prepareSelection(_ ids: [String]) {
        model.prepare(ids, library: library) { items in await deliver(items) }
    }

    /// Where chosen photos go, by mode. Camera and Files arrive here too.
    private func deliver(_ items: [PhotoSelectionItem]) async {
        guard !items.isEmpty, !Task.isCancelled else { return }
        switch model.mode {
        case .library:
            assignBatch = PhotoSelectionBatch(items: items, appModel: appModel)
        case .attach(let target, let title, _, _, _):
            do {
                let checked = try await PhotoAttachMatchCheck.check(
                    items, target: target, client: appModel.client, matches: matches)
                try Task.checkCancellation()
                let review = PhotoAttachReview(selections: checked, target: target, title: title)
                if review.message.isEmpty {
                    await attach(review.items, target: target, title: title)
                } else {
                    attachReview = review
                }
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled else { return }
                model.message = error.userMessage
            }
        case .selectOnly(_, _, let onSelect):
            onSelect(items)
            dismiss()
        }
    }

    /// Resolves the record's photo policy before anything uploads, then hands off at once. A
    /// record that needs a decision (a route, a related record, a replacement) asks in place.
    private func attach(_ items: [PhotoSelectionItem], target: EntityRef, title: String) async {
        let manifest = PhotoSelectionBatch(items: items, appModel: appModel).manifest
        let resolution = await manifest.resolveAttach(to: target, title: title, client: appModel.client)
        // Cancel or dismissal while the record was read: hand nothing off.
        guard !Task.isCancelled else { return }
        switch resolution {
        case .cancelled:
            return
        case .ready:
            commitAttach(manifest, target: target, title: title)
        case .needsDecision(.replaceConfirmation(let option), _, let row):
            replacement = PhotoAttachReplacement(
                manifest: manifest, option: option, row: row, target: target, title: title)
        case .needsDecision(let resolution, let type, let row):
            decision = PhotoAttachDecision(
                manifest: manifest, seed: PhotoAssignSeed(resolution: resolution, type: type, row: row))
        case .singleImageOnly(let record):
            model.message = "\(record) holds one photo. Choose just one."
        case .unavailable(let message):
            model.message = message
        }
    }

    /// The caller's `onAttach` (a Location photo pass advancing to its next stop) runs only once
    /// the server confirms this attach landed on the expected target — never when staging starts,
    /// and never if the member routed the photo to a different destination (such as a Garden entry).
    private var onAttachConfirmed: (@MainActor (PhotoCommitConfirmation) -> Void)? {
        guard case .attach(let target, _, _, _, let onAttach) = model.mode else { return nil }
        return { confirmation in
            guard confirmation.destination == target else { return }
            onAttach(Array(confirmation.photoIDs))
        }
    }

    private func commitAttach(_ manifest: PhotoImportManifest, target: EntityRef, title: String) {
        let ids = manifest.items.map(\.id)
        appModel.photoCommits.attach(
            manifest: manifest, target: target, title: title, makeCover: false,
            onReturned: { [model] returned in model.restoreSelection(Array(returned)) },
            onConfirmed: onAttachConfirmed)
        model.removeFromSelection(ids)
        dismiss()
    }

    @ViewBuilder private func decisionScreen(_ decision: PhotoAttachDecision) -> some View {
        PhotoAssignContent(
            manifest: decision.manifest, seed: decision.seed, tasks: decision.tasks,
            onAssigned: { ids, destination in
                appModel.photoCommits.handOff(
                    manifest: decision.manifest, photoIDs: ids, title: destination,
                    onReturned: { [model] returned in model.restoreSelection(Array(returned)) },
                    onConfirmed: onAttachConfirmed)
                model.removeFromSelection(ids)
            },
            onFinished: { dismiss() })
    }

    private func openRecord(_ shortcode: String) {
        guard let descriptor = EntityCatalog.descriptor(forShortcode: shortcode) else { return }
        if !model.mode.isLibrary { dismiss() }
        appModel.navigator.openRecord(RecordSelection(key: descriptor.key, id: shortcode))
    }

    private func openCamera() {
        Task {
            if await PhotoCameraAccess.request() {
                showsCamera = true
            } else {
                showsCameraDenied = true
            }
        }
    }

    private func receiveCamera(_ data: Data) {
        model.run(context: "photos.picker.camera") {
            let item = try await cameraPreparation.prepare(data)
            await deliver([item])
        }
    }

    private func receiveSystemPhotos(_ chosen: [PhotosPickerItem]) {
        model.run(context: "photos.picker.system") {
            await deliver(try await PhotoSystemPickerImport.selections(from: chosen))
        }
    }

    private func receiveFiles(_ urls: [URL]) {
        let urls = Array(urls.prefix(model.mode.limit))
        guard !urls.isEmpty else { return }
        model.run(context: "photos.picker.files") {
            await deliver(try await PhotoFileImport.selections(from: urls))
        }
    }

    private var presentations: PhotoPickerPresentations {
        PhotoPickerPresentations(
            model: model, mealCard: $mealCard, preview: $preview, inspecting: $inspecting,
            assignBatch: $assignBatch,
            pendingRun: $pendingRun, runBatch: $runBatch, showsCamera: $showsCamera,
            showsCameraDenied: $showsCameraDenied, showsFiles: $showsFiles,
            onCamera: receiveCamera, onFiles: receiveFiles, onOpenRecord: openRecord)
    }
}

private struct PhotoAttachReview {
    let items: [PhotoSelectionItem]
    let target: EntityRef
    let title: String
    let skippedIDs: [String]
    var skipsPhotos: Bool { !skippedIDs.isEmpty }
    let message: String

    init(selections: [PhotoAttachMatchCheck.Selection], target: EntityRef, title: String) {
        self.target = target
        self.title = title
        let canRouteElsewhere = PhotoImportCatalog.ingressRoutes.contains {
            $0.enabled && $0.source == target.entity && $0.storage != nil
                && ($0.kind == .existingRelated || $0.kind == .createRelated)
        }
        let remaining = canRouteElsewhere ? selections : selections.filter { !$0.match.isAlreadyAttached }
        items = remaining.map(\.item)
        skippedIDs = canRouteElsewhere ? [] : selections.filter { $0.match.isAlreadyAttached }.map(\.item.id)
        var notes: [String] = []
        if !skippedIDs.isEmpty {
            let count = skippedIDs.count
            notes.append(
                count == 1
                    ? "One photo has identical bytes to an attachment on this record and will be skipped."
                    : "\(count) photos have identical bytes to attachments on this record and will be skipped."
            )
        }
        let matches = remaining.map(\.match)
        let checks:
            [(
                keyPath: KeyPath<PhotoAttachMatch, PhotoAttachMatch.Evidence?>,
                sameBytes: String,
                sameAsset: String,
                similar: String
            )] = [
                (
                    \.onTarget,
                    "This record already has an attachment with identical bytes.",
                    "The same Photos asset was used in an import for an attachment on this record.",
                    "An attachment on this record looks similar to a selected photo."
                ),
                (
                    \.elsewhere,
                    "A photo with identical bytes is attached to another record.",
                    "A photo from the same Photos asset is attached to another record.",
                    "A photo attached to another record looks similar to a selected photo."
                ),
                (
                    \.withoutOwner,
                    "An image in Cubby with identical bytes has no known record link.",
                    "An image from the same Photos asset in Cubby has no known record link.",
                    "An image in Cubby with no known record link looks similar to a selected photo."
                ),
            ]
        for check in checks {
            let evidence = matches.map { $0[keyPath: check.keyPath] }
            if evidence.contains(.sameBytes) { notes.append(check.sameBytes) }
            if evidence.contains(.samePhotosAsset) { notes.append(check.sameAsset) }
            if evidence.contains(where: { $0 == .possible || $0 == .likely }) {
                notes.append(check.similar)
            }
        }
        message = notes.joined(separator: "\n\n")
    }
}

/// The picker's sheets and covers, kept out of its body to hold type-check time down.
private struct PhotoPickerPresentations: ViewModifier {
    @Environment(AppModel.self) private var appModel
    let model: PhotoPickerModel
    @Binding var mealCard: PhotoMealCard?
    @Binding var preview: PhotoPreviewTarget?
    @Binding var inspecting: PhotoPreviewTarget?
    @Binding var assignBatch: PhotoSelectionBatch?
    @Binding var pendingRun: PhotoImportRunBatch?
    @Binding var runBatch: PhotoImportRunBatch?
    @Binding var showsCamera: Bool
    @Binding var showsCameraDenied: Bool
    @Binding var showsFiles: Bool
    let onCamera: (Data) -> Void
    let onFiles: ([URL]) -> Void
    let onOpenRecord: (String) -> Void
    /// Photos only this view still holds, waiting for the open sheet to close.
    @State private var returned: [PhotoSelectionItem] = []
    @State private var confirmedMeal: (chosen: PhotoMealCard, original: PhotoMealCard)?

    /// Photos that came back uncommitted. The grid can select its own again; a camera shot or an
    /// imported file lives nowhere else, so its sheet reopens, after whatever is open now.
    private func restore(_ items: [PhotoSelectionItem]) {
        guard items.allSatisfy({ appModel.photoLibrary.asset(for: $0.id) != nil }) else {
            // Its own sheet is still open and has them back already.
            let open = Set(assignBatch?.manifest.items.map(\.id) ?? [])
            returned += items.filter { !open.contains($0.id) }
            reopenReturned()
            return
        }
        model.restoreSelection(items.map(\.id))
    }

    private func reopenReturned() {
        guard !returned.isEmpty, !isPresenting else { return }
        assignBatch = PhotoSelectionBatch(items: returned, appModel: appModel)
        returned = []
    }

    private var isPresenting: Bool {
        mealCard != nil || preview != nil || inspecting != nil || assignBatch != nil
            || pendingRun != nil || runBatch != nil
            || showsCamera || showsCameraDenied || showsFiles
    }

    private func finishMealReview() {
        if let confirmedMeal {
            self.confirmedMeal = nil
            model.actions.onAddCard(confirmedMeal.chosen, confirmedMeal.original)
        }
    }

    func body(content: Content) -> some View {
        content
            .onChange(of: isPresenting) { _, _ in reopenReturned() }
            .photoPreviewPresentation(item: $preview) { target in
                PhotoPickerPreview(
                    start: target.id, ids: model.actions.orderedIDs, model: model, onOpenRecord: onOpenRecord)
            }
            .sheet(item: $inspecting) { target in
                PhotoPickerInspectionSheet(id: target.id)
            }
            .sheet(item: $mealCard, onDismiss: finishMealReview) { card in
                PhotoMealCardPresentation(
                    card: card, model: model, library: appModel.photoLibrary,
                    onOpenRecord: { shortcode in
                        mealCard = nil
                        onOpenRecord(shortcode)
                    },
                    onConfirm: { chosen in
                        confirmedMeal = (chosen, card)
                        mealCard = nil
                    })
            }
            .sheet(
                item: $assignBatch,
                onDismiss: {
                    if let pendingRun {
                        runBatch = pendingRun
                        self.pendingRun = nil
                    }
                }
            ) { batch in
                PhotoAssignSheet(
                    manifest: batch.manifest,
                    onAssigned: { ids in
                        model.removeFromSelection(ids)
                        model.shelf.handOff(ids)
                    },
                    onReturned: { [items = batch.manifest.items] ids in
                        model.shelf.giveBack(ids)
                        restore(items.filter { ids.contains($0.id) })
                    },
                    onSortWithCubby: { run in pendingRun = run })
            }
            .sheet(item: $runBatch) { batch in
                PhotoImportRunSheet(items: batch.items, flow: batch.flow) { _ in
                    model.removeFromSelection(batch.flow.session.importedPhotoIDs)
                    appModel.retirePhotoImport(batch.flow)
                    runBatch = nil
                }
            }
            .fileImporter(
                isPresented: $showsFiles, allowedContentTypes: [.image],
                allowsMultipleSelection: model.mode.limit > 1
            ) { result in
                switch result {
                case .success(let urls): onFiles(urls)
                case .failure(let error): model.message = error.userMessage
                }
            }
            #if os(macOS)
                .dropDestination(for: URL.self) { urls, _ in
                    let images = urls.filter {
                        UTType(filenameExtension: $0.pathExtension)?.conforms(to: .image) == true
                    }
                    guard !images.isEmpty else { return false }
                    onFiles(images)
                    return true
                }
            #endif
            #if os(iOS)
                .fullScreenCover(isPresented: $showsCamera) {
                    CameraPicker { data in onCamera(data) }.ignoresSafeArea()
                }
                .alert("Camera access is off", isPresented: $showsCameraDenied) {
                    PhotoAccessSettingsButton()
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text("Allow Camera access for Cubby in Settings to take photos.")
                }
            #endif
    }
}

/// A record decision the attach picker pushes (route, related record, create form).
struct PhotoAttachDecision: Hashable, Identifiable {
    let id = UUID()
    let manifest: PhotoImportManifest
    let seed: PhotoAssignSeed
    /// Released with the decision (popped, or the picker dismissed), cancelling its lookups.
    let tasks: PhotoAssignTasks

    init(manifest: PhotoImportManifest, seed: PhotoAssignSeed) {
        self.manifest = manifest
        self.seed = seed
        self.tasks = PhotoAssignTasks(manifest: manifest)
    }

    static func == (lhs: PhotoAttachDecision, rhs: PhotoAttachDecision) -> Bool { lhs.id == rhs.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// The attach picker's "Replace the existing image?" question.
struct PhotoAttachReplacement {
    let manifest: PhotoImportManifest
    let option: PhotoDestinationOption
    let row: EntityRow
    let target: EntityRef
    let title: String
}

// MARK: - Grid

/// The flat photo grid: one `LazyVGrid` with pinned month headers and a hairline gutter. Equal
/// when its inputs are, so picker re-renders that change nothing here skip it entirely; each
/// tile then compares on its own.
struct PhotoPickerGrid: View, Equatable {
    static let gutter: CGFloat = 1.5

    let snapshot: PhotoGridSnapshot
    let revision: Int
    let columns: Int
    let pixelSize: Int
    let selectionNumbers: [String: Int]
    let dimsInCubby: Bool
    let targetShortcode: String?
    let uploading: Set<String>
    let developerOverlays: Bool
    let library: PhotoLibraryStore
    let matches: PhotoMatchStore
    let shelf: PhotoMealShelfModel
    let shelfMonths: Set<Date>
    /// The grid's full width, which a shelf spans.
    let width: CGFloat

    nonisolated static func == (lhs: PhotoPickerGrid, rhs: PhotoPickerGrid) -> Bool {
        lhs.revision == rhs.revision && lhs.columns == rhs.columns && lhs.pixelSize == rhs.pixelSize
            && lhs.selectionNumbers == rhs.selectionNumbers && lhs.dimsInCubby == rhs.dimsInCubby
            && lhs.targetShortcode == rhs.targetShortcode && lhs.uploading == rhs.uploading
            && lhs.developerOverlays == rhs.developerOverlays && lhs.library === rhs.library
            && lhs.matches === rhs.matches && lhs.shelf === rhs.shelf
            && lhs.shelfMonths == rhs.shelfMonths && lhs.width == rhs.width
    }

    var body: some View {
        LazyVGrid(
            columns: Array(repeating: GridItem(.flexible(), spacing: Self.gutter), count: columns),
            spacing: Self.gutter, pinnedViews: .sectionHeaders
        ) {
            ForEach(snapshot.sections) { section in
                Section {
                    if shelfMonths.contains(section.id), width > 0 { shelfRow(section.id) }
                    ForEach(section.items) { item in
                        PhotoTile(
                            item: item, box: matches.cellStateBox(for: item.id), library: library,
                            pixelSize: pixelSize, selection: selectionNumbers[item.id],
                            dimsInCubby: dimsInCubby,
                            targetShortcode: targetShortcode, isUploading: uploading.contains(item.id),
                            developerOverlays: developerOverlays
                        )
                        .equatable()
                    }
                } header: {
                    PhotoMonthHeader(month: section.id, count: section.items.count)
                }
            }
        }
    }

    /// A row of its own. A grid cell can't span columns and only a section's header or footer
    /// can, so the first cell draws the shelf across the row and the others stay empty.
    @ViewBuilder private func shelfRow(_ month: Date) -> some View {
        PhotoMealShelfRow(month: month, shelf: shelf, library: library)
            .frame(width: width)
            .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
        ForEach(1..<columns, id: \.self) { _ in
            Color.clear.frame(height: 0).allowsHitTesting(false).accessibilityHidden(true)
        }
    }
}

private struct PhotoMonthHeader: View {
    let month: Date
    let count: Int

    var body: some View {
        HStack(alignment: .firstTextBaseline) {
            // display-format-ok: photo month
            Text(month == .distantPast ? "Undated" : month.formatted(.dateTime.month(.wide).year()))
                .font(.subheadline.weight(.semibold))
            Spacer(minLength: CubbyTokens.Space.sm)
            Text(count, format: .number)
                .font(.caption)
                .monospacedDigit()
                .foregroundStyle(.secondary)
        }
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .background(.bar)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// Attach mode's "Suggested for <record>" row above the grid.
private struct PhotoSuggestedStrip: View {
    let title: String
    let items: [PhotoGridAssetItem]
    let library: PhotoLibraryStore
    let matches: PhotoMatchStore
    let selectionNumbers: [String: Int]
    let dimsInCubby: Bool
    let targetShortcode: String?
    let uploading: Set<String>
    let developerOverlays: Bool
    @Environment(\.displayScale) private var displayScale
    @ScaledMetric(relativeTo: .body) private var side = 92.0

    var body: some View {
        let tileSide = min(side, 140)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text("Suggested for \(title)")
                .font(.subheadline.weight(.semibold))
                .padding(.horizontal, CubbyTokens.Space.md)
            ScrollView(.horizontal) {
                LazyHStack(spacing: PhotoPickerGrid.gutter) {
                    ForEach(items) { item in
                        PhotoTile(
                            item: item, box: matches.cellStateBox(for: item.id), library: library,
                            pixelSize: Int((tileSide * displayScale).rounded(.up)),
                            selection: selectionNumbers[item.id], dimsInCubby: dimsInCubby,
                            targetShortcode: targetShortcode, isUploading: uploading.contains(item.id),
                            developerOverlays: developerOverlays
                        )
                        .equatable()
                        .frame(width: tileSide, height: tileSide)
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.md)
            }
            .scrollIndicators(.hidden)
            .frame(height: tileSide)
        }
        .padding(.vertical, CubbyTokens.Space.sm)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("photos.picker.suggested")
    }
}

/// Feeds library and match changes into the grid model from `.onChange`, so the grid's own body
/// never reads a revision. In the Photos tab it also keeps the background sweep and metadata
/// sync re-planned as the library and matches change.
private struct PhotoGridFeed: View {
    @Environment(AppModel.self) private var appModel
    let model: PhotoPickerModel
    let library: PhotoLibraryStore
    let matches: PhotoMatchStore
    let analysisStore: PhotoAnalysisStore?
    let drivesLibraryWork: Bool

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .accessibilityHidden(true)
            .onChange(of: library.monthsRevision, initial: true) { _, _ in
                model.refresh(library: library, matches: matches)
                model.shelf.refresh()
                if drivesLibraryWork { appModel.photoClassificationSweep?.reconcile() }
            }
            .onChange(of: library.sourceRevision) { _, _ in model.refresh(library: library, matches: matches)
            }
            .onChange(of: matches.revision) { _, _ in
                model.refresh(library: library, matches: matches)
                model.shelf.refresh()
                if drivesLibraryWork { appModel.libraryMetadataSync?.reconcile() }
            }
            .onChange(of: matches.classifiedRevision) { _, _ in
                model.refreshCategory(analysisStore: analysisStore, library: library, matches: matches)
                model.shelf.refresh()
            }
            .reloadsForEntityChanges(of: [.meal, .place]) { model.shelf.refresh(rereadingMeals: true) }
            .onChange(of: model.grid.gridRevision, initial: true) { _, _ in
                model.actions.setOrder(model.grid.snapshot)
            }
    }
}

/// Shown only when the Cubby image index failed to load, because then "not in Cubby" may be
/// wrong for any photo.
private struct PhotoIndexErrorStrip: View {
    @Environment(AppModel.self) private var appModel

    var body: some View {
        if let error = appModel.photoMatches.error {
            HStack(spacing: CubbyTokens.Space.sm) {
                Image(.warning).foregroundStyle(CubbyTokens.warningInk)
                Text("Match badges may be incomplete. \(error)")
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    Task { await appModel.photoMatches.refresh(client: appModel.client) }
                } label: {
                    Text("Retry")
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
            }
            .font(.caption)
            .padding(.horizontal, CubbyTokens.Space.md)
            .padding(.vertical, CubbyTokens.Space.sm)
            .background(CubbyTokens.warningSurface)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("photos.indexError")
        }
    }
}

/// Isolated empty-state overlay so `library.count` batch ticks during enumeration do not
/// re-evaluate `CubbyPhotoPicker.body` and its `.toolbar` (CUBBY-APPLE-3E).
private struct PhotoEmptyGridOverlay: View {
    let library: PhotoLibraryStore
    let grid: PhotoGridSnapshotModel

    var body: some View {
        if library.count == 0 && !library.isLoadingLibrary {
            ContentUnavailableView(
                "No photos", systemImage: CubbyIcon.image.systemName,
                description: Text("Photos in your library appear here."))
        } else if grid.snapshot.totalCount == 0 && library.count > 0 && grid.hasBuiltSnapshot {
            ContentUnavailableView(
                "No photos here", systemImage: CubbyIcon.filter.systemName,
                description: Text("Try another filter, source or category."))
        }
    }
}

/// A picker in its own sheet, with Cancel. Installed as `AppHooks.photoPicker`.
package struct CubbyPhotoPickerSheet: View {
    let mode: PhotoPickerMode

    package init(mode: PhotoPickerMode) {
        self.mode = mode
    }

    package var body: some View {
        NavigationStack {
            CubbyPhotoPicker(mode: mode)
                .environment(\.photoPickerPresentedAsSheet, true)
        }
        // Undo for photos added from this sheet shows above it, not behind it.
        .photoCommitToast()
        .nativeSheet(.picker)
    }
}

extension EnvironmentValues {
    /// A library-mode picker in its own sheet (from Camera) needs a Done button; the Photos tab
    /// does not.
    @Entry var photoPickerPresentedAsSheet = false
}
