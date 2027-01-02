import CubbyAppServices
import CubbyKit
import Foundation
import Observation
import Photos

@MainActor
@Observable
package final class PhotoImportManifest {
    package let items: [PhotoSelectionItem]
    package var selectedIDs: Set<String>
    /// The hero's current item. Preview focus is independent of the batch assignment selection.
    package var focusedItemID: String?
    var assignments: [String: PhotoDestinationAssignment] = [:]
    var manuallyAssignedIDs: Set<String> = []
    var assignmentRevision = 0
    /// What the member said a photo is. Matching for it then stays inside that scope; a photo
    /// without an entry follows Cubby's guess, which never rules a type out.
    package internal(set) var typeScopes: [String: PhotoTypeScope] = [:]
    /// Meal placement (`PhotoImportManifest+Plan`), on only where the member reviews a plan
    /// before anything is saved.
    var plansMeals = false
    package internal(set) var mealWindow = PhotoMealWindow.idle
    @ObservationIgnored var mealCaptureZones: [String: TimeZone] = [:]
    var foodConfidence: [String: Double] = [:]
    var classifiedIDs: Set<String> = []
    var automaticMealIDs: Set<String> = []
    /// Recorded meals the member can choose when automatic placement held a photo back.
    package internal(set) var mealChoices: [String: [EntityRow]] = [:]
    /// Keeps a proposed new meal's identity across re-plans, and distinct from other batches'.
    let planID = UUID().uuidString
    /// The new-meal draft each photo last had, so a sitting keeps its draft when photos join or leave.
    @ObservationIgnored var newMealKeys: [String: String] = [:]
    private var planTask: Task<Void, Never>?
    private var hasCheckedIdentity = false
    /// Bytes sent for this selection, whichever caller started the upload.
    package private(set) var uploads = PhotoUploadMeter()
    @ObservationIgnored private let uploadEvents = PhotoUploadEvents()
    /// Hand-offs still staging from this selection's uploads.
    private var uploadHandOffs: Set<UUID> = []
    /// The sheet closed while hand-offs were staging; the last one to end stops the rest.
    private var stopsStagingAfterHandOffs = false
    package private(set) var isCommitting = false
    package private(set) var isResolvingSourceRecord = false
    package private(set) var analysisState: PhotoImportAnalysisState = .idle
    package private(set) var progress = "Preparing…"
    package private(set) var errorMessage: String?
    package private(set) var hasCommitted = false
    package internal(set) var suggestedSourceTypes: [String: EntityKey] = [:]
    package internal(set) var suggestedSourceRecords: [String: EntityRow] = [:]
    package private(set) var foundationModelSummary: String?
    package private(set) var analysisLog: [PhotoAnalysisLogEntry] = []
    package private(set) var commitRequiresReview = false
    package private(set) var duplicateCandidates: [String: [DedupCandidate]] = [:]
    /// Every destination with evidence, best first across types, each with its reason label.
    package private(set) var rankedSuggestions: [RankedPhotoSuggestion] = []
    /// Bumped whenever analysis republishes suggestions (types, ranked destinations, automatic
    /// assignments), so a view can key re-reads of derived state off one value.
    package internal(set) var analysisRevision = 0
    /// Camera-supplied context. It only biases suggestions; it never assigns on its own.
    package var captureContext = PhotoCaptureContext()
    /// Photos whose commit the server confirmed. Locked from further edits.
    package private(set) var committedPhotoIDs: Set<String> = []
    /// Photos frozen into a `PendingPhotoCommitQueue` job (`makePendingCommit`). Locked until the
    /// queue confirms (`markCommitted`) or the member undoes (`restoreHandedOff`).
    package internal(set) var handedOffPhotoIDs: Set<String> = []
    var photoEvidence: [String: PhotoSuggestionEngine.PhotoEvidence] = [:]
    private var staging: PhotoStagingSession?
    private var eagerStagingTask: Task<Void, Never>?
    private var eagerStagingGeneration = UUID()
    private var preparation: (ids: Set<String>, task: Task<Void, any Error>)?
    /// The photo ids of the commit `checkCommitStatus` reconciles.
    private var lastCommitScope: Set<String> = []
    private var duplicateDecisions: [String: PhotoDuplicateDecision] = [:]
    var analysisGeneration = UUID()
    var undoSnapshot: [PhotoUndoAssignment] = []
    package weak var undoManager: UndoManager?
    var prepared: [String: (PhotoFile, PhotoLocalAnalysis)] = [:]
    private var transaction: PhotoImportTransaction?
    private var analysisTask: Task<Void, Never>?
    private var nextAnalysisLogID = 0
    /// One `cloudIdentifierMappings` result per local identifier, resolved at most once per
    /// manifest lifetime (`libraryMetadata(for:files:)`) — PhotoKit documents the lookup as
    /// expensive, so this is never repeated per item or per `prepareIfNeeded` pass. An empty
    /// string marks "looked up, no cloud identifier" so a miss is not retried.
    private var cloudIdentifierCache: [String: String] = [:]
    private let analysisStore: PhotoAnalysisStore
    private let activityCenter: BackgroundActivityCenter?
    /// Stable for the manifest's lifetime so a retry (`checkCommitStatus`) after a review-required
    /// failure resumes the same device-local activity rather than starting a second one.
    private let uploadActivityID = UUID().uuidString

    /// Camera selection can open before the photo subsystem has a persistent cache.
    package init(
        items: [PhotoSelectionItem],
        analysisStore: PhotoAnalysisStore = PhotoImportManifest.ephemeralAnalysisStore(),
        activityCenter: BackgroundActivityCenter? = nil
    ) {
        self.items = items
        self.analysisStore = analysisStore
        self.activityCenter = activityCenter
        let focused = items.first?.id
        focusedItemID = focused
        selectedIDs = Set(items.map(\.id))
        uploadEvents.publish { [weak self] meter in self?.uploads = meter }
    }

    private static func ephemeralAnalysisStore() -> PhotoAnalysisStore {
        // An in-memory `ModelContainer` has no realistic failure mode on this codebase's target
        // platforms; if this ever throws, the SwiftData runtime itself is broken.
        try! PhotoAnalysisStore.make(inMemory: true)
    }

    package func selectPhotos(_ ids: [String]) {
        guard !isCommitting else { return }
        // A lookup still running was asked about the photos selected before.
        assignmentRevision += 1
        selectedIDs = editable(Set(ids).intersection(items.map(\.id)))
        focusedItemID = items.first(where: { selectedIDs.contains($0.id) })?.id
    }

    /// `plansMeals` places food photos on meals as soon as the meals load, ahead of the slower
    /// text and image comparison. It stays on for later runs of the same manifest.
    package func startAnalysis(client: CubbyClient, matches: PhotoMatchStore, plansMeals: Bool = false) {
        analysisTask?.cancel()
        planTask?.cancel()
        let generation = UUID()
        analysisGeneration = generation
        analysisState = .idle
        if plansMeals { self.plansMeals = true }
        planTask =
            self.plansMeals
            ? Task { [weak self] in await self?.planMeals(client: client, generation: generation) } : nil
        analysisTask = Task { [weak self] in
            await self?.analyze(client: client, matches: matches, generation: generation)
        }
    }

    package func cancelAnalysis() {
        analysisTask?.cancel()
        analysisTask = nil
        planTask?.cancel()
        planTask = nil
        analysisGeneration = UUID()
        if analysisState.isRunning { analysisState = .idle }
    }

    /// `createSelf` is never a "pick an existing record" option (there is no record to pick) —
    /// it is the type's "New <singular>" affordance, surfaced separately by
    /// `createSelfOption(for:)`/`createTargetOptions(for:)` and rendered by `PhotoEntityChooser`.
    package var destinationOptions: [PhotoDestinationOption] {
        PhotoImportCatalog.ingressRoutes
            .filter { $0.storage != nil && $0.kind != .createSelf }
            .map { PhotoDestinationOption(route: $0, descriptor: EntityCatalog[$0.target]) }
            .sorted { $0.menuTitle < $1.menuTitle }
    }

    /// The manifest's own-record creation route for `type`. Every entity declares exactly one
    /// (8b, compiler-enforced) — enabled, or explicitly disabled with a reason — so this is the
    /// type's "New <singular>" affordance regardless of whether it also has other routes.
    package static func createSelfOption(for type: EntityKey) -> PhotoDestinationOption? {
        PhotoImportCatalog.ingressRoutes
            .first { $0.kind == .createSelf && $0.target == type }
            .map { PhotoDestinationOption(route: $0, descriptor: EntityCatalog[$0.target]) }
    }

    /// `createRelated` routes from other sources that create `type` as their target (Garden
    /// entry ← Location/Planting, Meal ← Recipe): the same "New <singular>" row surfaces these as
    /// alternate ways to create `type`, distinguished by which source reference the user fills in.
    package static func createTargetOptions(for type: EntityKey) -> [PhotoDestinationOption] {
        PhotoImportCatalog.ingressRoutes
            .filter { $0.kind == .createRelated && $0.target == type }
            .map { PhotoDestinationOption(route: $0, descriptor: EntityCatalog[$0.target]) }
    }

    /// Natural source types are unique even when one type has several storage routes.
    /// The catalog is generated from the manifest; callers must not build an entity roster here.
    package var sourceTypeOptions: [PhotoSourceTypeOption] {
        let routes = destinationOptions.reduce(into: [EntityKey: [PhotoDestinationOption]]()) {
            $0[$1.route.source, default: []].append($1)
        }
        // The suggested type, then types in order of their best ranked destination, then Product
        // as the everyday default, then the rest alphabetically. Product never outranks evidence.
        let suggested = selectedSuggestedSourceType
        var evidenceRank: [EntityKey: Int] = [:]
        for suggestion in rankedSuggestions where evidenceRank[suggestion.source] == nil {
            evidenceRank[suggestion.source] = evidenceRank.count
        }
        func rank(_ key: EntityKey) -> (Int, Int) {
            if key == suggested { return (0, 0) }
            if let index = evidenceRank[key] { return (1, index) }
            return key == .product ? (2, 0) : (3, 0)
        }
        return routes.sorted {
            let left = rank($0.key)
            let right = rank($1.key)
            return left == right
                ? EntityCatalog[$0.key].plural < EntityCatalog[$1.key].plural : left < right
        }.map { PhotoSourceTypeOption(source: $0.key, options: $0.value) }
    }

    package var selectedItems: [PhotoSelectionItem] {
        items.filter { selectedIDs.contains($0.id) }
    }

    /// What a pushed chooser/editor shows above its list: only the photos the pick will apply
    /// to, with the focused one first so the hero opens on it rather than on the batch's first
    /// photo. Falls back to the whole batch when nothing is selected.
    package var scopedHeroItems: [PhotoSelectionItem] {
        let scoped = selectedItems.isEmpty ? items : selectedItems
        guard let focusedItemID, let index = scoped.firstIndex(where: { $0.id == focusedItemID }),
            index != 0
        else { return scoped }
        var ordered = scoped
        ordered.insert(ordered.remove(at: index), at: 0)
        return ordered
    }

    /// The capture date every editor/stage call site prefills from — `scopedHeroItems`, not
    /// `selectedItems`, so an emptied selection (deselect, an auto-assign, the analyzer) still
    /// falls back to the whole batch instead of losing the date entirely (A1: the observed-date
    /// bug was every call site reading `selectedItems.compactMap(\.capturedAt).min()` with no
    /// such fallback).
    package var scopedCaptureDate: Date? {
        scopedHeroItems.compactMap(\.capturedAt).min()
    }

    package var needsDestination: [String] {
        items.map(\.id).filter { assignments[$0] == nil }
    }

    package var selectedSuggestedSourceType: EntityKey? {
        Self.preferredSourceType(selectedIDs: selectedIDs, suggestions: suggestedSourceTypes)
    }

    package var selectedSuggestedSource: PhotoSuggestedSource? {
        guard let source = selectedSuggestedSourceType else { return nil }
        let rows = selectedIDs.compactMap { suggestedSourceRecords[$0] }
        guard let first = rows.first, rows.count == selectedIDs.count,
            Set(rows.map(\.id)).count == 1,
            let type = sourceTypeOptions.first(where: { $0.source == source })
        else { return nil }
        return PhotoSuggestedSource(type: type, row: first)
    }

    package static func preferredSourceType(
        selectedIDs: Set<String>, suggestions: [String: EntityKey]
    ) -> EntityKey? {
        let values = Set(selectedIDs.compactMap { suggestions[$0] })
        return values.count == 1 && selectedIDs.allSatisfy { suggestions[$0] != nil }
            ? values.first : nil
    }

    package var groups: [PhotoImportGroup] {
        Dictionary(
            grouping: items.compactMap { item -> (PhotoSelectionItem, PhotoDestinationAssignment)? in
                guard let assignment = assignments[item.id] else { return nil }
                return (item, assignment)
            }, by: { $0.1.id }
        ).values.map { values in
            let first = values[0]
            return PhotoImportGroup(
                id: first.1.id,
                title: first.1.title,
                evidence: first.1.evidence,
                photoIDs: values.map { $0.0.id },
                source: first.1.source?.entity,
                sourceRow: first.1.sourceRow,
                decision: first.1.decision,
                target: first.1.route?.target,
                isNew: first.1.createDraft != nil,
                newDay: first.1.createDraft?.body["date"]?.stringValue,
                holdsMany: first.1.route?.append ?? true)
        }.sorted { $0.title < $1.title }
    }

    /// Duplicate matches never block: an undecided duplicate commits as `.automatic` (the
    /// server reuses an exact-SHA image and adds anything else as new).
    package var canCommit: Bool {
        !pendingPhotoIDs.isEmpty && needsDestination.isEmpty
            && !isCommitting && !hasCommitted && !commitRequiresReview
    }

    /// Photos still to commit: neither committed nor handed to the pending commit queue.
    package var pendingPhotoIDs: [String] {
        items.map(\.id).filter { !isLocked($0) }
    }

    package func isLocked(_ photoID: String) -> Bool {
        committedPhotoIDs.contains(photoID) || handedOffPhotoIDs.contains(photoID)
    }

    func editable(_ ids: Set<String>) -> Set<String> {
        ids.filter { !isLocked($0) }
    }

    package var canUndo: Bool { !undoSnapshot.isEmpty }

    package func createAlternative(for option: PhotoDestinationOption) -> PhotoDestinationOption? {
        guard option.route.kind == .existingRelated else { return nil }
        return relatedPair(for: option)?.create
    }

    /// The existing and create routes for the same source, target and relation path.
    private func relatedPair(
        for option: PhotoDestinationOption
    ) -> (existing: PhotoDestinationOption, create: PhotoDestinationOption)? {
        let route = option.route
        guard route.kind == .existingRelated || route.kind == .createRelated else { return nil }
        guard
            let other = destinationOptions.first(where: {
                $0.route.kind == (route.kind == .existingRelated ? .createRelated : .existingRelated)
                    && $0.route.source == route.source
                    && $0.route.target == route.target
                    && $0.route.relationPath == route.relationPath
            })
        else { return nil }
        return route.kind == .existingRelated ? (option, other) : (other, option)
    }

    /// The routing policy's related-record lookup for an existing/create pair's "existing" side:
    /// the target's relation filter keyed to the source record, plus the capture-date range
    /// `PhotoEntityChooserModel` already derives for the target descriptor. Shared by the manual
    /// "Choose existing" chooser (`PhotoRelatedDestinationList.relatedSource`) and `chooseSourceRecord`'s
    /// auto-resolve so a same-day match reads identically from both paths. `nil` when the target
    /// has no filter keyed to the source entity — the caller falls back to the bounded
    /// relationship-page walk.
    package static func findRelated(
        option: PhotoDestinationOption, source: EntityRow, captureDate: Date?,
        client: CubbyClient, page: Int = 1, pageSize: Int = 25
    ) async throws -> ListPage<EntityRow>? {
        let descriptor = option.descriptor
        guard
            let relation = descriptor.filters.first(where: { $0.targetEntity == option.route.source }),
            case .param(let name) = relation.wire
        else { return nil }
        var filters = EntityFilterState()
        filters.set([source.id], for: name)
        let semanticDateKey = PhotoEntityChooserModel.semanticDateKey(for: descriptor)
        if let captureDate {
            let dateFilters = PhotoEntityChooserModel.captureDateFilters(
                descriptor: descriptor, key: semanticDateKey, captureDate: captureDate)
            for filterName in dateFilters.names {
                if let value = dateFilters[filterName] { filters.set(value, for: filterName) }
            }
        }
        return try await client.list(
            descriptor, page: page, pageSize: pageSize,
            sort: PhotoEntityChooserModel.newestFirst(semanticDateKey, for: descriptor), filters: filters)
    }

    /// What sending photos of this type somewhere needs from the member before it can commit, so
    /// a caller asks up front instead of discovering it at commit time.
    package func ingressRequirements(for type: PhotoSourceTypeOption) -> [PhotoIngressRequirement] {
        var requirements: [PhotoIngressRequirement] = []
        if type.options.contains(where: { $0.route.choice == .prompt }) { requirements.append(.chooseRoute) }
        // Ingredient, Financial transaction: no storage of their own, only a related record's.
        let enabled = type.options.filter(\.route.enabled)
        if !enabled.isEmpty, enabled.allSatisfy({ $0.route.kind == .existingRelated }) {
            requirements.append(.relatedOnly)
        }
        return requirements
    }

    /// What one route needs for `photoIDs` (default: the scoped photos) and the picked `row`.
    package func ingressRequirements(
        for option: PhotoDestinationOption, row: EntityRow?, photoIDs: Set<String>? = nil
    ) -> [PhotoIngressRequirement] {
        let scope = photoIDs.map { ids in items.filter { ids.contains($0.id) } } ?? scopedHeroItems
        var requirements: [PhotoIngressRequirement] = []
        if option.route.choice == .prompt { requirements.append(.chooseRoute) }
        if !option.route.append {
            // A cover or logo holds exactly one image.
            if scope.count > 1 { requirements.append(.singleImageOnly(selected: scope.count)) }
            if option.route.requiresReplaceConfirmation, row?.imageURL != nil {
                requirements.append(.confirmReplacement)
            }
        }
        if option.route.bindings.contains(where: { $0.source == .captureDate }) {
            let undated = scope.filter { $0.capturedAt == nil }.map(\.id)
            if !undated.isEmpty { requirements.append(.captureDate(photoIDs: undated)) }
        }
        return requirements
    }

    /// Routes a tapped source record to its destination. A source type with a `.prompt` route
    /// always asks (that is what `.prompt` means); otherwise the manifest tries the `.primary`
    /// route, auto-resolving an existing/create pair via `findRelated` so a same-day match (say,
    /// an existing Garden Entry) attaches without an extra tap. Ambiguous or unpaired routes fall
    /// back to the interactive picker/chooser/editor a person would reach manually.
    package func chooseSourceRecord(
        _ type: PhotoSourceTypeOption, row: EntityRow, client: CubbyClient,
        onPartialAssignment: ((Set<String>, String) -> Void)? = nil
    ) async -> PhotoSourceRecordResolution {
        guard !isResolvingSourceRecord, !isCommitting, !hasCommitted, !commitRequiresReview else {
            return .busy
        }
        if type.options.contains(where: { $0.route.choice == .prompt }) {
            return .routePicker
        }
        // 8a: a route's `primaryWhen` (at most one per source, compiler-enforced) outranks the
        // unconditional `.primary` when the picked record's field matches one of its values —
        // e.g. a raised-bed Location routes to the Garden Entry route instead of its own gallery.
        guard let primary = type.primaryOption(for: row, fallbackToFirst: true) else {
            return .routePicker
        }
        // Developer overlays: the decision this automatic resolution records, shared by
        // every branch below regardless of which physical route (self, existing, create) it ends
        // up taking — `primary`'s predicate/choice is what determined the pick either way.
        let decision = Self.automaticDecision(route: primary.route, row: row)

        let captureDate = scopedCaptureDate

        if let pair = relatedPair(for: primary) {
            let scope = selectedItems
            let revision = assignmentRevision
            isResolvingSourceRecord = true
            defer { isResolvingSourceRecord = false }
            let days = Dictionary(grouping: scope) {
                $0.capturedAt.map(HouseholdDay.string(for:)) ?? "undated"
            }
            var resolved: [(ids: Set<String>, date: Date?, destination: EntityRow?)] = []
            var pending: [(ids: Set<String>, resolution: PhotoSourceRecordResolution)] = []
            for day in days.keys.sorted() {
                guard let photos = days[day] else { continue }
                let ids = Set(photos.map(\.id))
                let date = photos.compactMap(\.capturedAt).min()
                do {
                    let page = try await Self.findRelated(
                        option: pair.existing, source: row, captureDate: date, client: client)
                    guard assignmentRevision == revision, !isCommitting, !hasCommitted,
                        !commitRequiresReview, !Task.isCancelled
                    else { return .stale }
                    if date == nil, let page, !page.items.isEmpty {
                        // No capture day: a lone related record is not same-day evidence.
                        pending.append((ids, .relatedChooser(option: pair.existing, page: page)))
                    } else if let page, !page.meta.hasNextPage, page.items.count == 1 {
                        resolved.append((ids, date, page.items[0]))
                    } else if page == nil || (page?.items.isEmpty == true && page?.meta.hasNextPage == false)
                    {
                        if PhotoCreateForm.hasOnlyOptionalFields(
                            option: pair.create, source: row, captureDate: date)
                        {
                            resolved.append((ids, date, nil))
                        } else {
                            pending.append((ids, .createEditor(option: pair.create)))
                        }
                    } else {
                        pending.append((ids, .relatedChooser(option: pair.existing, page: page)))
                    }
                } catch {
                    guard assignmentRevision == revision, !isCommitting, !hasCommitted,
                        !commitRequiresReview, !Task.isCancelled
                    else { return .stale }
                    Diagnostics.report(error, context: "photos.manifest.findRelated")
                    pending.append((ids, .relatedChooser(option: pair.existing, page: nil)))
                }
            }
            // Look up every day before staging. A failed or ambiguous day must neither hide later
            // safe matches nor become a member choice that prevents subsequent automatic recovery.
            let assignedIDs = resolved.reduce(into: Set<String>()) { $0.formUnion($1.ids) }
            if !assignedIDs.isEmpty { rememberMove(photoIDs: assignedIDs) }
            for result in resolved {
                if let destination = result.destination {
                    moveSelected(
                        to: pair.existing, source: row, destination: destination,
                        captureDate: result.date, decision: .existingSameDay(count: 1),
                        photoIDs: result.ids, recordUndo: false)
                } else {
                    stageCreate(
                        option: pair.create, source: row,
                        body: PhotoCreateForm.createPrefill(
                            option: pair.create, source: row, captureDate: result.date),
                        photoIDs: result.ids, decision: decision, automatic: true)
                }
            }
            if let first = pending.first {
                selectPhotos(Array(first.ids))
                for result in resolved {
                    onPartialAssignment?(result.ids, result.destination?.title ?? row.title)
                }
                return first.resolution
            }
            advanceFocusAfterAssignment()
            return .resolved
        }

        switch primary.route.kind {
        case .`self`:
            if primary.route.requiresReplaceConfirmation, row.imageURL != nil {
                return .replaceConfirmation(option: primary)
            }
            moveSelected(to: primary, row: row, decision: decision)
            return .resolved
        case .createRelated:
            return stageOrOpenCreateEditor(primary, source: row, captureDate: captureDate, decision: decision)
        case .existingRelated:
            return .relatedChooser(option: primary, page: nil)
        case .createSelf:
            // Unreachable: `type.options` excludes `createSelf` (see `destinationOptions`); fail
            // safe to the picker rather than staging a self-creation against a chosen source row.
            return .routePicker
        }
    }

    /// The route decision to record for an automatic pick: `primaryWhen` when its predicate
    /// matched `row`'s field, else the plain unconditional `.primary` choice. Shared by
    /// `chooseSourceRecord`'s auto-resolve and the background analyzer's `apply` so the review
    /// sheet's decision reason reads identically from both paths.
    private static func automaticDecision(route: PhotoIngressRoute, row: EntityRow) -> PhotoRouteDecision {
        if let predicate = route.primaryWhen, let value = row.raw.recordValue(predicate.field)?.stringValue,
            predicate.values.contains(value)
        {
            return .automaticConditional(field: predicate.field, value: value)
        }
        return .automaticPrimary
    }

    private func stageOrOpenCreateEditor(
        _ option: PhotoDestinationOption, source: EntityRow, captureDate: Date?,
        decision: PhotoRouteDecision
    ) -> PhotoSourceRecordResolution {
        // Undated photos never borrow a dated photo's day for a capture-date binding. When the
        // date is required, the dated ones go ahead on their own days and the undated ones are
        // left selected for the editor, where (no capture date in scope) the member enters it.
        // An optional date just stays empty for them (`stageCreate` drops a borrowed day).
        if option.route.bindings.contains(where: { $0.source == .captureDate }),
            !PhotoCreateForm.hasOnlyOptionalFields(option: option, source: source, captureDate: nil)
        {
            let scope = selectedItems.filter { !isLocked($0.id) }
            let undated = scope.filter { $0.capturedAt == nil }.map(\.id)
            let dated = scope.filter { $0.capturedAt != nil }
            if !undated.isEmpty, !dated.isEmpty {
                guard
                    PhotoCreateForm.hasOnlyOptionalFields(
                        option: option, source: source, captureDate: dated.compactMap(\.capturedAt).min())
                else {
                    selectPhotos(dated.map(\.id))
                    return .createEditor(option: option)
                }
                stageCreate(
                    option: option, source: source,
                    body: PhotoCreateForm.createPrefill(option: option, source: source, captureDate: nil),
                    photoIDs: Set(dated.map(\.id)), decision: decision)
                selectPhotos(undated)
                return .createEditor(option: option)
            }
        }
        if PhotoCreateForm.hasOnlyOptionalFields(
            option: option, source: source, captureDate: captureDate)
        {
            stageCreate(
                option: option, source: source,
                body: PhotoCreateForm.createPrefill(
                    option: option, source: source, captureDate: captureDate),
                decision: decision)
            return .resolved
        }
        return .createEditor(option: option)
    }

    /// Test-observable accessor for a staged create draft's body. Production code reads bodies
    /// only through `makeBatch()` at commit time.
    package func createDraftBody(for photoID: String) -> [String: JSONValue]? {
        assignments[photoID]?.createDraft?.body
    }

    /// Exercises the same automatic routing and preservation fences as the analysis pipeline.
    package func applyRoutingDecisions(
        _ decisions: [PhotoRoutingDecision], candidates: [String: Candidate], client: CubbyClient
    ) async {
        await apply(
            decisions: decisions, candidates: candidates, generation: analysisGeneration, client: client)
    }

    private func analyze(client: CubbyClient, matches: PhotoMatchStore, generation: UUID) async {
        guard analysisGeneration == generation, !Task.isCancelled else { return }
        analysisLog = []
        nextAnalysisLogID = 0
        appendAnalysisLog(
            "Started on-device analysis",
            detail: "\(items.count) photo\(items.count == 1 ? "" : "s")",
            kind: .progress)
        analysisState = .running("Preparing selected photos…")
        do {
            try await prepareIfNeeded()
            guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
            for item in items {
                guard let analysis = prepared[item.id]?.1 else { continue }
                appendAnalysisLog(
                    "Vision finished for \(photoLabel(item.id))",
                    detail: analysisLogSummary(analysis), photoID: item.id, kind: .progress)
                guard typeScopes[item.id] == nil else { continue }
                if let suggestion = suggestedSource(for: analysis) {
                    suggestedSourceTypes[item.id] = suggestion.source
                    appendAnalysisLog(
                        "Type suggestion: \(EntityCatalog[suggestion.source].plural)",
                        detail: suggestion.label, photoID: item.id, kind: .decision)
                } else {
                    appendAnalysisLog(
                        "No confident type suggestion",
                        detail: "Manual assignment remains available.", photoID: item.id,
                        kind: .abstention)
                }
            }
            analysisRevision += 1
            // Full analysis can rule a meal out (a barcode) or find food the thumbnail missed.
            placeMeals()
            if !hasCheckedIdentity { analysisState = .running("Checking for duplicates…") }
            let queries = preparedHashQueries
            // A recent run can have added images since this store was last loaded. A failed
            // refresh still lets the existing matcher use the index already on this device.
            if matches.hasIndex, !hasCheckedIdentity {
                analysisState = .running("Refreshing Cubby photos…")
                await matches.refresh(
                    client: client, priorityIDs: Set(items.map(\.id)), scheduleRepair: false)
                guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
            }
            do {
                // A type change reruns matching, but the photos' bytes haven't changed.
                try await matches.check(
                    hasCheckedIdentity ? [] : items,
                    client: client,
                    preparedQueries: queries,
                    refreshIndex: false
                ) { [weak self] status in
                    guard let self, self.analysisGeneration == generation else { return }
                    self.analysisState = .running(status)
                }
                guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
                for item in items {
                    let candidates = Self.uniqueCandidates(matches.storedCandidates(for: item.id))
                    duplicateCandidates[item.id] = candidates.isEmpty ? nil : candidates
                    if !candidates.isEmpty {
                        let duplicateDescription =
                            "\(candidates.count) existing image match"
                            + (candidates.count == 1 ? "" : "es")
                        appendAnalysisLog(
                            "Possible duplicate for \(photoLabel(item.id))",
                            detail: duplicateDescription,
                            photoID: item.id, kind: .decision)
                    }
                }
                hasCheckedIdentity = true
            } catch is CancellationError {
                throw CancellationError()
            } catch {
                Diagnostics.report(error, context: "photos.manifest.identity")
            }
            analysisState = .running("Searching Cubby records…")
            // Photos the meal plan settles need no text search or image comparison.
            await planTask?.value
            guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
            let unsettled = Set(needsDestination).intersection(pendingPhotoIDs)
            var candidates = await loadCandidates(client: client, matches: matches, searching: unsettled)
            guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
            guard !candidates.isEmpty else {
                publishSuggestions([:], candidates: [])
                appendAnalysisLog(
                    "No Cubby records matched this batch",
                    detail: "On-device Vision results are preserved; choose a destination manually.",
                    kind: .abstention)
                analysisState = .complete
                return
            }
            let candidateCounts = Dictionary(grouping: candidates, by: { $0.option.route.source })
                .map { "\(EntityCatalog[$0.key].plural): \($0.value.count)" }
                .sorted()
                .joined(separator: " · ")
            appendAnalysisLog(
                "Loaded Cubby record candidates", detail: candidateCounts, kind: .progress)

            // Score without visual evidence first: related-record lookups and the visual matcher
            // both spend network on the best-scored candidates only, never insertion order.
            var scores = scoreCandidates(candidates)
            func bestFirst() -> [Candidate] {
                PhotoSuggestionEngine.rank(
                    scores.filter { unsettled.contains($0.key) }, candidates: candidates
                ).map(\.candidate)
            }
            var order = bestFirst()
            if await addRelatedEvidence(to: &candidates, order: order, client: client) {
                guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
                scores = scoreCandidates(candidates)
                order = bestFirst()
            }
            analysisState = .running("Comparing with existing photos…")
            let visual = await PhotoVisualEvidenceMatcher().evaluate(
                analyses: prepared.filter { unsettled.contains($0.key) }.mapValues(\.1),
                candidates: order.compactMap { candidate in
                    guard let source = candidate.routing.sourceEntity,
                        let sourceID = candidate.routing.sourceID
                    else { return nil }
                    return PhotoVisualEvidenceCandidate(
                        id: candidate.routing.id, source: source, sourceID: sourceID, row: candidate.row)
                },
                client: client)
            guard analysisGeneration == generation, !Task.isCancelled else {
                throw CancellationError()
            }
            for photoID in photoEvidence.keys {
                photoEvidence[photoID]?.visual = visual.similarities[photoID] ?? [:]
                photoEvidence[photoID]?.visualWinner = visual.winners[photoID]?.candidateID
            }
            scores = scoreCandidates(candidates)
            publishSuggestions(scores, candidates: candidates)

            let byID = Dictionary(
                candidates.map { ($0.routing.id, $0) }, uniquingKeysWith: { first, _ in first })
            let evidence = items.compactMap { item -> PhotoRoutingEvidence? in
                guard let analysis = prepared[item.id]?.1, let photoScores = scores[item.id] else {
                    return nil
                }
                return PhotoSuggestionEngine.routing(
                    photoID: item.id,
                    summary: evidenceSummary(
                        analysis, authoritativeOwners: photoEvidence[item.id]?.strongOwners.sorted() ?? [],
                        visualMatch: visual.winners[item.id], candidates: candidates),
                    scores: photoScores, candidates: byID)
            }
            // Foundation Models only ever sees each ambiguous photo's own top-5 allowlist.
            let allowedIDs = Set(evidence.flatMap(\.allowedCandidateIDs))
            let routingCandidates = candidates.filter { allowedIDs.contains($0.routing.id) }.map(\.routing)
            let reranker = PhotoSemanticReranker()
            // Publish deterministic decisions before optional Foundation Models work begins.
            let deterministic = reranker.deterministic(evidence: evidence, candidates: routingCandidates)
            appendDecisionLog(
                deterministic, candidates: byID, stage: "Deterministic routing")
            await apply(
                decisions: deterministic, candidates: byID, generation: generation, client: client)
            guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
            // The model only settles what evidence couldn't, never a meal the member must pick.
            let open = evidence.filter { assignments[$0.photoID] == nil && !isMealPhoto($0.photoID) }
            analysisState = .running("Refining suggestions on this device…")
            appendAnalysisLog(
                "Foundation Models refinement started",
                detail:
                    "\(open.filter(\.isAmbiguous).count) ambiguous photos · \(routingCandidates.count) allowed candidates",
                kind: .progress)
            let result = try await reranker.rerank(evidence: open, candidates: routingCandidates)
            guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
            foundationModelSummary = Self.foundationModelSummary(result.modelStatus)
            appendAnalysisLog(
                foundationModelSummary ?? "Foundation Models refinement finished",
                detail: Self.foundationModelLogDetail(result.modelStatus),
                kind: [.used, .notNeeded].contains(result.modelStatus) ? .decision : .fallback)
            appendDecisionLog(
                result.decisions, candidates: byID, stage: "Final routing")
            await apply(decisions: result.decisions, candidates: byID, generation: generation, client: client)
            guard analysisGeneration == generation, !Task.isCancelled else { throw CancellationError() }
            analysisState = .complete
            appendAnalysisLog(
                "Analysis complete",
                detail: "\(suggestedSourceTypes.count) of \(items.count) photos received a type suggestion.",
                kind: .progress)
        } catch is CancellationError {
            if !Task.isCancelled, analysisGeneration == generation {
                analysisState = .idle
                appendAnalysisLog("Analysis stopped", kind: .fallback)
            }
            return
        } catch {
            if analysisGeneration != generation { return }
            analysisState = .failed(
                "Analysis couldn’t finish. Retry, or choose a destination manually.")
            appendAnalysisLog(
                // device-error-ok: on-device analysis
                "Analysis failed", detail: error.localizedDescription, kind: .error)
            Diagnostics.report(error, context: "photos.manifest.analysis")
        }
    }

    private func apply(
        decisions: [PhotoRoutingDecision], candidates: [String: Candidate], generation: UUID,
        client: CubbyClient
    ) async {
        for decision in decisions {
            guard analysisGeneration == generation, !Task.isCancelled else { return }
            guard let candidateID = decision.candidateID,
                let candidate = candidates[candidateID],
                candidate.option.id == decision.routeID
            else { continue }
            guard !manuallyAssignedIDs.contains(decision.photoID), !isLocked(decision.photoID) else {
                continue
            }
            if isMealPhoto(decision.photoID) {
                // Meal times place these. Only proof of another record (its own barcode, or an
                // image already attached there) outranks that.
                guard publishedScores[decision.photoID]?[candidateID]?.isIdentityTier == true else {
                    continue
                }
                if automaticMealIDs.remove(decision.photoID) != nil { assignments[decision.photoID] = nil }
            }
            guard assignments[decision.photoID] == nil else { continue }
            suggestedSourceTypes[decision.photoID] = candidate.option.route.source
            suggestedSourceRecords[decision.photoID] = candidate.row
            await stageAutomaticSuggestion(
                candidate, photoID: decision.photoID,
                generation: generation, client: client)
        }
        guard analysisGeneration == generation, !Task.isCancelled else { return }
        analysisRevision += 1
    }

    private func stageAutomaticSuggestion(
        _ candidate: Candidate, photoID: String,
        generation: UUID, client: CubbyClient
    ) async {
        guard let type = sourceTypeOptions.first(where: { $0.source == candidate.option.route.source }),
            !type.options.contains(where: { $0.route.choice == .prompt }),
            let item = items.first(where: { $0.id == photoID })
        else { return }
        let row = candidate.row
        guard let primary = type.primaryOption(for: row, fallbackToFirst: false),
            primary.route.enabled,
            !(primary.route.requiresReplaceConfirmation && row.imageURL != nil)
        else { return }
        var option = primary
        var destination = row
        let date = item.capturedAt
        if let pair = relatedPair(for: primary) {
            // Without a capture day, a relationship lookup cannot prove a same-day match.
            guard let date, pair.existing.route.enabled, pair.create.route.enabled else { return }
            do {
                guard
                    let page = try await Self.findRelated(
                        option: pair.existing, source: row, captureDate: date, client: client)
                else { return }
                guard !page.meta.hasNextPage else { return }
                if page.items.count == 1 {
                    option = pair.existing
                    destination = page.items[0]
                } else if page.items.isEmpty {
                    option = pair.create
                } else {
                    return
                }
            } catch {
                Diagnostics.report(error, context: "photos.manifest.automaticRelated")
                return
            }
        }
        // Every await may admit a member edit, cancellation or commit. Never replace those choices
        // or touch a photo a commit or queued commit has already captured (`isLocked`); photos
        // still being assigned after an earlier group committed keep receiving suggestions.
        guard analysisGeneration == generation, !Task.isCancelled,
            !isResolvingSourceRecord, !isCommitting, !hasCommitted, !commitRequiresReview,
            assignments[photoID] == nil, !manuallyAssignedIDs.contains(photoID), !isLocked(photoID)
        else { return }
        let decision = Self.automaticDecision(route: primary.route, row: row)
        switch option.route.kind {
        case .createRelated:
            guard
                PhotoCreateForm.hasOnlyOptionalFields(
                    option: option, source: row, captureDate: date)
            else { return }
            stageCreate(
                option: option, source: row,
                body: PhotoCreateForm.createPrefill(option: option, source: row, captureDate: date),
                photoIDs: [photoID], decision: decision, automatic: true)
        case .`self`, .existingRelated:
            if option.route.kind == .existingRelated && relatedPair(for: primary) == nil { return }
            guard
                option.route.append
                    || !isTaken(option.route, recordID: destination.id, besides: [photoID])
            else { return }
            let reason = publishedScores[photoID]?[candidate.routing.id]?.reason
            assignments[photoID] = PhotoDestinationAssignment(
                route: option.route, source: EntityRef(entity: option.route.source, id: row.id),
                sourceRow: row, recordID: destination.id, title: destination.title,
                replaceConfirmed: false,
                evidence: reason?.label ?? "Suggested", decision: decision)
        case .createSelf:
            break
        }
    }

    package func toggle(_ id: String) {
        guard !isCommitting else { return }
        focusedItemID = id
        // A scope change makes any routing lookup still in flight for the old scope stale.
        assignmentRevision += 1
        if selectedIDs.contains(id) { selectedIDs.remove(id) } else { selectedIDs.insert(id) }
    }

    /// Automatic destinations are review suggestions; only member edits make dismissal dirty.
    package var hasStagedChanges: Bool {
        !hasCommitted && (!manuallyAssignedIDs.isEmpty || !duplicateDecisions.isEmpty)
    }

    package func chooseExisting(_ imageID: ImageCode, for itemID: String) {
        duplicateDecisions[itemID] = .reuse(imageID)
        uploadEvents.receive(.choseExisting(itemID))
    }

    package func chooseNew(for itemID: String) {
        duplicateDecisions[itemID] = .keepBoth
        guard let file = prepared[itemID]?.0 else { return }
        uploadEvents.receive(.choseOwnCopy(itemID, total: file.size))
    }

    package func duplicateSelection(_ itemID: String) -> PhotoDuplicateDecision? {
        duplicateDecisions[itemID]
    }

    /// Marks the selected photos to commit directly as unattached `Image` records.
    package func markSelectedUnattached(photoIDs: Set<String>? = nil) {
        guard !isCommitting, !hasCommitted, !commitRequiresReview else { return }
        let scope = photoIDs ?? selectedIDs
        guard !scope.isEmpty else { return }
        rememberMove(photoIDs: scope)
        let assignment = PhotoDestinationAssignment(
            route: nil,
            source: nil,
            sourceRow: nil,
            recordID: nil,
            title: "Upload without attaching",
            replaceConfirmed: false,
            evidence: "Saves to Images for later triage",
            createDraft: nil,
            decision: .unattached,
            isUnattached: true)
        for id in editable(scope) { assignments[id] = assignment }
        advanceFocusAfterAssignment()
    }

    package func moveSelected(
        to option: PhotoDestinationOption, row: EntityRow, replace: Bool = false,
        decision: PhotoRouteDecision = .user
    ) {
        guard !isCommitting, !hasCommitted, !commitRequiresReview else { return }
        rememberMove()
        let assignment = PhotoDestinationAssignment(
            route: option.route, source: EntityRef(entity: option.route.source, id: row.id),
            sourceRow: row, recordID: row.id, title: row.title,
            replaceConfirmed: replace, evidence: "Assigned manually",
            decision: decision)
        for id in editable(selectedIDs) { assignments[id] = assignment }
        advanceFocusAfterAssignment()
    }

    package func moveSelected(
        to option: PhotoDestinationOption, source: EntityRow, destination: EntityRow,
        captureDate: Date? = nil, decision: PhotoRouteDecision = .user,
        photoIDs: Set<String>? = nil, recordUndo: Bool = true
    ) {
        guard !isCommitting, !hasCommitted, !commitRequiresReview else { return }
        let scope = photoIDs ?? selectedIDs
        if recordUndo { rememberMove(photoIDs: scope) }
        let evidence =
            captureDate.map { "Existing \(option.descriptor.singular) · \(HouseholdDay.string(for: $0))" }
            ?? "Related to \(source.title)"
        let assignment = PhotoDestinationAssignment(
            route: option.route,
            source: EntityRef(entity: option.route.source, id: source.id),
            sourceRow: source,
            recordID: destination.id,
            title: destination.title,
            replaceConfirmed: false,
            evidence: evidence,
            decision: decision)
        for id in editable(scope) { assignments[id] = assignment }
        if recordUndo { advanceFocusAfterAssignment() }
    }

    /// `source` is `nil` for a `createSelf` draft — the created record has no source of its own.
    package func stageCreate(
        option: PhotoDestinationOption, source: EntityRow?, body: [String: JSONValue],
        photoIDs: Set<String>? = nil, decision: PhotoRouteDecision = .user, automatic: Bool = false
    ) {
        // A disabled route (project, cookbook, …) is shown so its reason is visible, but is never
        // an actual staging target — belt-and-suspenders alongside the UI disabling its row.
        guard option.route.enabled, !isCommitting, !hasCommitted, !commitRequiresReview,
            option.route.kind == .createSelf || (option.route.kind == .createRelated && source != nil)
        else { return }
        if !automatic { rememberMove(photoIDs: photoIDs) }
        let itemsToStage = items.filter {
            !isLocked($0.id) && (photoIDs?.contains($0.id) ?? selectedIDs.contains($0.id))
        }
        if option.route.kind == .createSelf {
            stageCreateSelf(option: option, body: body, items: itemsToStage, decision: decision)
            return
        }
        guard let source else { return }
        let grouped = Dictionary(grouping: itemsToStage) { item in
            item.capturedAt.map(HouseholdDay.string(for:)) ?? "undated"
        }
        // Days a caller could have prefilled from dated photos (`scopedCaptureDate`). The editor
        // hides a capture-date field whenever one exists, so such a day in the body was never
        // entered by the member for the undated photos.
        let borrowedDays = Set(
            (itemsToStage + scopedHeroItems).compactMap(\.capturedAt).map(HouseholdDay.string(for:)))
        for (day, group) in grouped {
            var dayBody = body
            let dateField = option.route.bindings.first(where: { $0.source == .captureDate })?.field
            // Capture metadata owns dated groups; an undated photo keeps only a date the member
            // entered, never another group's day (it stays "date needed" instead).
            if day != "undated", let dateField { dayBody[dateField] = .string(day) }
            if day == "undated", let dateField, let entered = dayBody[dateField]?.stringValue,
                borrowedDays.contains(entered)
            {
                dayBody[dateField] = nil
            }
            let draftDay = day == "undated" ? dateField.flatMap { dayBody[$0]?.stringValue } ?? day : day
            // Keyed by route + source record + capture day: picking the same source record twice
            // on the same day merges into one draft; two different source records always give two.
            let sourceListKey = option.route.bindings
                .filter { $0.source == .sourceIdList }
                .compactMap { dayBody[$0.field]?.arrayValue?.compactMap(\.stringValue) }
                .filter { $0.count > 1 }
                .map { ":" + $0.joined(separator: ",") }
                .joined()
            let draft = PhotoCreateDraft(
                id: "\(option.id):\(source.id):\(draftDay)\(sourceListKey)", route: option.route,
                source: EntityRef(entity: option.route.source, id: source.id), body: dayBody,
                title: source.title,
                captureDate: group.compactMap(\.capturedAt).first)
            let assignment = PhotoDestinationAssignment(
                route: option.route, source: draft.source, sourceRow: source, recordID: nil,
                title: draft.title,
                replaceConfirmed: false,
                evidence:
                    "New \(option.descriptor.singular) · \(draftDay == "undated" ? "date needed" : draftDay)",
                createDraft: draft, decision: decision)
            for item in group { assignments[item.id] = assignment }
        }
        if !automatic { advanceFocusAfterAssignment() }
    }

    /// A `createSelf` draft has no source record to key or split by day — unlike the path above,
    /// every "New <entity>" tap is its own record (even for a same-day batch), and every selected
    /// photo goes to that one record regardless of its individual capture date.
    private func stageCreateSelf(
        option: PhotoDestinationOption, body: [String: JSONValue], items itemsToStage: [PhotoSelectionItem],
        decision: PhotoRouteDecision = .user
    ) {
        guard !itemsToStage.isEmpty else {
            advanceFocusAfterAssignment()
            return
        }
        // A1: re-derive the capture-date binding from the photos actually being staged, exactly
        // like `stageCreate`'s per-day grouping. Without capture metadata, retain the date
        // explicitly supplied by the editor instead of stripping a required member decision.
        var body = body
        let captureDate = itemsToStage.compactMap(\.capturedAt).min()
        if let binding = option.route.bindings.first(where: { $0.source == .captureDate }) {
            if let captureDate {
                body[binding.field] = .string(HouseholdDay.string(for: captureDate))
            }
        }
        let enteredTitle = body[option.descriptor.titleField]?.stringValue?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let title =
            enteredTitle.flatMap { $0.isEmpty ? nil : $0 }
            ?? "New \(option.descriptor.singular)"
        let draft = PhotoCreateDraft(
            id: "\(option.id):new:\(UUID().uuidString)", route: option.route,
            source: nil, body: body, title: title,
            captureDate: captureDate)
        let assignment = PhotoDestinationAssignment(
            route: option.route, source: nil, sourceRow: nil, recordID: nil,
            title: title, replaceConfirmed: false,
            evidence: "New \(option.descriptor.singular)",
            createDraft: draft, decision: decision)
        for item in itemsToStage { assignments[item.id] = assignment }
        advanceFocusAfterAssignment()
    }

    /// Move the preview focus to an unresolved photo without changing the member's batch selection.
    private func advanceFocusAfterAssignment() {
        let next = needsDestination.first
        if let next { focusedItemID = next }
    }

    /// A nullable source relationship is a missing binding, not an instruction to write null.
    /// Keeping this rule in one helper also lets the editor expose the field for repair.
    package static func nonNullSourceFieldValue(
        binding: PhotoCreateBinding, source: EntityRow
    ) -> JSONValue? {
        guard binding.source == .sourceField,
            let sourceField = binding.sourceField,
            let value = source.raw[sourceField], value != .null
        else { return nil }
        return value
    }

    package func undoLastMove() {
        guard !undoSnapshot.isEmpty, !isCommitting, !hasCommitted, !commitRequiresReview else { return }
        assignmentRevision += 1
        let snapshot = undoSnapshot
        for item in snapshot where !isLocked(item.photoID) {
            assignments[item.photoID] = sharedDraft(item.assignment) ?? item.assignment
        }
        selectedIDs = Set(snapshot.map(\.photoID))
        undoSnapshot = []
        undoManager?.removeAllActions(withTarget: self)
    }

    /// Each photo's suggestions as ranked right now. Call before locking `photoIDs`: handing a
    /// group off removes its photos from the shared ranking the member chose from.
    private func captureSuggestionSnapshots(
        for photoIDs: some Sequence<String>
    ) -> [String: ImageSuggestionSnapshot] {
        let capture = PhotoSuggestionSnapshotCapture(
            batch: rankedSuggestions, photoCount: pendingPhotoIDs.count, capturedAt: .now)
        return Dictionary(
            photoIDs.map { id in
                (
                    id,
                    capture.snapshot(
                        ranking: publishedRankings.map { $0[id] ?? [] }, assigned: assignments[id]?.source)
                )
            }, uniquingKeysWith: { first, _ in first })
    }

    /// The wire batch for `photoIDs` (default: every photo), from each resolved assignment and
    /// prepared (materialized + analyzed) file. Shared by every commit path so they all submit
    /// and reconcile items the same way.
    private func makeBatch(
        for photoIDs: Set<String>? = nil, snapshots: [String: ImageSuggestionSnapshot] = [:]
    ) throws -> [PhotoImportBatchItem] {
        try makeBatchItems(for: photoIDs).map { item in
            var item = item
            item.suggestionSnapshot = snapshots[item.clientID]
            return item
        }
    }

    private func makeBatchItems(for photoIDs: Set<String>?) throws -> [PhotoImportBatchItem] {
        try items.filter { photoIDs?.contains($0.id) ?? true }.map { item -> PhotoImportBatchItem in
            guard let assignment = assignments[item.id],
                let (file, analysis) = prepared[item.id]
            else { throw PhotoImportManifestError.incompleteAssignment }
            if assignment.isUnattached {
                return PhotoImportBatchItem(
                    clientID: item.id, file: file, analysis: analysis,
                    duplicateChoice: duplicateChoice(for: item.id))
            }
            guard let route = assignment.route else {
                throw PhotoImportManifestError.incompleteAssignment
            }
            if let draft = assignment.createDraft {
                return PhotoImportBatchItem(
                    clientID: item.id, file: file, analysis: analysis,
                    routeID: route.id,
                    sourceEntity: assignment.source?.entity,
                    sourceID: assignment.source?.id,
                    draftID: draft.id,
                    draftRouteID: draft.route.id, draftBody: draft.body,
                    draftCapturedAt: draft.captureDate,
                    replaceConfirmed: assignment.replaceConfirmed,
                    duplicateChoice: duplicateChoice(for: item.id))
            }
            // Every non-draft assignment (existing/self) always has a source; only a createSelf
            // draft (handled above) omits one.
            guard let recordID = assignment.recordID, let source = assignment.source else {
                throw PhotoImportManifestError.incompleteAssignment
            }
            return PhotoImportBatchItem(
                clientID: item.id, file: file, analysis: analysis,
                routeID: route.id,
                sourceEntity: source.entity,
                sourceID: source.id,
                candidateID: recordID,
                replaceConfirmed: assignment.replaceConfirmed,
                duplicateChoice: duplicateChoice(for: item.id))
        }
    }

    private static var deviceID: String { AppInstallationID.current.uuidString.lowercased() }

    /// One staging session per manifest: eager staging, per-group commits and queue handoffs all
    /// share its uploads, so a photo is uploaded at most once.
    private func stagingSession(client: CubbyClient) -> PhotoStagingSession {
        if let staging { return staging }
        let session = PhotoStagingSession(client: client, onUpload: uploadEvents.receive)
        staging = session
        return session
    }

    /// Image detail already has server bytes. Keep that identity through eager staging,
    /// queue handoff and retries, including a PUT that never reached the commit step.
    package func resumeImage(_ image: ImageCode, uploaded: Bool, client: CubbyClient) async {
        guard items.count == 1, let item = items.first, item.existingImageID == image else { return }
        isResumingImage = true
        if uploaded { chooseExisting(image, for: item.id) }
        await stagingSession(client: client).seed(
            PhotoStagedImage(imageID: image, reusedExisting: uploaded), for: item.id)
    }

    package private(set) var isResumingImage = false

    private func stagingItems(_ batch: [PhotoImportBatchItem]) -> [PhotoStagingSession.Item] {
        batch.map {
            PhotoStagingSession.Item(
                clientID: $0.clientID, file: $0.file, analysis: $0.analysis,
                duplicateChoice: $0.duplicateChoice)
        }
    }

    /// Starts uploading every photo now, while the member is still assigning, so a later commit
    /// or queue handoff only waits for what is still in flight. Called by the Assign/Library batch
    /// flow only; camera and single-record captures commit what they stage immediately anyway.
    /// Failures are silent here: the commit restages anything missing and reports it there.
    package func beginEagerStaging(client: CubbyClient) {
        stopsStagingAfterHandOffs = false
        guard eagerStagingTask == nil, !hasCommitted, !commitRequiresReview else { return }
        let session = stagingSession(client: client)
        let stagingGeneration = UUID()
        eagerStagingGeneration = stagingGeneration
        eagerStagingTask = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.eagerStagingGeneration == stagingGeneration { self.eagerStagingTask = nil }
            }
            let generation = self.analysisGeneration
            do {
                try await self.prepareIfNeeded()
                let pending = self.items.compactMap { item -> PhotoStagingSession.Item? in
                    guard !self.isLocked(item.id), let (file, analysis) = self.prepared[item.id] else {
                        return nil
                    }
                    return PhotoStagingSession.Item(
                        clientID: item.id, file: file, analysis: analysis,
                        duplicateChoice: self.duplicateChoice(for: item.id))
                }
                try await session.stageIfNeeded(pending)
            } catch is CancellationError {
                return
            } catch {
                Diagnostics.report(error, context: "photos.manifest.eagerStaging")
            }
            // The index can be ready before the PUTs finish. Check staged matches here,
            // including any photos that uploaded before a partial staging failure.
            let staged = await session.stagedImages
            let matches = await Self.stagedDuplicateCandidates(
                queries: self.preparedHashQueries, staged: staged,
                dimensions: self.prepared.mapValues { ($0.0.width, $0.0.height) })
            guard self.analysisGeneration == generation, !Task.isCancelled else { return }
            for item in self.items {
                let indexed = Set(self.duplicateCandidates[item.id, default: []].map(\.id))
                let extra = matches[item.id, default: []].subtracting(indexed)
                if !extra.isEmpty {
                    self.appendAnalysisLog(
                        "Possible duplicate for \(self.photoLabel(item.id))",
                        detail: extra.count == 1
                            ? "Matches 1 staged image" : "Matches \(extra.count) staged images",
                        photoID: item.id, kind: .decision)
                }
            }
        }
    }

    package var isEagerStaging: Bool { eagerStagingTask != nil }

    /// A hand-off now depends on this selection's uploads, so closing the sheet must not stop
    /// them. Call before the sheet can close, and pair with `endUploadHandOff`.
    package func beginUploadHandOff(_ id: UUID) {
        uploadHandOffs.insert(id)
    }

    /// The hand-off finished staging, failed or was cancelled. Uploads nothing uses any more
    /// (the sheet is closed and no other hand-off is staging) stop.
    package func endUploadHandOff(_ id: UUID) {
        guard uploadHandOffs.remove(id) != nil, uploadHandOffs.isEmpty, stopsStagingAfterHandOffs
        else { return }
        cancelEagerStaging()
    }

    /// Stops background staging (the Assign sheet closed) once no hand-off is using it: one
    /// request uploads the whole selection, so stopping it would restart the handed-off photos.
    package func cancelEagerStaging() {
        guard uploadHandOffs.isEmpty else {
            stopsStagingAfterHandOffs = true
            return
        }
        guard !isCommitting else { return }
        stopsStagingAfterHandOffs = false
        eagerStagingGeneration = UUID()
        eagerStagingTask?.cancel()
        eagerStagingTask = nil
    }

    /// Commits every photo not yet committed.
    package func commit(client: CubbyClient) async -> [String]? {
        await commit(photoIDs: nil, client: client)
    }

    /// Commits `photoIDs` (default: every photo not yet committed) right away as its own
    /// transaction. Groups committed earlier stay committed whatever happens to this one, and a
    /// failure here leaves the remaining photos editable and committable.
    package func commit(photoIDs: Set<String>?, client: CubbyClient) async -> [String]? {
        let scope = pendingPhotoIDs.filter { photoIDs?.contains($0) ?? true }
        guard !scope.isEmpty, scope.allSatisfy({ assignments[$0] != nil }), !isCommitting, !hasCommitted,
            !commitRequiresReview
        else { return nil }
        // A partial commit leaves analysis running for the photos still being assigned.
        if scope.count == pendingPhotoIDs.count { cancelAnalysis() }
        isCommitting = true
        errorMessage = nil
        commitRequiresReview = false
        progress = "Adding photos…"
        lastCommitScope = Set(scope)
        let snapshots = captureSuggestionSnapshots(for: scope)
        beginUploadActivity()
        defer {
            isCommitting = false
            activityCenter?.end(id: uploadActivityID)
        }
        do {
            try await prepareIfNeeded()
            let batch = try makeBatch(for: Set(scope), snapshots: snapshots)
            let transaction =
                transaction
                ?? PhotoImportTransaction(
                    client: client, deviceID: Self.deviceID, staging: stagingSession(client: client))
            self.transaction = transaction
            let committedClientIDs = try await transaction.commit(batch) { [weak self] state in
                Task { @MainActor in self?.updateProgress(state) }
            }
            finishCommit(committed: committedClientIDs)
            return committedClientIDs
        } catch let failure as PhotoImportTransaction.Failure {
            let activeTransaction = transaction
            switch failure {
            case .commitOutcomeUncertain, .commitInvariant:
                commitRequiresReview = true
                progress = "Review required"
            case .stagedImagesExpired:
                transaction = nil
                progress = "Stage again"
            case .commitNotApplied:
                progress = "Ready to retry"
            default:
                progress = "Try again"
            }
            if let activeTransaction { await recordPartialCommit(activeTransaction) }
            errorMessage = failure.userMessage
            appendAnalysisLog(
                "Commit stopped",
                detail: Self.importErrorDebugDetail(failure),
                kind: .fallback)
            Diagnostics.report(failure, context: "photos.manifest.commit")
            return nil
        } catch {
            if let activeTransaction = transaction { await recordPartialCommit(activeTransaction) }
            errorMessage = Self.importErrorMessage(error)
            progress = "Try again"
            appendAnalysisLog(
                "Commit failed",
                detail: Self.importErrorDebugDetail(error),
                kind: .fallback)
            Diagnostics.report(error, context: "photos.manifest.commit")
            return nil
        }
    }

    /// Re-checks a commit whose outcome could not be confirmed (`commitRequiresReview`), without
    /// resending the write — the only way out of that state besides discarding the manifest, since
    /// `commit(client:)` refuses to run while the flag is set (`canCommit`).
    package func checkCommitStatus() async -> [String]? {
        // `let activeTransaction` (rather than shadowing the `transaction` property) so
        // `.stagedImagesExpired` below can still clear the property itself.
        guard commitRequiresReview, let activeTransaction = transaction else { return nil }
        beginUploadActivity()
        defer { activityCenter?.end(id: uploadActivityID) }
        do {
            let committedIDs = try await activeTransaction.reconcile(try makeBatch(for: lastCommitScope))
            finishCommit(committed: committedIDs)
            return committedIDs
        } catch let failure as PhotoImportTransaction.Failure {
            switch failure {
            case .commitNotApplied:
                commitRequiresReview = false
                progress = "Ready to retry"
            case .stagedImagesExpired:
                transaction = nil
                commitRequiresReview = false
                progress = "Stage again"
            default:
                // `.commitOutcomeUncertain` (still offline/ambiguous) or `.commitInvariant`
                // (mixed state): keep `commitRequiresReview` set so "Check status" remains the
                // only way forward.
                break
            }
            errorMessage = failure.userMessage
            appendAnalysisLog(
                "Status check stopped",
                detail: Self.importErrorDebugDetail(failure),
                kind: .fallback)
            Diagnostics.report(failure, context: "photos.manifest.checkCommitStatus")
            return nil
        } catch {
            errorMessage = Self.importErrorMessage(error)
            appendAnalysisLog(
                "Status check failed",
                detail: Self.importErrorDebugDetail(error),
                kind: .fallback)
            Diagnostics.report(error, context: "photos.manifest.checkCommitStatus")
            return nil
        }
    }

    private func finishCommit(committed: [String]) {
        committedPhotoIDs.formUnion(committed)
        selectedIDs.subtract(committed)
        hasCommitted = pendingPhotoIDs.isEmpty && handedOffPhotoIDs.isEmpty
        commitRequiresReview = false
        progress = hasCommitted ? "Added" : "Added \(committed.count) photo\(committed.count == 1 ? "" : "s")"
        analysisRevision += 1
    }

    /// Chunks that did commit before a failure stay committed and locked.
    private func recordPartialCommit(_ transaction: PhotoImportTransaction) async {
        let images = await transaction.committedImageIDs
        committedPhotoIDs.formUnion(images.keys)
        selectedIDs.subtract(images.keys)
    }

    /// Freezes `photoIDs` (default: every pending photo) into a payload for
    /// `PendingPhotoCommitQueue`, staging whatever eager staging has not finished. The photos are
    /// locked first, so a member edit during the upload can never diverge from what commits.
    /// Returns the payload with each photo's local file, which the queue keeps so an expired
    /// upload can be staged again on Retry. A group whose chunks can't be sent safely is refused
    /// here, before anything is queued, and its photos stay editable.
    /// Call `restoreHandedOff` when the job ends uncommitted and `markCommitted` when it confirms.
    package func makePendingCommit(
        photoIDs: Set<String>? = nil, client: CubbyClient,
        progress: (@Sendable (PhotoImportTransactionProgress) -> Void)? = nil
    ) async throws -> PhotoPendingCommit {
        let pending = Set(pendingPhotoIDs)
        let scope = photoIDs ?? pending
        guard !scope.isEmpty, scope.isSubset(of: pending),
            scope.allSatisfy({ assignments[$0] != nil }), !isCommitting, !commitRequiresReview
        else { throw PhotoImportManifestError.incompleteAssignment }
        let snapshots = captureSuggestionSnapshots(for: scope)
        handedOffPhotoIDs.formUnion(scope)
        selectedIDs.subtract(scope)
        refreshRankedSuggestions()
        do {
            try await prepareIfNeeded(photoIDs: scope)
            let batch = try makeBatch(for: scope, snapshots: snapshots)
            let staged = try await stagingSession(client: client).stageIfNeeded(
                stagingItems(batch), progress: progress)
            let payload = try PhotoImportCommitPayload.freeze(batch, staged: staged, deviceID: Self.deviceID)
            try PhotoImportCommitTransaction.validate(payload)
            analysisRevision += 1
            return PhotoPendingCommit(
                payload: payload,
                files: Dictionary(
                    batch.map { ($0.clientID, $0.file) }, uniquingKeysWith: { first, _ in first }))
        } catch {
            restoreHandedOff(scope)
            throw error
        }
    }

    /// A queued job ended without committing these photos (Undo, Discard, a staging failure or
    /// cancellation): they become editable and committable again.
    package func restoreHandedOff(_ photoIDs: some Sequence<String>) {
        let restored = Set(photoIDs).intersection(handedOffPhotoIDs)
        handedOffPhotoIDs.subtract(restored)
        // The plan selects photos only for the chooser it opens, so returned photos must not join
        // whatever that chooser is deciding.
        if !plansMeals { selectedIDs.formUnion(restored) }
        refreshRankedSuggestions()
        analysisRevision += 1
    }

    /// The pending queue confirmed (all or part of) a commit this manifest handed off.
    package func markCommitted(_ result: PhotoImportCommitResult) {
        handedOffPhotoIDs.subtract(result.committedClientIDs)
        committedPhotoIDs.formUnion(result.committedClientIDs)
        selectedIDs.subtract(result.committedClientIDs)
        refreshRankedSuggestions()
        analysisRevision += 1
    }

    /// Joins in-flight local preparation. If a wider batch fails, a handed-off group can
    /// still prepare its own photos without depending on an unrelated unavailable source.
    private func prepareIfNeeded(photoIDs: Set<String>? = nil) async throws {
        let requested = photoIDs ?? Set(items.map(\.id))
        try Task.checkCancellation()
        while requested.contains(where: { prepared[$0] == nil }) {
            let work: (ids: Set<String>, task: Task<Void, any Error>)
            if let preparation {
                work = preparation
            } else {
                work = (
                    requested, Task { [weak self] in try await self?.prepareMissing(photoIDs: requested) }
                )
                preparation = work
            }
            defer { if preparation?.task == work.task { preparation = nil } }
            // The manifest owns local preparation so closing a waiter cannot invalidate a handoff.
            do {
                try await work.task.value
            } catch {
                try Task.checkCancellation()
                if work.ids == requested { throw error }
            }
            try Task.checkCancellation()
        }
    }

    private func prepareMissing(photoIDs: Set<String>) async throws {
        let missing = items.filter { photoIDs.contains($0.id) && prepared[$0.id] == nil }
        guard !missing.isEmpty else { return }
        progress = "Preparing photos…"
        let files = try await missing.concurrentMap(limit: 4) { try await $0.materialize() }
        progress = "Analyzing on device…"
        let libraryMetadata = await libraryMetadata(for: missing, files: files)
        let generation = analysisGeneration
        let analyses = try await LocalPhotoAnalyzer().analyze(
            zip(missing, files).map { item, file in
                PhotoAnalysisInput(
                    id: item.id, file: file,
                    provenance: PhotoAnalysisProvenance(
                        source: item.provenanceSource,
                        localIdentifier: item.localIdentifier,
                        filename: file.filename),
                    library: libraryMetadata[item.id])
            }
        ) { [weak self] completed, total in
            Task { @MainActor in
                guard let self, self.analysisGeneration == generation,
                    case .running = self.analysisState
                else { return }
                self.analysisState = .running("Analyzing photo \(completed) of \(total) on device…")
            }
        }
        for (index, item) in missing.enumerated() {
            let file = files[index]
            let analysis = analyses[index]
            prepared[item.id] = (file, analysis)
            // Cache decoded analysis for diagnostics and the classification sweep.
            if !isResumingImage { try? await analysisStore.cacheFullAnalysis(analysis, for: item.id) }
        }
    }

    /// The prepared file and analysis for each photo prepared so far, for a bulk run that takes
    /// over this selection (`PhotoImportRunFlow`) without re-reading or re-analyzing it.
    package var preparedPhotos: [String: (file: PhotoFile, analysis: PhotoLocalAnalysis)] {
        prepared.mapValues { (file: $0.0, analysis: $0.1) }
    }

    /// Images already staged for this selection, for a bulk run that takes it over.
    package func stagedImages() async -> [String: PhotoStagedImage] {
        await staging?.stagedImages ?? [:]
    }

    /// One `cloudIdentifierMappings` call for every library-sourced item in `items` (never one per
    /// item), off the main actor — PhotoKit documents the lookup as expensive. Combines each
    /// asset's PhotoKit facts with its materialized file's EXIF read (`mergingFileEXIF`), since a
    /// `PHAsset` alone carries no camera metadata.
    private func libraryMetadata(
        for items: [PhotoSelectionItem], files: [PhotoFile]
    ) async -> [String: LibraryAssetMetadata] {
        let libraryItems: [(item: PhotoSelectionItem, asset: PHAsset)] = items.compactMap { item in
            guard case .library(let asset) = item.source else { return nil }
            return (item, asset)
        }
        guard !libraryItems.isEmpty else { return [:] }
        let uncachedIDs = libraryItems.map { $0.item.id }.filter { cloudIdentifierCache[$0] == nil }
        if !uncachedIDs.isEmpty {
            let resolved = await PhotoLibraryIO.cloudIdentifiers(forLocalIdentifiers: uncachedIDs)
            for id in uncachedIDs { cloudIdentifierCache[id] = resolved[id] ?? "" }
        }
        let filesByID = Dictionary(uniqueKeysWithValues: zip(items.map(\.id), files))
        return Dictionary(
            uniqueKeysWithValues: libraryItems.map { item, asset in
                let cloudIdentifier = cloudIdentifierCache[item.id].flatMap { $0.isEmpty ? nil : $0 }
                let facts = PHAssetLibraryFacts(asset: asset)
                let base = LibrarySightingBuilder.metadata(from: facts, cloudIdentifier: cloudIdentifier)
                let file = filesByID[item.id]
                let merged = base.mergingFileEXIF(
                    camera: file?.camera, gpsLocation: file?.gpsLocation,
                    captureTimeZoneOffsetMinutes: file?.captureTimeZoneOffsetMinutes)
                return (item.id, merged)
            })
    }

    private func beginUploadActivity() {
        _ = activityCenter?.begin(
            BackgroundActivity(
                id: uploadActivityID, kind: .upload, title: "Adding photos", phase: .running,
                progress: nil, detail: nil, startedAt: .now, link: .localActivity(uploadActivityID),
                isUserInitiated: true, isCancellable: false))
    }

    private func updateProgress(_ state: PhotoImportTransactionProgress) {
        switch state {
        case .staging:
            progress = "Staging photos…"
            activityCenter?.update(id: uploadActivityID, detail: "Staging photos")
        case .uploading(let completed, let total):
            progress = "Uploading \(completed) of \(total)…"
            let fraction = total > 0 ? Double(completed) / Double(total) : nil
            activityCenter?.update(
                id: uploadActivityID, progress: fraction, detail: "Uploading \(completed) of \(total)")
        case .committing:
            progress = "Adding photos…"
            activityCenter?.update(id: uploadActivityID, detail: "Adding photos")
        }
    }

    private static func importErrorMessage(_ error: any Error) -> String {
        if let apiError = error as? CubbyAPIError {
            let message = apiError.errorDescription ?? "Cubby could not complete this request."
            if let requestID = apiError.detail?.requestId {
                return "\(message) · Request \(requestID)"
            }
            return message
        }
        if let localized = error as? any LocalizedError,
            let description = localized.errorDescription,
            !description.isEmpty
        {
            return description
        }
        let description = String(describing: error)
        return description.isEmpty ? "Cubby could not complete this request." : description
    }

    private static func importErrorDebugDetail(_ error: any Error) -> String {
        let type = String(reflecting: Swift.type(of: error))
        let detail = String(reflecting: error)
        return detail.isEmpty ? type : "\(type) · \(detail)"
    }

    private func duplicateChoice(for itemID: String) -> PhotoImportDuplicateChoice {
        switch duplicateDecisions[itemID] {
        case .reuse(let imageID): .reuse(imageID)
        case .keepBoth: .keepBoth
        case nil: .automatic
        }
    }

    func rememberMove(photoIDs: Set<String>? = nil) {
        assignmentRevision += 1
        let scope = photoIDs ?? selectedIDs
        manuallyAssignedIDs.formUnion(scope)
        automaticMealIDs.subtract(scope)
        undoSnapshot = scope.sorted().map {
            PhotoUndoAssignment(photoID: $0, assignment: assignments[$0])
        }
        undoManager?.removeAllActions(withTarget: self)
        if !undoSnapshot.isEmpty {
            undoManager?.registerUndo(withTarget: self) { manifest in
                manifest.undoLastMove()
            }
            undoManager?.setActionName("Photo destination")
        }
    }

    private static func uniqueCandidates(_ candidates: [DedupCandidate]) -> [DedupCandidate] {
        var seen = Set<ImageCode>()
        return candidates.filter { seen.insert($0.id).inserted }
    }

    /// A staged upload can still need finalization, so these matches are review evidence only.
    @concurrent
    package nonisolated static func stagedDuplicateCandidates(
        queries: [String: HashQuery], staged: [String: PhotoStagedImage], dimensions: [String: (Int, Int)]
    ) async -> [String: Set<ImageCode>] {
        let entries = staged.compactMap { id, image -> ImageHashEntry? in
            guard !image.reusedExisting, let query = queries[id], let (width, height) = dimensions[id]
            else { return nil }
            return ImageHashEntry(
                id: image.imageID, perceptualHash: query.perceptualHash,
                sourceFingerprint: query.sourceFingerprint,
                width: width, height: height)
        }
        guard !entries.isEmpty, !Task.isCancelled else {
            return [:]
        }
        let index = HashIndex(entries: entries)
        let rows = Array(queries)
        return Dictionary(
            uniqueKeysWithValues: zip(rows, index.candidatesBatch(for: rows.map(\.value))).map {
                row, candidates in
                let ownImage = staged[row.key]?.imageID
                return (row.key, Set(candidates.lazy.map(\.id).filter { $0 != ownImage }))
            })
    }

    /// The deterministic type suggestion: the grid's category bar (exact label, confidence ≥ 0.3)
    /// with ties broken by entity key, among types this sheet can route to.
    private func suggestedSource(
        for analysis: PhotoLocalAnalysis
    ) -> (source: EntityKey, label: String)? {
        let allowed = Set(sourceTypeOptions.map(\.source))
        guard let best = PhotoEvidenceScorer.suggestedType(for: analysis, allowed: allowed) else {
            return nil
        }
        return (best.entity, "Suggested: \(EntityCatalog[best.entity].plural) · \(best.identifier)")
    }

    /// Internal (not `private`) so `applyRoutingDecisions` can build one from a test target.
    package struct Candidate: Sendable {
        package let option: PhotoDestinationOption
        package let row: EntityRow
        package let routing: PhotoRoutingCandidate
        /// The strongest server search hit for this row across the batch's queries.
        package var serverText: PhotoEvidenceScorer.ServerTextHit? = nil
        /// Related-record evidence in `0...1`: already used in this batch, or a same-day related
        /// record exists (`findRelated`).
        package var related: Double = 0
    }

    private var preparedHashQueries: [String: HashQuery] {
        Dictionary(
            uniqueKeysWithValues: prepared.compactMap { id, value in
                let analysis = value.1
                guard let hash = analysis.perceptualHash else { return nil }
                let ratio =
                    Double(max(analysis.width, analysis.height))
                    / Double(max(1, min(analysis.width, analysis.height)))
                return (
                    id,
                    HashQuery(
                        perceptualHash: hash,
                        aspectRatio: ratio,
                        sourceFingerprint: analysis.sourceFingerprint)
                )
            })
    }

    /// Each natural source type's primary option: the route a picked record of that type uses.
    private var primaryOptionsBySource: [EntityKey: PhotoDestinationOption] {
        Dictionary(
            sourceTypeOptions.compactMap { type -> (EntityKey, PhotoDestinationOption)? in
                type.defaultOption.map { (type.source, $0) }
            }, uniquingKeysWith: { first, _ in first })
    }

    /// Gathers every record the batch could plausibly belong to, from independent lanes run in
    /// parallel: image-hash owners (strong and possible), dated records in each type's capture
    /// window, destinations already assigned in this batch, and the server's search over every
    /// photo's OCR and barcode queries. No lane depends on OCR, so a photo with no text still
    /// gets candidates. Also records each photo's per-candidate signals in `photoEvidence`.
    private func loadCandidates(
        client: CubbyClient, matches: PhotoMatchStore, searching: Set<String>
    ) async -> [Candidate] {
        let optionsBySource = primaryOptionsBySource
        let allowedSources = Set(optionsBySource.keys).intersection(
            scopedSources ?? Set(optionsBySource.keys))
        var evidence: [String: PhotoSuggestionEngine.PhotoEvidence] = [:]
        for item in items {
            guard let analysis = prepared[item.id]?.1 else { continue }
            evidence[item.id] = PhotoSuggestionEngine.PhotoEvidence(analysis: analysis)
        }

        // Hash owners.
        var ownerKeys: [String: EntityKey] = [:]
        for id in evidence.keys {
            let strong = Set(matches.strongDirectOwnerShortcodes(for: id))
            let possible = Set(matches.possibleDirectOwnerShortcodes(for: id)).subtracting(strong)
            evidence[id]?.strongOwners = strong
            evidence[id]?.possibleOwners = possible
            for code in strong.union(possible) {
                guard let key = EntityCatalog.descriptor(forShortcode: code)?.key,
                    allowedSources.contains(key)
                else { continue }
                ownerKeys[code] = key
            }
        }

        // Destinations already assigned in this batch, and capture times for burst proximity.
        var assigned: [(source: EntityKey, row: EntityRow, capturedAt: Date?)] = []
        var hydrated: [String: EntityRow] = [:]
        for item in items {
            guard let assignment = assignments[item.id], let source = assignment.source?.entity,
                let row = assignment.sourceRow, allowedSources.contains(source)
            else { continue }
            assigned.append((source, row, item.capturedAt))
            hydrated["\(source.rawValue):\(row.id)"] = row
        }

        // Dated-record windows, one list per dated type.
        let dates = items.filter { evidence[$0.id] != nil }.compactMap(\.capturedAt)
        var windows: [(EntityKey, EntityFilterState, String)] = []
        if let first = dates.min(), let last = dates.max(),
            last.timeIntervalSince(first) <= 14 * 86_400
        {
            for source in allowedSources.sorted(by: { $0.rawValue < $1.rawValue }) {
                if source == .meal, case .loaded = mealWindow { continue }
                let descriptor = EntityCatalog[source]
                guard let key = PhotoEntityChooserModel.semanticDateKey(for: descriptor) else { continue }
                let window = PhotoSuggestionEngine.captureWindow(for: source)
                let filters = PhotoEntityChooserModel.captureWindowFilters(
                    descriptor: descriptor, key: key, first: first, last: last, before: window.before,
                    after: window.after, calendar: HouseholdDay.calendar)
                guard !filters.names.isEmpty else { continue }
                windows.append(
                    (source, filters, PhotoEntityChooserModel.newestFirst(key, for: descriptor)))
            }
        }

        // OCR and barcode queries, remembering which photos asked each one (by normalized query,
        // the key `PhotoRecordSearch.Match.hitsByQuery` attributes hits by).
        var queryPhotos: [String: Set<String>] = [:]
        var queries: [String] = []
        for item in items where searching.contains(item.id) {
            guard let analysis = evidence[item.id]?.analysis else { continue }
            for query in PhotoRecordSearch.queries(for: analysis) {
                let normalized = PhotoRecordSearch.normalizedQuery(query)
                if queryPhotos[normalized] == nil { queries.append(query) }
                queryPhotos[normalized, default: []].insert(item.id)
            }
        }

        async let ownerRows = Self.rows(Array(ownerKeys), client: client)
        async let windowRows = Self.windowRows(windows, client: client)
        let searchMatches: [PhotoRecordSearch.Match]
        do {
            searchMatches = try await PhotoRecordSearch.matches(
                queries: queries, allowedSources: allowedSources, client: client, hydrated: hydrated)
        } catch is CancellationError {
            _ = await (ownerRows, windowRows)
            return []
        } catch {
            searchMatches = []
            Diagnostics.report(error, context: "photos.manifest.recordSearch")
            appendAnalysisLog(
                "Cubby record search failed", detail: error.userMessage, kind: .fallback)
        }
        let (owners, windowed) = await (ownerRows, windowRows)
        guard !Task.isCancelled else { return [] }

        var candidates: [String: Candidate] = [:]
        var order: [String] = []
        @discardableResult
        func add(
            _ row: EntityRow, source: EntityKey, server: PhotoEvidenceScorer.ServerTextHit? = nil,
            related: Double = 0
        ) -> String? {
            guard let option = optionsBySource[source] else { return nil }
            let policy = PhotoImportCatalog.routingPolicies[source]
            guard Self.matchesLifecycle(row, policy: policy),
                !(option.route.requiresReplaceConfirmation && row.imageURL != nil)
            else { return nil }
            let id = "\(option.id):\(row.id)"
            if var existing = candidates[id] {
                if let server, (existing.serverText?.normalized ?? 0) < server.normalized {
                    existing.serverText = server
                }
                existing.related = max(existing.related, related)
                candidates[id] = existing
                return id
            }
            let description =
                ([row.title, row.id] + PhotoEvidenceScorer.candidateFieldValues(row, policy: policy))
                .joined(separator: " · ")
            candidates[id] = Candidate(
                option: option, row: row,
                routing: PhotoRoutingCandidate(
                    id: id, routeID: option.id, description: description, sourceEntity: source,
                    sourceID: row.id),
                serverText: server, related: related)
            order.append(id)
            return id
        }

        for (key, row) in owners { add(row, source: key) }
        for entry in assigned {
            guard let id = add(entry.row, source: entry.source, related: 0.4) else { continue }
            for item in items where assignments[item.id] == nil {
                let proximity = PhotoSuggestionEngine.burstProximity(item.capturedAt, entry.capturedAt)
                guard proximity > 0 else { continue }
                let current = evidence[item.id]?.batch[id] ?? 0
                evidence[item.id]?.batch[id] = max(current, proximity)
            }
        }
        for match in searchMatches {
            guard let id = add(match.row, source: match.key, server: match.serverText) else { continue }
            Self.attributeServerHits(match, candidateID: id, queryPhotos: queryPhotos, to: &evidence)
        }
        for (key, row) in windowed { add(row, source: key) }
        if allowedSources.contains(.meal), case .loaded(let meals) = mealWindow {
            for row in meals { add(row, source: .meal) }
        }

        photoEvidence = evidence
        return order.compactMap { candidates[$0] }
    }

    /// Credits each photo with only the hits its own queries produced: a strong hit from another
    /// photo's query in the same batch must not leak onto this photo's candidate.
    package static func attributeServerHits(
        _ match: PhotoRecordSearch.Match, candidateID id: String, queryPhotos: [String: Set<String>],
        to evidence: inout [String: PhotoSuggestionEngine.PhotoEvidence]
    ) {
        for (query, photoIDs) in queryPhotos {
            guard let hit = match.serverText(forQuery: query) else { continue }
            for photoID in photoIDs {
                let current = evidence[photoID]?.serverHits[id]?.normalized ?? 0
                if hit.normalized > current { evidence[photoID]?.serverHits[id] = hit }
            }
        }
    }

    /// Fetches each `(shortcode, type)` row, skipping failures.
    private nonisolated static func rows(
        _ keys: [(String, EntityKey)], client: CubbyClient
    ) async -> [(EntityKey, EntityRow)] {
        await withTaskGroup(of: (EntityKey, EntityRow)?.self) { group in
            for (code, key) in keys.prefix(24) {
                group.addTask {
                    do {
                        return try await client.row(EntityCatalog[key], id: code).map { (key, $0) }
                    } catch is CancellationError {
                        return nil
                    } catch {
                        Diagnostics.report(error, context: "photos.manifest.hashOwner")
                        return nil
                    }
                }
            }
            var result: [(EntityKey, EntityRow)] = []
            for await row in group { if let row { result.append(row) } }
            return result.sorted { $0.1.id < $1.1.id }
        }
    }

    /// The first page of each dated type's capture window, newest first.
    private nonisolated static func windowRows(
        _ windows: [(EntityKey, EntityFilterState, String)], client: CubbyClient
    ) async -> [(EntityKey, EntityRow)] {
        await withTaskGroup(of: (Int, [(EntityKey, EntityRow)]).self) { group in
            for (index, (key, filters, sort)) in windows.enumerated() {
                group.addTask {
                    do {
                        let page = try await client.list(
                            EntityCatalog[key], page: 1, pageSize: 25, sort: sort, filters: filters)
                        return (index, page.items.map { (key, $0) })
                    } catch is CancellationError {
                        return (index, [])
                    } catch {
                        Diagnostics.report(error, context: "photos.manifest.dateWindow")
                        return (index, [])
                    }
                }
            }
            var pages: [(Int, [(EntityKey, EntityRow)])] = []
            for await page in group { pages.append(page) }
            return pages.sorted { $0.0 < $1.0 }.flatMap(\.1)
        }
    }

    /// For the best-scored candidates whose primary route pairs an existing and a create route,
    /// a related record on the photos' capture day (`findRelated`) is evidence the source is
    /// right. Returns whether any candidate changed.
    private func addRelatedEvidence(
        to candidates: inout [Candidate], order: [Candidate], client: CubbyClient
    ) async -> Bool {
        guard let captureDate = items.filter({ prepared[$0.id] != nil }).compactMap(\.capturedAt).min()
        else { return false }
        var changed = false
        for candidate in order.prefix(6) {
            guard let pair = relatedPair(for: candidate.option) else { continue }
            do {
                guard
                    let page = try await Self.findRelated(
                        option: pair.existing, source: candidate.row, captureDate: captureDate,
                        client: client, pageSize: 1),
                    !page.items.isEmpty,
                    let index = candidates.firstIndex(where: { $0.routing.id == candidate.routing.id })
                else { continue }
                candidates[index].related = max(candidates[index].related, 0.8)
                changed = true
            } catch is CancellationError {
                return changed
            } catch {
                Diagnostics.report(error, context: "photos.manifest.relatedEvidence")
            }
        }
        return changed
    }

    private func scoreCandidates(_ candidates: [Candidate]) -> [String: [String: PhotoEvidenceScorer.Score]] {
        let context = PhotoEvidenceScorer.Context(
            calendar: HouseholdDay.calendar,
            corpus: PhotoTextCorpus(
                rows: candidates.map { ($0.row, PhotoImportCatalog.routingPolicies[$0.option.route.source]) })
        )
        let captureContext = captureContext
        return PhotoSuggestionEngine.scores(
            photos: photoEvidence, candidates: candidates, context: context,
            bias: { captureContext.bias(for: $0.option.route.source, row: $0.row) },
            allows: { self.allows($0.option.route.source, for: $1) })
    }

    /// The last published per-photo scores and candidates, over every analyzed photo.
    /// `rankedSuggestions` is ranked from the pending photos' share of these
    /// (`refreshRankedSuggestions`).
    @ObservationIgnored var publishedScores: [String: [String: PhotoEvidenceScorer.Score]] = [:]
    @ObservationIgnored var publishedCandidates: [Candidate] = []
    /// Each published candidate's type, for filtering scores by a type chosen since.
    @ObservationIgnored private(set) var publishedSources: [String: EntityKey] = [:]
    /// Each photo's own full ranking from the same pass; `nil` until a pass publishes.
    @ObservationIgnored var publishedRankings: [String: PhotoSuggestionSnapshotCapture.Ranking]?

    /// Re-ranks the published suggestions over pending photos only: a photo handed off or
    /// committed no longer votes, and one restored by Undo votes again. Call whenever the
    /// pending set changes (handoff, restore, commit) — `publishSuggestions` calls it too.
    package func refreshRankedSuggestions() {
        let pending = Set(pendingPhotoIDs)
        rankedSuggestions = PhotoSuggestionEngine.rank(
            publishedScores.filter { pending.contains($0.key) }, candidates: publishedCandidates)
    }

    /// The pending photos a chooser pick applies to: `scopedHeroItems` minus locked photos. The
    /// chooser keys its re-rank off these (with `analysisRevision`).
    package var scopedPendingPhotoIDs: [String] {
        scopedHeroItems.map(\.id).filter { !isLocked($0) }
    }

    /// Pass `[:]`/`[]` to clear the ranking (an analysis pass with no candidates).
    private func publishSuggestions(
        _ scores: [String: [String: PhotoEvidenceScorer.Score]], candidates: [Candidate]
    ) {
        publishedScores = scores
        publishedCandidates = candidates
        publishedSources = Dictionary(
            candidates.map { ($0.routing.id, $0.option.route.source) },
            uniquingKeysWith: { first, _ in first })
        refreshRankedSuggestions()
        let byID = Dictionary(candidates.map { ($0.routing.id, $0) }, uniquingKeysWith: { first, _ in first })
        let rankings = scores.mapValues { PhotoSuggestionEngine.ordered($0, candidates: byID) }
        publishedRankings = rankings
        analysisRevision += 1
        if let top = rankedSuggestions.first {
            appendAnalysisLog(
                "Top suggestion: \(top.row.title) · \(top.row.id)",
                detail: [top.reasonLabel, String(format: "%.2f", top.score.combined)].compactMap(\.self)
                    .joined(separator: " · "),
                kind: .decision)
        }
    }

    /// One ranked row plus the evidence score that placed it there (developer overlays:
    /// rank position, `combined`, and which lane — date/recent/search/visual — the row's identity
    /// component came from).
    package struct RankedRow {
        package let row: EntityRow
        package let score: PhotoEvidenceScorer.Score
    }

    /// Ranks a manually chosen natural-source catalog with the same prepared evidence used for
    /// automatic suggestions. Visual evidence is deliberately delegated to the manifest catalog
    /// matcher; it only follows declared paths to directly owned gallery attachments.
    package func rankRows(
        for source: EntityKey, rows: [EntityRow], client: CubbyClient
    ) async throws -> [RankedRow] {
        // Only the pending photos this pick applies to: ranking against the whole batch (or photos
        // already handed off or committed) would let another photo's label text reorder this chooser.
        let photos = scopedPendingPhotoIDs.compactMap { id in prepared[id].map { (id, $0.1) } }
        guard !rows.isEmpty, !photos.isEmpty else { return rows.map { RankedRow(row: $0, score: .zero) } }
        try Task.checkCancellation()
        let policy = PhotoImportCatalog.routingPolicies[source]
        let context = PhotoEvidenceScorer.Context(
            calendar: HouseholdDay.calendar, corpus: PhotoTextCorpus(rows: rows.map { ($0, policy) }))
        let optionID = primaryOptionsBySource[source]?.id
        let captureContext = captureContext

        func score(_ visual: PhotoVisualEvidenceResult) -> [(RankedRow, Int)] {
            rows.enumerated().map { index, row in
                let visualID = "\(source.rawValue):\(row.id)"
                let candidateID = optionID.map { "\($0):\(row.id)" }
                let perPhoto = photos.map { photoID, analysis in
                    let known = photoEvidence[photoID]
                    let signals = PhotoEvidenceScorer.Signals(
                        strongHashOwner: known?.strongOwners.contains(row.id) ?? false,
                        possibleHashOwner: known?.possibleOwners.contains(row.id) ?? false,
                        visualSimilarity: visual.similarities[photoID]?[visualID] ?? 0,
                        strongVisualMatch: visual.winners[photoID]?.candidateID == visualID,
                        server: candidateID.flatMap { known?.serverHits[$0] },
                        related: min(1, captureContext.bias(for: source, row: row) * 2))
                    var photoContext = context
                    if source == .meal, let zone = mealCaptureZones[photoID] {
                        photoContext.calendar.timeZone = zone
                    }
                    return PhotoEvidenceScorer.score(
                        analysis: analysis, row: row, entity: source, policy: policy, signals: signals,
                        context: photoContext)
                }
                return (RankedRow(row: row, score: PhotoEvidenceScorer.aggregate(perPhoto)), index)
            }
        }
        func sorted(_ ranked: [(RankedRow, Int)]) -> [(RankedRow, Int)] {
            ranked.sorted { lhs, rhs in
                // Rows with no evidence keep the caller's (server) order.
                if lhs.0.score.combined == 0, rhs.0.score.combined == 0 { return lhs.1 < rhs.1 }
                return PhotoSuggestionRankKey.precedes(
                    PhotoSuggestionRankKey(
                        score: lhs.0.score, recentAttachmentAt: nil, serverTier: nil,
                        updatedAt: PhotoSuggestionEngine.updatedAt(lhs.0.row), shortcode: lhs.0.row.id),
                    PhotoSuggestionRankKey(
                        score: rhs.0.score, recentAttachmentAt: nil, serverTier: nil,
                        updatedAt: PhotoSuggestionEngine.updatedAt(rhs.0.row), shortcode: rhs.0.row.id))
            }
        }

        // Compare imagery only for the dozen rows the other evidence already ranks highest.
        let first = sorted(score(PhotoVisualEvidenceResult()))
        let visual = await PhotoVisualEvidenceMatcher().evaluate(
            analyses: Dictionary(photos, uniquingKeysWith: { first, _ in first }),
            candidates: first.map {
                PhotoVisualEvidenceCandidate(
                    id: "\(source.rawValue):\($0.0.row.id)", source: source, sourceID: $0.0.row.id,
                    row: $0.0.row)
            },
            client: client)
        try Task.checkCancellation()
        return sorted(score(visual)).map(\.0)
    }

    private func evidenceSummary(
        _ analysis: PhotoLocalAnalysis, authoritativeOwners: [String],
        visualMatch: PhotoVisualEvidenceMatch?, candidates: [Candidate]
    ) -> String {
        let classifications = analysis.classifications.prefix(4).map(\.identifier).joined(separator: ", ")
        let text = analysis.recognizedText.prefix(4).map(\.text).joined(separator: " ")
        let date = analysis.capturedAt.map { DatePresentation.absolute($0) } ?? "unknown date"
        let identity =
            authoritativeOwners.isEmpty
            ? "" : " Matched authoritative image: \(authoritativeOwners.joined(separator: ", "))."
        let visual =
            visualMatch.flatMap { match in
                candidates.first(where: { $0.routing.id == match.candidateID }).map {
                    " Closest declared visual history: \($0.row.title) · \($0.row.id)."
                }
            } ?? ""
        return
            "Capture date: \(date). Vision labels: \(classifications). Recognized text: \(text).\(identity)\(visual)"
    }

    private func appendDecisionLog(
        _ decisions: [PhotoRoutingDecision], candidates: [String: Candidate], stage: String
    ) {
        for decision in decisions {
            if let candidateID = decision.candidateID, let candidate = candidates[candidateID] {
                appendAnalysisLog(
                    "\(stage): \(candidate.row.title) · \(candidate.row.id)",
                    detail: decision.explanation, photoID: decision.photoID, kind: .decision)
            } else {
                appendAnalysisLog(
                    "\(stage): abstained", detail: decision.explanation,
                    photoID: decision.photoID, kind: .abstention)
            }
        }
    }

    private func appendAnalysisLog(
        _ title: String, detail: String? = nil, photoID: String? = nil,
        kind: PhotoAnalysisLogEntry.Kind
    ) {
        analysisLog.append(
            PhotoAnalysisLogEntry(
                id: nextAnalysisLogID, timestamp: Date(), photoID: photoID,
                title: title, detail: detail, kind: kind))
        nextAnalysisLogID += 1
    }

    private func photoLabel(_ id: String) -> String {
        guard let index = items.firstIndex(where: { $0.id == id }) else { return "photo" }
        return "photo \(index + 1)"
    }

    private func analysisLogSummary(_ analysis: PhotoLocalAnalysis) -> String {
        let labels = analysis.classifications.prefix(3).map {
            "\($0.identifier) \(Int(($0.confidence * 100).rounded()))%"
        }.joined(separator: ", ")
        let text = analysis.recognizedText.prefix(2).map(\.text).joined(separator: " · ")
        let labelSummary = labels.isEmpty ? "no classification labels" : "labels: \(labels)"
        let textSummary = text.isEmpty ? "no recognized text" : "text: \(text)"
        return "\(labelSummary) · \(textSummary) · feature print: \(analysis.featurePrint.revision)"
    }

    private static func matchesLifecycle(_ row: EntityRow, policy: PhotoRoutingPolicy?) -> Bool {
        guard let policy else { return true }
        return policy.lifecycleFilters.allSatisfy { filter in
            let values = filter.oneOf + (filter.equals.map { [$0] } ?? [])
            guard !values.isEmpty else { return true }
            guard
                let value = row.raw.recordValue(filter.field)?.stringValue
                    ?? row.raw.recordValue(filter.field)?.boolValue.map(String.init)
            else { return true }
            return values.contains(value)
        }
    }

    private static func foundationModelSummary(_ status: PhotoSemanticModelStatus) -> String {
        switch status {
        case .used: "Foundation Models semantic reranking"
        case .notNeeded: "Deterministic routing was decisive"
        case .unavailable(let reason): "Foundation Models unavailable: \(String(describing: reason))"
        case .failed(let reason): "Foundation Models fallback: \(reason.rawValue)"
        }
    }

    private static func foundationModelLogDetail(_ status: PhotoSemanticModelStatus) -> String {
        switch status {
        case .used:
            "Structured semantic reranking completed on this device."
        case .notNeeded:
            "Every photo had a clear deterministic match or no candidates; the model was not asked."
        case .unavailable:
            "Deterministic Vision, OCR, metadata, and visual matching results remain active."
        case .failed:
            "The model failed safely; deterministic results remain active and no cloud fallback ran."
        }
    }
}

/// One thing a destination needs from the member before photos can go there.
/// One hand-off frozen for `PendingPhotoCommitQueue`: the commit and each photo's local file.
package struct PhotoPendingCommit: Sendable {
    package let payload: PhotoImportCommitPayload
    package let files: [String: PhotoFile]
}

package enum PhotoIngressRequirement: Sendable, Hashable {
    /// The type's routes are `.prompt`: the member chooses which route every time.
    case chooseRoute
    /// The type only receives photos through a related record (an Ingredient's Product, a
    /// Financial transaction's Purchase).
    case relatedOnly
    /// The route replaces the record's existing single image.
    case confirmReplacement
    /// The route holds one image; more than one photo is selected and must be narrowed to one.
    case singleImageOnly(selected: Int)
    /// These photos carry no capture date; the route's date field needs a member-supplied one.
    case captureDate(photoIDs: [String])
}

private enum PhotoImportManifestError: LocalizedError {
    case incompleteAssignment

    var errorDescription: String? {
        "Choose a destination for every photo before adding the batch."
    }
}

// Internal, not `private`: `PhotoImportRunFlow` (Photo/Import/PhotoImportRunSheet.swift) needs the
// same source→provenance mapping to build `PhotoAnalysisProvenance` for its own bulk-upload path.
package extension PhotoSelectionItem {
    var provenanceSource: PhotoAnalysisProvenance.Source {
        switch source {
        case .library: .photoLibrary
        case .file: .files
        }
    }

    var localIdentifier: String? {
        if case .library = source { return id }
        return nil
    }
}
