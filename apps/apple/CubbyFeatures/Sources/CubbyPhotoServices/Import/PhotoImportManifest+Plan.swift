import CoreGraphics
import CubbyAppServices
import CubbyKit
import Foundation
import Synchronization

/// The Assign sheet's plan: a guess at where every photo goes, for the member to review before
/// anything is saved. Food photos are placed on meals by capture time as soon as the meals load
/// (`PhotoMealPlanner`); everything else waits for the full comparison. A member's own placement
/// is never replaced.
extension PhotoImportManifest {
    // MARK: Reading the plan

    /// Pending photos' destinations, oldest photo first.
    package var planGroups: [PhotoImportGroup] {
        let pending = Set(pendingPhotoIDs)
        let order = Dictionary(
            items.enumerated().map { ($0.element.id, ($0.element.capturedAt ?? .distantFuture, $0.offset)) },
            uniquingKeysWith: { first, _ in first })
        func start(_ group: PhotoImportGroup) -> (Date, Int) {
            group.photoIDs.compactMap { order[$0] }.min { $0 < $1 } ?? (.distantFuture, 0)
        }
        return groups.filter { !pending.isDisjoint(with: $0.photoIDs) }.sorted { start($0) < start($1) }
    }

    /// Pending photos without a destination, in the selection's order.
    package var unplacedPhotoIDs: [String] {
        let pending = Set(pendingPhotoIDs)
        return needsDestination.filter(pending.contains)
    }

    /// Whether a photo without a destination may still get one by itself.
    package func isStillMatching(_ photoID: String) -> Bool {
        guard !manuallyAssignedIDs.contains(photoID) else { return false }
        if isMealPhoto(photoID) { return mealWindow == .loading || mealWindow == .idle }
        return analysisState.isRunning
    }

    /// The type a photo is being matched as: the member's choice, else Cubby's guess.
    package func matchedType(of photoID: String) -> EntityKey? {
        switch typeScopes[photoID] {
        case .type(let type): type
        case .any: nil
        case nil: suggestedSourceTypes[photoID]
        }
    }

    /// The best records for these photos alone, of a type every one of them allows.
    package func suggestions(for photoIDs: Set<String>) -> [RankedPhotoSuggestion] {
        PhotoSuggestionEngine.rank(
            publishedScores.reduce(into: [:]) { result, entry in
                guard photoIDs.contains(entry.key) else { return }
                // A type chosen since these were scored applies at once.
                result[entry.key] = entry.value.filter { id, _ in
                    guard let source = publishedSources[id] else { return false }
                    return photoIDs.allSatisfy { allows(source, for: $0) }
                }
            }, candidates: publishedCandidates)
    }

    /// Why `row` can't take all of `photoIDs`, for a record that holds a single photo.
    package func photoLimit(
        for type: PhotoSourceTypeOption, row: EntityRow, photoIDs: Set<String>
    ) -> String? {
        let primary = type.options.first { $0.route.choice == .primary } ?? type.options.first
        return primary.flatMap { photoLimit(for: $0, row: row, photoIDs: photoIDs) }
    }

    package func photoLimit(
        for option: PhotoDestinationOption, row: EntityRow, photoIDs: Set<String>
    ) -> String? {
        guard !option.route.append else { return nil }
        if photoIDs.count > 1 {
            return "\(row.title) holds one photo and \(photoIDs.count) are selected. Pick one."
        }
        return isTaken(option.route, recordID: row.id, besides: photoIDs)
            ? "\(row.title) holds one photo, and another one is already going there." : nil
    }

    /// Whether another photo of this selection already goes to a record that holds a single one.
    func isTaken(_ route: PhotoIngressRoute, recordID: String, besides photoIDs: Set<String>) -> Bool {
        assignments.contains { id, assignment in
            !photoIDs.contains(id) && assignment.route?.id == route.id && assignment.recordID == recordID
        }
    }

    // MARK: Type scope

    /// Whether `photoID` may match a record of `source`: only an explicit type rules others out.
    func allows(_ source: EntityKey, for photoID: String) -> Bool {
        guard case .type(let type) = typeScopes[photoID] else { return true }
        return type == source
    }

    /// The only types worth fetching, when every pending photo has one the member chose.
    var scopedSources: Set<EntityKey>? {
        var sources: Set<EntityKey> = []
        for id in pendingPhotoIDs {
            guard case .type(let type) = typeScopes[id] else { return nil }
            sources.insert(type)
        }
        return sources.isEmpty ? nil : sources
    }

    /// Tells Cubby what these photos are (`nil` returns to its own guess) and matches them again.
    /// Their current destinations are dropped, including the member's own: a new type is a new
    /// question.
    package func setTypeScope(
        _ scope: PhotoTypeScope?, for photoIDs: Set<String>, client: CubbyClient, matches: PhotoMatchStore
    ) {
        let ids = editable(photoIDs)
        guard !ids.isEmpty, !isCommitting, !hasCommitted, !commitRequiresReview else { return }
        assignmentRevision += 1
        undoSnapshot = []
        undoManager?.removeAllActions(withTarget: self)
        for id in ids {
            typeScopes[id] = scope
            assignments[id] = nil
            manuallyAssignedIDs.remove(id)
            automaticMealIDs.remove(id)
            suggestedSourceTypes[id] = if case .type(let type) = scope { type } else { nil }
            suggestedSourceRecords[id] = nil
        }
        placeMeals()
        startAnalysis(client: client, matches: matches)
    }

    // MARK: Moving photos

    /// Puts `photoIDs` with another photo's destination.
    package func movePhotos(_ photoIDs: Set<String>, toGroup groupID: String) {
        let ids = editable(photoIDs)
        guard !ids.isEmpty, !isCommitting, !hasCommitted, !commitRequiresReview,
            let assignment = assignments.values.first(where: { $0.id == groupID }),
            assignment.route?.append ?? true
        else { return }
        rememberMove(photoIDs: ids)
        for id in ids { assignments[id] = assignment }
    }

    /// Starts one new meal for `photoIDs`, using a confirmed shelf card or their earliest photo.
    /// If none has a date, the member must enter one.
    package func placeInNewMeal(
        _ photoIDs: Set<String>, from card: PhotoMealCard? = nil, draftKey: String? = nil
    ) -> Bool {
        let photos = items.filter { editable(photoIDs).contains($0.id) }
        let earliest = photos.compactMap { photo in photo.capturedAt.map { (photo.id, $0) } }
            .min { ($0.1, $0.0) < ($1.1, $1.0) }
        guard let (id, first) = earliest, let option = Self.createSelfOption(for: .meal) else { return false }
        let zone = card?.timeZone ?? mealCaptureZones[id] ?? HouseholdDay.timeZone
        let slot =
            card?.slot
            ?? MealSlotPresentation.defaultForLogging(
                hour: PhotoMealPlanner.calendar(in: zone).component(.hour, from: first))
        let assignment = newMeal(
            option: option, day: card?.day ?? PlainDate(first, in: zone).rawValue, slot: slot,
            capturedAt: first,
            key: draftKey ?? card?.draftKey ?? UUID().uuidString, decision: .user,
            fields: card?.createFields() ?? [:], title: card?.title)
        let ids = Set(photos.map(\.id))
        rememberMove(photoIDs: ids)
        for id in ids { assignments[id] = assignment }
        return true
    }

    /// Takes `photoIDs` out of the plan: they stay behind unless the member places them.
    package func removeFromPlan(_ photoIDs: Set<String>) {
        let ids = editable(photoIDs)
        guard !ids.isEmpty, !isCommitting, !hasCommitted, !commitRequiresReview else { return }
        rememberMove(photoIDs: ids)
        for id in ids { assignments[id] = nil }
    }

    // MARK: Meals

    /// Whether meal times decide where this photo goes: the member said Meal, or it looks like
    /// food and nothing says otherwise.
    func isMealPhoto(_ photoID: String) -> Bool {
        guard plansMeals else { return false }
        switch typeScopes[photoID] {
        case .type(let type): return type == .meal
        case .any: return false
        case nil:
            // A barcode means packaged goods, however edible.
            return foodConfidence[photoID] != nil && prepared[photoID]?.1.barcodes.isEmpty ?? true
        }
    }

    func planMeals(client: CubbyClient, generation: UUID) async {
        async let classified: Void = classifyPreviews(generation: generation)
        await loadMealWindow(client: client, generation: generation)
        await classified
    }

    /// Reads "looks like food" off the grid thumbnails, long before the originals are ready.
    private func classifyPreviews(generation: UUID) async {
        let photos = items.filter { !classifiedIDs.contains($0.id) && prepared[$0.id] == nil }
            .map { PreviewPhoto(id: $0.id, image: $0.preview) }
        // A photo that can't be read here is read again with its original.
        let readings = await photos.concurrentMap(limit: PhotoVisionGate.shared.permits) { photo in
            (
                photo.id,
                try? await PhotoVisionGate.shared.withPermit(.interactive) {
                    try await PhotoClassifier.classify(photo.image)
                }
            )
        }
        guard analysisGeneration == generation, !Task.isCancelled else { return }
        for (id, labels) in readings {
            guard let labels else { continue }
            classifiedIDs.insert(id)
            noteFood(PhotoFoodGuess.confidence(in: labels), for: id)
        }
        placeMeals()
    }

    private struct PreviewPhoto: Sendable {
        let id: String
        let image: CGImage
    }

    private func noteFood(_ confidence: Double?, for photoID: String) {
        guard let confidence else { return }
        foodConfidence[photoID] = max(foodConfidence[photoID] ?? 0, confidence)
    }

    /// Every recorded meal on the selection's capture days. A failed or cut-short read is not
    /// "no meals": nothing new is proposed from it.
    private func loadMealWindow(client: CubbyClient, generation: UUID) async {
        if case .loaded = mealWindow { return placeMeals() }
        let runs = Self.captureRuns(items.compactMap(\.capturedAt))
        mealWindow = .loading
        let captures = items.map {
            PhotoTimeZoneResolver.Capture(id: $0.id, date: $0.capturedAt, location: $0.location)
        }
        async let zones = PhotoTimeZoneResolver.shared.resolve(captures)
        do {
            let descriptor = EntityCatalog[.meal]
            let pages = try await runs.concurrentMap(limit: 4) { run in
                try await Self.meals(
                    from: run.lowerBound, through: run.upperBound, descriptor, client: client)
            }
            let resolved = await zones
            guard analysisGeneration == generation, !Task.isCancelled else { return }
            mealCaptureZones = resolved
            mealWindow = .loaded(pages.flatMap(\.self))
        } catch {
            let resolved = await zones
            guard analysisGeneration == generation, !Task.isCancelled, !error.isCancellation else { return }
            mealCaptureZones = resolved
            Diagnostics.report(error, context: "photos.manifest.mealWindow")
            mealWindow = .failed
        }
        placeMeals()
    }

    nonisolated static func meals(
        from first: Date, through last: Date, _ descriptor: EntityDescriptor, client: CubbyClient
    ) async throws -> [EntityRow] {
        let filters = await PhotoEntityChooserModel.captureWindowFilters(
            descriptor: descriptor, key: "date", first: first, last: last, before: 0, after: 0)
        var rows: [EntityRow] = []
        var page = 1
        while true {
            let result = try await client.list(
                descriptor, page: page, pageSize: 50, sort: "date", filters: filters)
            rows += result.items
            guard result.meta.hasNextPage else {
                // A row this build can't read is dropped from the page, not reported.
                let received = Set(rows.map(\.id)).count
                guard received >= result.meta.totalCount ?? received,
                    rows.allSatisfy({ $0.raw.recordValue("date")?.stringValue != nil })
                else { throw IncompleteMeals() }
                return rows
            }
            guard !result.items.isEmpty else { throw IncompleteMeals() }
            page += 1
        }
    }

    /// Some recorded meals are missing or unreadable, so "no meal then" can't be concluded.
    struct IncompleteMeals: Error {}

    /// The capture days, joined into runs so photos months apart don't fetch everything between.
    package nonisolated static func captureRuns(_ dates: [Date]) -> [ClosedRange<Date>] {
        let calendar = HouseholdDay.calendar
        let days = dates.flatMap { date -> [Date] in
            // A capture can be a day ahead or behind California. Include the evening before
            // the earliest local day for photos taken just after midnight.
            let day = calendar.startOfDay(for: date)
            return [-2, 1].compactMap { calendar.date(byAdding: .day, value: $0, to: day) }
        }
        return Set(days).sorted().reduce(into: []) { runs, day in
            if let last = runs.last,
                (calendar.dateComponents([.day], from: last.upperBound, to: day).day ?? .max) <= 7
            {
                runs[runs.count - 1] = last.lowerBound...day
            } else {
                runs.append(day...day)
            }
        }
    }

    /// Re-plans every meal photo the member hasn't placed from what is known right now. Cheap and
    /// repeatable: call it whenever a photo's food guess, its type or the meals change.
    func placeMeals() {
        guard plansMeals, !isCommitting, !hasCommitted, !commitRequiresReview,
            let existing = destinationOptions.first(where: {
                $0.route.source == .meal && $0.route.kind == .`self`
            }),
            let create = Self.createSelfOption(for: .meal)
        else { return }
        for (id, value) in prepared {
            noteFood(PhotoFoodGuess.confidence(in: value.1.classifications), for: id)
        }

        let photos = items.filter {
            !isLocked($0.id) && !manuallyAssignedIDs.contains($0.id) && isMealPhoto($0.id)
                && (assignments[$0.id] == nil || automaticMealIDs.contains($0.id))
        }
        // Recomputed from scratch, so a photo that stopped looking like a meal lets go of it.
        for id in automaticMealIDs where !isLocked(id) && !manuallyAssignedIDs.contains(id) {
            assignments[id] = nil
        }
        automaticMealIDs = automaticMealIDs.filter { isLocked($0) }
        mealChoices = [:]

        var rows: [EntityRow] = []
        if case .loaded(let loaded) = mealWindow { rows = loaded }
        let rowsByID = Dictionary(rows.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        let plan = PhotoMealPlanner.plan(
            photos: photos.map(planningPhoto),
            meals: rows.compactMap { row in
                row.raw.recordValue("date")?.stringValue.map {
                    PhotoMealPlanner.Meal(
                        id: row.id, day: String($0.prefix(10)),
                        slot: row.raw.recordValue("mealType")?.stringValue)
                }
            },
            isComplete: { if case .loaded = mealWindow { true } else { false } }())
        let newMealKeys = draftKeys(for: plan, option: create)

        for photo in photos {
            if typeScopes[photo.id] == nil { suggestedSourceTypes[photo.id] = .meal }
            switch plan[photo.id] {
            case .existing(let mealID, let matchesSlot):
                guard let row = rowsByID[mealID] else { continue }
                assignments[photo.id] = PhotoDestinationAssignment(
                    route: existing.route, source: EntityRef(entity: .meal, id: row.id), sourceRow: row,
                    recordID: row.id, title: row.title, replaceConfirmed: false,
                    evidence: (matchesSlot ? PhotoEvidenceScorer.Reason.matchingMealSlot : .sameDayMeal)
                        .label,
                    decision: .automaticPrimary)
                automaticMealIDs.insert(photo.id)
            case .new(let day, let slot, let sitting):
                let key = newMealKeys[sitting] ?? sitting
                self.newMealKeys[photo.id] = key
                let proposed = newMeal(
                    option: create, day: day, slot: slot, capturedAt: photo.capturedAt,
                    key: "\(planID):\(key)", decision: .automaticPrimary)
                // A meal the member already moved a photo into keeps the day and slot they saw.
                assignments[photo.id] = sharedDraft(proposed) ?? proposed
                automaticMealIDs.insert(photo.id)
            case .choose(let mealIDs):
                mealChoices[photo.id] = mealIDs.compactMap { rowsByID[$0] }
            case .apart(let mealID):
                mealChoices[photo.id] = rowsByID[mealID].map { [$0] }
            case .undated, nil:
                break
            }
        }
        analysisRevision += 1
    }

    /// One draft key per sitting, by the sitting's first photo. A sitting keeps the key any of its
    /// photos had before, so a photo the member already moved into it still shares its new meal.
    private func draftKeys(
        for plan: [String: PhotoMealPlanner.Placement], option: PhotoDestinationOption
    ) -> [String: String] {
        var sittings: [String: [String]] = [:]
        for (id, placement) in plan {
            if case .new(_, _, let sitting) = placement { sittings[sitting, default: []].append(id) }
        }
        // When a sitting splits, the part with the photo the key is named after keeps it.
        let claims = sittings.map { sitting, ids in
            let known = Set(ids.compactMap { newMealKeys[$0] }).sorted().filter {
                !isSavedElsewhere(newMealDraftID(option, key: "\(planID):\($0)"), from: ids)
            }
            return (sitting: sitting, own: known.first(where: ids.contains), known: known)
        }.sorted { ($0.own == nil ? 1 : 0, $0.sitting) < ($1.own == nil ? 1 : 0, $1.sitting) }
        var taken: Set<String> = []
        return claims.reduce(into: [:]) { keys, claim in
            var key =
                ([claim.own].compactMap(\.self) + claim.known + [claim.sitting])
                .first { !taken.contains($0) } ?? claim.sitting
            while taken.contains(key)
                || isSavedElsewhere(
                    newMealDraftID(option, key: "\(planID):\(key)"), from: sittings[claim.sitting] ?? [])
            { key += "+" }
            taken.insert(key)
            keys[claim.sitting] = key
        }
    }

    private func planningPhoto(_ item: PhotoSelectionItem) -> PhotoMealPlanner.Photo {
        let confidence = foodConfidence[item.id] ?? 0
        let capture = PhotoTimeZoneResolver.Capture(
            id: item.id, date: item.capturedAt, location: item.location)
        return .init(
            id: item.id, capturedAt: item.capturedAt,
            canStartMeal: typeScopes[item.id] == .type(.meal) || PhotoFoodGuess.canStartMeal(confidence),
            timeZone: mealCaptureZones[item.id] ?? HouseholdDay.timeZone, coordinate: capture.coordinate,
            foodConfidence: confidence)
    }

    /// Whether already assigned photos are making this draft's meal in a different sitting.
    private func isSavedElsewhere(_ draftID: String, from photoIDs: [String]) -> Bool {
        let photos = items.filter { photoIDs.contains($0.id) }.map(planningPhoto)
        let holders = items.filter { isLocked($0.id) && assignments[$0.id]?.createDraft?.id == draftID }
        return !holders.isEmpty
            && !holders.map(planningPhoto).contains { held in
                photos.contains { PhotoMealPlanner.canShareNewSitting(held, $0) }
            }
    }

    private func newMealDraftID(_ option: PhotoDestinationOption, key: String) -> String {
        "\(option.id):new:\(key)"
    }

    /// The assignment other photos already hold for the same new record, if any.
    func sharedDraft(_ assignment: PhotoDestinationAssignment?) -> PhotoDestinationAssignment? {
        guard let draft = assignment?.createDraft else { return nil }
        return assignments.values.first { $0.createDraft?.id == draft.id }
    }

    private func newMeal(
        option: PhotoDestinationOption, day: String, slot: String, capturedAt: Date?, key: String,
        decision: PhotoRouteDecision, fields: [String: JSONValue] = [:], title: String? = nil
    ) -> PhotoDestinationAssignment {
        let label = MealSlotPresentation.byID[slot]?.label ?? option.descriptor.singular
        var body = PhotoCreateForm.createPrefill(option: option, source: nil, captureDate: capturedAt)
        body["date"] = .string(day)
        body["mealType"] = .string(slot)
        body.merge(fields) { _, selected in selected }
        let title = title ?? "New \(label.lowercased())"
        return PhotoDestinationAssignment(
            route: option.route, source: nil, sourceRow: nil, recordID: nil,
            title: title, replaceConfirmed: false,
            evidence: "No meal recorded then",
            createDraft: PhotoCreateDraft(
                id: newMealDraftID(option, key: key), route: option.route, source: nil, body: body,
                title: title, captureDate: capturedAt),
            decision: decision)
    }
}

/// Gathers upload events off the main actor and hands the newest totals over at most once per
/// main-actor turn, so a fast upload never floods the UI.
nonisolated final class PhotoUploadEvents: Sendable {
    private struct State {
        var meter = PhotoUploadMeter()
        var isPublishing = false
        var onChange: (@MainActor @Sendable (PhotoUploadMeter) -> Void)?
    }

    private let state = Mutex(State())

    func publish(to onChange: @escaping @MainActor @Sendable (PhotoUploadMeter) -> Void) {
        state.withLock { $0.onChange = onChange }
    }

    func receive(_ event: PhotoUploadEvent) {
        let startsPublishing = state.withLock { state in
            state.meter.apply(event)
            defer { state.isPublishing = true }
            return !state.isPublishing
        }
        guard startsPublishing else { return }
        Task { @MainActor in
            let (meter, onChange) = state.withLock { state in
                state.isPublishing = false
                return (state.meter, state.onChange)
            }
            onChange?(meter)
        }
    }
}
