import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import SwiftUI
import Synchronization

/// Wraps a selection's manifest for `.sheet(item:)`, so each presentation gets a fresh manifest
/// instead of reusing a previous batch's state.
package struct PhotoSelectionBatch: Identifiable {
    package let id = UUID()
    package let manifest: PhotoImportManifest

    package init(items: [PhotoSelectionItem], appModel: AppModel, captureContext: PhotoCaptureContext? = nil)
    {
        if let store = appModel.photoAnalysisStore {
            manifest = PhotoImportManifest(
                items: items, analysisStore: store, activityCenter: appModel.backgroundActivity)
        } else {
            manifest = PhotoImportManifest(items: items, activityCenter: appModel.backgroundActivity)
        }
        if let captureContext { manifest.captureContext = captureContext }
    }
}

/// The bulk "Let Cubby sort" path's counterpart to `PhotoSelectionBatch`.
package struct PhotoImportRunBatch: Identifiable {
    package let id = UUID()
    package let items: [PhotoSelectionItem]
    package let flow: PhotoImportRunFlow
}

/// The one Assign sheet. A tap on a suggestion, search result or record assigns the scoped
/// photos and hands them to the commit queue at once (with Undo); the sheet stays open for any
/// photos still unassigned and closes when none are left. There is no separate review or
/// "Photos added" step.
package struct PhotoAssignSheet: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var tasks = PhotoAssignTasks()
    let manifest: PhotoImportManifest
    let onAssigned: (Set<String>) -> Void
    let onReturned: (Set<String>) -> Void
    let onConfirmed: (Set<String>) -> Void
    let onSortWithCubby: ((PhotoImportRunBatch) -> Void)?

    /// `onAssigned` runs when photos are handed to the commit queue, `onReturned` when they come
    /// back uncommitted (Undo, Discard, a failed or cancelled upload) and `onConfirmed` once the
    /// server confirms them.
    package init(
        manifest: PhotoImportManifest, onAssigned: @escaping (Set<String>) -> Void = { _ in },
        onReturned: @escaping (Set<String>) -> Void = { _ in },
        onConfirmed: @escaping (Set<String>) -> Void = { _ in },
        onSortWithCubby: ((PhotoImportRunBatch) -> Void)? = nil
    ) {
        self.manifest = manifest
        self.onAssigned = onAssigned
        self.onReturned = onReturned
        self.onConfirmed = onConfirmed
        self.onSortWithCubby = onSortWithCubby
    }

    package var body: some View {
        NavigationStack {
            PhotoAssignContent(
                manifest: manifest, seed: nil, tasks: tasks,
                onAssigned: { ids, title in
                    appModel.photoCommits.handOff(
                        manifest: manifest, photoIDs: ids, title: "Added to \(title)",
                        onReturned: { onReturned($0) }, onConfirmed: { onConfirmed($0.photoIDs) })
                    onAssigned(ids)
                },
                onFinished: { dismiss() },
                onSortWithCubby: onSortWithCubby.map { handler in
                    { batch in
                        dismiss()
                        handler(batch)
                    }
                }
            )
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        tasks.cancel()
                        dismiss()
                    }
                    .accessibilityIdentifier("photos.assign.cancel")
                }
            }
        }
        // Undo for a group committed while the sheet stays open shows above the sheet.
        .photoCommitToast()
        .onDisappear {
            // Nothing the member didn't hand off keeps resolving or uploading after the sheet goes.
            tasks.cancel()
            manifest.cancelEagerStaging()
        }
        .nativeSheet(.photoReview)
    }
}

/// The Assign content's in-flight routing lookup, owned by whoever presents the content so it is
/// cancelled when that presentation goes away (a pushed screen alone must not cancel it). When
/// it owns a manifest, releasing it also stops that manifest's unowned background staging.
nonisolated final class PhotoAssignTasks: Sendable {
    private let resolution = Mutex<Task<Void, Never>?>(nil)
    private let sort = Mutex<Task<Void, Never>?>(nil)
    private let manifest: PhotoImportManifest?

    func startSort(_ work: @escaping @MainActor () async -> Void) {
        sort.withLock { current in
            guard current == nil else { return }
            current = Task { @MainActor [weak self] in
                defer { self?.sort.withLock { $0 = nil } }
                guard !Task.isCancelled else { return }
                await work()
            }
        }
    }

    init(manifest: PhotoImportManifest? = nil) {
        self.manifest = manifest
    }

    /// Cancels the previous lookup and tracks `task` instead.
    func replace(with task: Task<Void, Never>) {
        resolution.withLock { current in
            current?.cancel()
            current = task
        }
    }

    func cancel() {
        sort.withLock { $0?.cancel() }
        resolution.withLock { current in
            current?.cancel()
            current = nil
        }
    }

    deinit {
        cancel()
        if let manifest { Task { @MainActor in manifest.cancelEagerStaging() } }
    }
}

/// A decision the attach picker already knows it needs (a route, a related record, a create
/// form), applied as soon as the Assign content appears.
struct PhotoAssignSeed {
    let resolution: PhotoSourceRecordResolution
    let type: PhotoSourceTypeOption
    let row: EntityRow
}

/// A screen the Assign content pushes inside whatever navigation stack holds it.
struct PhotoAssignPush: Hashable, Identifiable {
    enum Kind {
        case browseTypes
        case type(EntityKey)
        case related(PhotoRelatedContext)
        case create(PhotoRelatedCreateEditorMode, prefill: [String: JSONValue])
    }

    let id: String
    let kind: Kind

    static func == (lhs: PhotoAssignPush, rhs: PhotoAssignPush) -> Bool { lhs.id == rhs.id }
    func hash(into hasher: inout Hasher) { hasher.combine(id) }
}

/// The Assign sheet's body, also pushed by the attach picker when a record needs a decision.
/// `onAssigned` receives the photos the member's last tap assigned (always inside the scope
/// strip's selection) and the destination's name.
struct PhotoAssignContent: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.developerOverlays) private var developerOverlays
    @Bindable var manifest: PhotoImportManifest
    let seed: PhotoAssignSeed?
    let tasks: PhotoAssignTasks
    let onAssigned: (Set<String>, String) -> Void
    let onFinished: () -> Void
    var onSortWithCubby: ((PhotoImportRunBatch) -> Void)?

    /// Every screen pushed above the content, in order. The content shares its host's stack, so each
    /// level presents the next from this one list.
    @State private var pushes: [PhotoAssignPush] = []
    @State private var query = ""
    @State private var results: [PhotoRecordSearch.Match] = []
    @State private var searching = false
    @State private var searchError: String?
    @State private var routeChoice: RouteChoice?
    @State private var replacement: ReplacementConfirmation?
    @State private var notice: String?
    @State private var pendingTitle: String?
    @State private var appliedSeed = false
    @State private var didHandOffSort = false

    private struct RouteChoice: Identifiable {
        let type: PhotoSourceTypeOption
        let row: EntityRow
        var id: String { "\(type.id):\(row.id)" }
    }

    private struct ReplacementConfirmation: Identifiable {
        let option: PhotoDestinationOption
        let row: EntityRow
        var id: String { "\(option.id):\(row.id)" }
    }

    /// The photos the next tap applies to: selected in the strip and not yet handed off.
    private var scope: Set<String> {
        Set(manifest.pendingPhotoIDs).intersection(manifest.selectedIDs)
    }

    var body: some View {
        List {
            Section {
                PhotoAssignStrip(manifest: manifest)
                PhotoAssignStatusRow(manifest: manifest)
            }
            if let notice {
                Section {
                    Label(notice, icon: .info)
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                        .accessibilityIdentifier("photos.assign.notice")
                }
            }
            if let routeChoice { routeSection(routeChoice) }
            if query.trimmingCharacters(in: .whitespaces).isEmpty {
                suggestionsSection
                moreSection
            } else {
                searchSection
            }
            if developerOverlays {
                Section { PhotoAnalysisDisclosure(manifest: manifest) }
            }
        }
        .cubbySectionStyle()
        .disabled(manifest.isCommitting)
        .searchable(text: $query, prompt: "Search every record")
        .navigationTitle(title)
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
        .navigationDestination(item: push(at: 0)) { pushedLevel($0, depth: 0) }
        .task {
            manifest.startAnalysis(client: appModel.client, matches: appModel.photoMatches)
            if !manifest.isResumingImage { manifest.beginEagerStaging(client: appModel.client) }
            applySeed()
        }
        .task(id: query) { await search() }
        .onChange(of: manifest.selectedIDs) { _, _ in notice = nil }
        .confirmationDialog(
            "Replace the existing image?",
            isPresented: Binding(get: { replacement != nil }, set: { if !$0 { replacement = nil } }),
            titleVisibility: .visible, presenting: replacement
        ) { confirmation in
            Button("Replace", role: .destructive) {
                manifest.moveSelected(to: confirmation.option, row: confirmation.row, replace: true)
                finish(title: confirmation.row.title)
            }
            Button("Cancel", role: .cancel) {}
        } message: { confirmation in
            Text("\(confirmation.row.title) already has an image. This photo replaces it.")
        }
    }

    private var title: String {
        let count = scope.count
        return count == 1 ? "Assign photo" : "Assign \(count) photos"
    }

    // MARK: Sections

    @ViewBuilder private var suggestionsSection: some View {
        let suggestions = Array(manifest.rankedSuggestions.prefix(PhotoSuggestionEngine.initialCount))
        Section("Suggested") {
            if suggestions.isEmpty {
                if manifest.analysisState.isRunning {
                    LoadingIndicator(label: "Looking for matching records")
                } else {
                    Text("No suggestions. Search for a record or browse by type.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
            }
            ForEach(suggestions) { suggestion in
                suggestionRow(suggestion)
            }
            let remaining = manifest.rankedSuggestions.dropFirst(suggestions.count)
            if !remaining.isEmpty {
                DisclosureGroup("More suggestions (\(remaining.count))") {
                    ForEach(remaining) { suggestion in suggestionRow(suggestion) }
                }
            }
        }
    }

    private func suggestionRow(_ suggestion: RankedPhotoSuggestion) -> some View {
        let score = suggestion.score.combined.formatted(.number.precision(.fractionLength(2)))
        return PhotoAssignRecordRow(
            key: suggestion.source, row: suggestion.row,
            note: .init(
                [
                    EntityCatalog[suggestion.source].singular, suggestion.reasonLabel,
                    manifest.isResumingImage || developerOverlays ? score : nil,
                ].compactMap { $0 }.joined(separator: " · "), isSuggestion: true)
        ) {
            assign(source: suggestion.source, row: suggestion.row)
        }
        .accessibilityIdentifier("photos.assign.suggestion.\(suggestion.row.id)")
    }

    @ViewBuilder private var moreSection: some View {
        Section {
            Button {
                pushes.append(PhotoAssignPush(id: "types", kind: .browseTypes))
            } label: {
                Label("Browse by type", icon: .list)
            }
            .accessibilityIdentifier("photos.assign.browse")
            if let onSortWithCubby {
                Button {
                    sortWithCubby(onSortWithCubby)
                } label: {
                    PhotoAssignActionLabel(
                        title: "Let Cubby sort", detail: "Start a photo run that groups these into new items",
                        icon: .sweep)
                }
                .disabled(didHandOffSort)
                .accessibilityIdentifier("photos.assign.run")
            }
            if !manifest.isResumingImage {
                Button {
                    manifest.markSelectedUnattached(photoIDs: scope)
                    finish(title: "Images")
                } label: {
                    PhotoAssignActionLabel(
                        title: "Upload without attaching",
                        detail: "Saves to Images so you can attach it later",
                        icon: .importPhotos)
                }
                .accessibilityIdentifier("photos.assign.unattached")
            }
        }
    }

    @ViewBuilder private var searchSection: some View {
        Section {
            if let quickCreate = quickCreateOption {
                Button {
                    createNew(quickCreate.option, name: query)
                } label: {
                    Label(
                        "New \u{201C}\(query)\u{201D} as \(quickCreate.option.descriptor.singular)",
                        icon: .add)
                }
                .accessibilityIdentifier("photos.assign.quickCreate")
            }
            if searching && results.isEmpty {
                LoadingIndicator(label: "Searching")
            } else if let searchError {
                InlineLoadFailure(message: searchError) { await search() }
            } else if results.isEmpty {
                Text("No matching records").font(.subheadline).foregroundStyle(.secondary)
            }
            ForEach(results, id: \.row.id) { match in
                PhotoAssignRecordRow(
                    key: match.key, row: match.row, note: .init(EntityCatalog[match.key].singular)
                ) {
                    assign(source: match.key, row: match.row)
                }
                .accessibilityIdentifier("photos.assign.result.\(match.row.id)")
            }
        }
    }

    private func routeSection(_ choice: RouteChoice) -> some View {
        Section {
            ForEach(choice.type.options) { option in
                Button(option.menuTitle) { chooseRoute(option, source: choice.row) }
                    .disabled(!option.route.enabled)
                    .accessibilityIdentifier("photos.route.\(option.id)")
            }
            Button("Cancel", role: .cancel) { routeChoice = nil }
        } header: {
            Text("Where should \(choice.row.title) keep these photos?")
        }
    }

    /// The type a quick-create row offers: the analysis' suggested type when it can create its
    /// own records, else the first type that can.
    private var quickCreateOption: (type: EntityKey, option: PhotoDestinationOption)? {
        let types = manifest.sourceTypeOptions.map(\.source)
        let ordered = (manifest.selectedSuggestedSourceType.map { [$0] } ?? []) + types
        for type in ordered {
            if let option = PhotoImportManifest.createSelfOption(for: type), option.route.enabled {
                return (type, option)
            }
        }
        return nil
    }

    // MARK: Pushed screens

    private func push(at depth: Int) -> Binding<PhotoAssignPush?> {
        Binding {
            pushes.indices.contains(depth) ? pushes[depth] : nil
        } set: { pushed in
            pushes = Array(pushes.prefix(depth)) + (pushed.map { [$0] } ?? [])
        }
    }

    /// Type-erased because a level's destination is another level.
    private func pushedLevel(_ pushed: PhotoAssignPush, depth: Int) -> AnyView {
        AnyView(
            pushedScreen(pushed)
                .navigationDestination(item: push(at: depth + 1)) { pushedLevel($0, depth: depth + 1) })
    }

    @ViewBuilder private func pushedScreen(_ pushed: PhotoAssignPush) -> some View {
        switch pushed.kind {
        case .browseTypes:
            List {
                ForEach(manifest.sourceTypeOptions) { type in
                    Button {
                        pushes.append(PhotoAssignPush(id: "type:\(type.id)", kind: .type(type.source)))
                    } label: {
                        HStack {
                            PhotoAssignActionLabel(
                                title: type.title, detail: type.outcomeDescription,
                                icon: entitySymbol(for: type.source))
                            Spacer(minLength: CubbyTokens.Space.sm)
                            Image(.chevronRight)
                                .foregroundStyle(.tertiary)
                                .accessibilityHidden(true)
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("photos.source-type.\(type.source.rawValue)")
                }
            }
            .navigationTitle("Browse by type")
        case .type(let key):
            if let type = manifest.sourceTypeOptions.first(where: { $0.source == key }) {
                PhotoEntityChooser(
                    key: key, captureDates: manifest.selectedItems.map(\.capturedAt),
                    heroItems: manifest.scopedHeroItems, importManifest: manifest,
                    onCreateNew: handleCreateNew
                ) { row in
                    assign(type: type, row: row)
                }
            }
        case .related(let context):
            let captureDate = manifest.scopedCaptureDate
            PhotoRelatedDestinationList(
                context: context, createOption: manifest.createAlternative(for: context.option),
                captureDate: captureDate, heroItems: manifest.scopedHeroItems, importManifest: manifest
            ) { row in
                manifest.moveSelected(
                    to: context.option, source: context.source, destination: row, captureDate: captureDate)
                finish(title: row.title)
            } onCreate: { option in
                pushes.append(
                    PhotoAssignPush(
                        id: "create:\(option.id):\(context.source.id)",
                        kind: .create(.createRelated(option: option, source: context.source), prefill: [:])))
            }
        case .create(let mode, let prefill):
            PhotoRelatedCreateEditor(
                mode: mode, captureDate: manifest.scopedCaptureDate, heroItems: manifest.scopedHeroItems,
                importManifest: manifest,
                onDraft: { option, source, body in
                    manifest.stageCreate(option: option, source: source, body: body)
                    finish(
                        title: body["name"]?.stringValue ?? body["title"]?.stringValue
                            ?? option.descriptor.singular)
                }, embedded: true, prefill: prefill)
        }
    }

    // MARK: Assigning

    private func applySeed() {
        guard let seed, !appliedSeed else { return }
        appliedSeed = true
        pendingTitle = seed.row.title
        handle(seed.resolution, type: seed.type, row: seed.row, targeted: scope)
    }

    private func assign(source: EntityKey, row: EntityRow) {
        guard let type = manifest.sourceTypeOptions.first(where: { $0.source == source }) else {
            notice = "\(EntityCatalog[source].plural) can't hold photos."
            return
        }
        assign(type: type, row: row)
    }

    private func assign(type: PhotoSourceTypeOption, row: EntityRow) {
        let scope = scope
        guard !scope.isEmpty else {
            notice = "Select at least one photo above."
            return
        }
        manifest.selectPhotos(Array(scope))
        routeChoice = nil
        if let primary = type.options.first(where: { $0.route.choice == .primary }) ?? type.options.first {
            for requirement in manifest.ingressRequirements(for: primary, row: row, photoIDs: scope) {
                if case .singleImageOnly(let selected) = requirement {
                    notice =
                        "\(row.title) holds one photo and \(selected) are selected. Tap photos above to keep one."
                    return
                }
            }
        }
        pendingTitle = row.title
        // The photos this tap targets are frozen now: a strip edit while the lookup runs makes it
        // stale rather than committing other photos under this destination's name.
        let targeted = scope
        tasks.replace(
            with: Task {
                let resolution = await manifest.chooseSourceRecord(
                    type, row: row, client: appModel.client,
                    onPartialAssignment: { ids, title in
                        let assigned = manifest.assignedPendingIDs(in: ids)
                        if !assigned.isEmpty { onAssigned(assigned, title) }
                    })
                guard !Task.isCancelled else { return }
                handle(resolution, type: type, row: row, targeted: targeted)
            })
    }

    private func handle(
        _ resolution: PhotoSourceRecordResolution, type: PhotoSourceTypeOption, row: EntityRow,
        targeted: Set<String>
    ) {
        switch resolution {
        case .resolved:
            finish(title: row.title, targeted: targeted)
        case .busy:
            notice = "Cubby is still placing the last photos. Try again in a moment."
        case .stale:
            notice = "The selection changed. Tap a destination again."
        case .routePicker:
            pushes.removeAll()
            routeChoice = RouteChoice(type: type, row: row)
        case .replaceConfirmation(let option):
            replacement = ReplacementConfirmation(option: option, row: row)
        case .relatedChooser(let option, let page):
            pushes.append(
                PhotoAssignPush(
                    id: "related:\(option.id):\(row.id)",
                    kind: .related(PhotoRelatedContext(option: option, source: row, preloaded: page))))
        case .createEditor(let option):
            openCreate(.createRelated(option: option, source: row), option: option, source: row)
        }
    }

    private func chooseRoute(_ option: PhotoDestinationOption, source: EntityRow) {
        routeChoice = nil
        switch option.route.kind {
        case .createRelated:
            openCreate(.createRelated(option: option, source: source), option: option, source: source)
        case .existingRelated:
            pushes.append(
                PhotoAssignPush(
                    id: "related:\(option.id):\(source.id)",
                    kind: .related(PhotoRelatedContext(option: option, source: source))))
        case .`self`:
            if option.route.requiresReplaceConfirmation && source.imageURL != nil {
                replacement = ReplacementConfirmation(option: option, row: source)
            } else {
                manifest.moveSelected(to: option, row: source, decision: .prompted)
                finish(title: source.title)
            }
        case .createSelf:
            break
        }
    }

    /// Stages straight away when the form would only show optional fields; otherwise pushes it.
    private func openCreate(
        _ mode: PhotoRelatedCreateEditorMode, option: PhotoDestinationOption, source: EntityRow?
    ) {
        let captureDate = manifest.scopedCaptureDate
        if PhotoCreateForm.hasOnlyOptionalFields(option: option, source: source, captureDate: captureDate) {
            manifest.stageCreate(
                option: option, source: source,
                body: PhotoCreateForm.createPrefill(option: option, source: source, captureDate: captureDate))
            finish(title: source?.title ?? option.descriptor.singular)
        } else {
            pushes.append(
                PhotoAssignPush(
                    id: "create:\(option.id):\(source?.id ?? "self")", kind: .create(mode, prefill: [:])))
        }
    }

    private func createNew(_ option: PhotoDestinationOption, name: String) {
        guard !scope.isEmpty else {
            notice = "Select at least one photo above."
            return
        }
        manifest.selectPhotos(Array(scope))
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let titleKey = option.descriptor.fields.first { $0.key == "name" || $0.key == "title" }?.key
        var prefill: [String: JSONValue] = [:]
        if let titleKey, !trimmed.isEmpty { prefill[titleKey] = .string(trimmed) }
        pushes.append(
            PhotoAssignPush(
                id: "create:\(option.id):\(trimmed)",
                kind: .create(.createSelf(option: option), prefill: prefill)
            ))
    }

    private func handleCreateNew(_ affordance: PhotoNewRecordAffordance) {
        switch affordance {
        case .createSelf(let option):
            guard option.route.enabled else { return }
            openCreate(.createSelf(option: option), option: option, source: nil)
        case .createTarget(let candidates, let fallback):
            guard let type = candidates.first?.route.target ?? fallback?.route.target else { return }
            pushes.append(
                PhotoAssignPush(
                    id: "createTarget:\(type.rawValue)",
                    kind: .create(
                        .createTarget(
                            descriptor: EntityCatalog[type], candidates: candidates, fallback: fallback),
                        prefill: [:])))
        }
    }

    /// Hands the photos this tap assigned to the commit queue, then closes once nothing is left
    /// or narrows the strip to what still needs a destination. `targeted` is the scope frozen
    /// when an asynchronous lookup started (default: the current scope).
    private func finish(title: String, targeted: Set<String>? = nil) {
        let assigned = manifest.assignedPendingIDs(in: targeted ?? scope)
        pushes.removeAll()
        routeChoice = nil
        guard !assigned.isEmpty else { return }
        onAssigned(assigned, title)
        query = ""
        let remaining = manifest.pendingPhotoIDs.filter { !assigned.contains($0) }
        if remaining.isEmpty {
            onFinished()
        } else {
            manifest.selectPhotos(remaining)
        }
    }

    /// Hands the scope to a photo run with everything already prepared and staged, so the run
    /// never re-reads, re-analyzes or re-uploads a photo (staged images carry no network cost).
    private func sortWithCubby(_ handler: @escaping (PhotoImportRunBatch) -> Void) {
        let ids = scope
        guard !ids.isEmpty, !didHandOffSort else { return }
        let session = appModel.sessionGeneration
        tasks.startSort {
            let staged = await manifest.stagedImages().filter { ids.contains($0.key) }
            guard !Task.isCancelled, appModel.sessionGeneration == session, appModel.phase == .signedIn,
                scope == ids
            else { return }
            do {
                let flow = try appModel.makePhotoImportFlow()
                manifest.cancelAnalysis()
                let items = manifest.items.filter { ids.contains($0.id) }
                let prepared = manifest.preparedPhotos.filter { ids.contains($0.key) }
                flow.seed(prepared: prepared, staged: staged)
                didHandOffSort = true
                handler(PhotoImportRunBatch(items: items, flow: flow))
            } catch {
                notice = error.userMessage
            }
        }
    }

    private func search() async {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        // Another query's records must not stay tappable while this one waits.
        results = []
        searchError = nil
        searching = !trimmed.isEmpty
        guard searching else { return }
        // A superseded search, or a Retry the query has moved past, leaves the newer one's results
        // and spinner alone.
        func isCurrent() -> Bool {
            !Task.isCancelled && query.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed
        }
        do {
            try await Task.sleep(for: .milliseconds(250))
            let matches = try await PhotoRecordSearch.matches(
                query: trimmed, allowedSources: Set(manifest.sourceTypeOptions.map(\.source)),
                client: appModel.client)
            guard isCurrent() else { return }
            results = matches
        } catch {
            guard isCurrent() else { return }
            if !error.isCancellation { searchError = error.userMessage }
        }
        searching = false
    }
}

/// The scope strip: every photo in the batch; tapping one adds or removes it from what the next
/// tap assigns. Handed-off and committed photos show a check and can't be toggled.
private struct PhotoAssignStrip: View {
    @Bindable var manifest: PhotoImportManifest
    @ScaledMetric(relativeTo: .body) private var side = 64.0

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: CubbyTokens.Space.xs) {
                ForEach(manifest.items) { item in
                    let locked = manifest.isLocked(item.id)
                    let selected = !locked && manifest.selectedIDs.contains(item.id)
                    Button {
                        manifest.toggle(item.id)
                    } label: {
                        Image(decorative: item.preview, scale: 1)
                            .resizable()
                            .scaledToFill()
                            .frame(width: side, height: side)
                            .clipShape(.rect(cornerRadius: CubbyTokens.Radius.control))
                            .opacity(locked ? 0.45 : (selected ? 1 : 0.6))
                            .overlay {
                                RoundedRectangle(cornerRadius: CubbyTokens.Radius.control)
                                    .strokeBorder(selected ? CubbyTokens.interaction : .clear, lineWidth: 2)
                            }
                            .overlay(alignment: .bottomTrailing) {
                                if locked {
                                    Image(.success)
                                        .font(.caption)
                                        .foregroundStyle(.white, CubbyTokens.positive)
                                        .padding(CubbyTokens.Space.xs)
                                }
                            }
                    }
                    .buttonStyle(.plain)
                    .disabled(locked)
                    .accessibilityLabel(
                        item.capturedAt.map { DatePresentation.absolute($0) } ?? "Undated photo"
                    )
                    .accessibilityValue(locked ? "Added" : (selected ? "Included" : "Not included"))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("photos.assign.strip.\(item.id)")
                }
            }
            .padding(.vertical, CubbyTokens.Space.xs)
        }
        .scrollIndicators(.hidden)
        .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
    }
}

/// Upload state and the duplicate decision, on one quiet line under the strip.
private struct PhotoAssignStatusRow: View {
    @Bindable var manifest: PhotoImportManifest

    private var duplicateIDs: [String] {
        manifest.pendingPhotoIDs.filter { manifest.duplicateCandidates[$0] != nil }
    }

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Label(
                manifest.isEagerStaging ? "Uploading…" : "Choose a destination to finish",
                icon: manifest.isEagerStaging ? .upload : .attachment
            )
            .font(.caption)
            .foregroundStyle(CubbyTokens.graphiteSecondary)
            .accessibilityIdentifier("photos.assign.staging")
            Spacer(minLength: 0)
            if !manifest.isResumingImage && !duplicateIDs.isEmpty { duplicateMenu }
        }
    }

    private var duplicateMenu: some View {
        let ids = duplicateIDs
        let decisions = Set(ids.map { manifest.duplicateSelection($0).map(Self.label) ?? "Automatic" })
        return Menu {
            Button("Use the existing Cubby images") {
                for id in ids {
                    if let first = manifest.duplicateCandidates[id]?.first {
                        manifest.chooseExisting(first.id, for: id)
                    }
                }
            }
            Button("Add as separate images") { for id in ids { manifest.chooseNew(for: id) } }
        } label: {
            Label(
                "\(ids.count) already in Cubby · \(decisions.count == 1 ? decisions.first ?? "Automatic" : "Mixed")",
                icon: .photos)
        }
        .font(.caption)
        .accessibilityIdentifier("photos.assign.duplicates")
    }

    private static func label(_ decision: PhotoDuplicateDecision) -> String {
        switch decision {
        case .reuse: "Using existing"
        case .keepBoth: "Adding separately"
        }
    }
}

/// One tappable destination: the shared record row, why it is offered, and a 1-tap Assign.
private struct PhotoAssignRecordRow: View {
    let key: EntityKey
    let row: EntityRow
    let note: EntityRowView.Note
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            EntityRowView(
                key: key, row: row, photoMode: true, note: note, accessory: .action("Assign"))
        }
        .buttonStyle(.plain)
        .recordListRowInsets()
        .accessibilityHint("Assigns the photos to \(row.title)")
    }
}

private struct PhotoAssignActionLabel: View {
    let title: String
    let detail: String
    let icon: CubbyIcon

    var body: some View {
        HStack(spacing: CubbyTokens.Space.md) {
            Image(icon).cubbyIconSlot(width: 24)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(title)
                Text(detail).font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}
