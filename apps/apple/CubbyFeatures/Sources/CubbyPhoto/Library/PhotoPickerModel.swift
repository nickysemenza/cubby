import CubbyAppCore
import CubbyAppServices
import CubbyKit
import CubbyPhotoServices
import Foundation
import Observation
import SwiftUI

/// One picker's state: what the grid shows (`grid`), what is selected, the category filter, and
/// attach mode's suggestions. The Photos tab keeps its selection on `PhotoLibraryStore` so it
/// survives leaving the tab; a sheet picker keeps its own.
@MainActor
@Observable
final class PhotoPickerModel {
    let mode: PhotoPickerMode
    let grid: PhotoGridSnapshotModel
    let shelf = PhotoMealShelfModel()
    private(set) var localSelection: [String] = []
    private(set) var category: PhotoCategory?
    private(set) var suggestedItems: [PhotoGridAssetItem] = []
    /// Bumped when a tap is refused because the selection is full: pulses the dock.
    private(set) var limitPulse = 0
    private(set) var isPreparing = false
    var message: String?
    private(set) var categoryError: String?

    @ObservationIgnored let actions = PhotoGridActions()
    @ObservationIgnored private var categoryMembers: Set<String>?
    @ObservationIgnored private var categoryRevision = 0
    @ObservationIgnored private var requestedCategory: PhotoCategory?
    @ObservationIgnored private var categoryTask: Task<Void, Never>?
    @ObservationIgnored private var categoryGeneration = 0
    @ObservationIgnored private var suggestionTask: Task<Void, Never>?
    @ObservationIgnored private var preparation: Task<Void, Never>?
    @ObservationIgnored private var preparationGeneration = UUID()
    @ObservationIgnored private weak var library: PhotoLibraryStore?

    init(mode: PhotoPickerMode) {
        self.mode = mode
        grid = PhotoGridSnapshotModel(scope: .all, attachTarget: mode.attachTarget)
    }

    func bind(library: PhotoLibraryStore) {
        self.library = library
    }

    /// The months whose meal shelf shows: only while browsing the whole library for photos that
    /// aren't in Cubby, or the category meals belong to.
    var shelfMonths: Set<Date> {
        guard mode.isLibrary, grid.scope == .all || grid.scope == .new, library?.source == .allPhotos,
            category?.entities.contains(.meal) ?? true
        else { return [] }
        return shelf.months
    }

    // MARK: Selection

    var selection: [String] {
        if mode.isLibrary { return library?.selectedIDs ?? [] }
        return localSelection
    }

    private func setSelection(_ ids: [String]) {
        if mode.isLibrary { library?.selectedIDs = ids } else { localSelection = ids }
    }

    func isSelected(_ id: String) -> Bool { selection.contains(id) }

    /// Adds or removes `id`. A full selection refuses with a pulse instead of an alert.
    func toggle(_ id: String) {
        var ids = selection
        if let index = ids.firstIndex(of: id) {
            ids.remove(at: index)
        } else if ids.count < mode.limit {
            ids.append(id)
        } else {
            limitPulse += 1
            return
        }
        setSelection(ids)
    }

    func clearSelection() { setSelection([]) }

    func removeFromSelection(_ ids: some Sequence<String>) {
        let removed = Set(ids)
        setSelection(selection.filter { !removed.contains($0) })
    }

    func restoreSelection(_ ids: [String]) {
        var current = selection
        for id in ids where !current.contains(id) && current.count < mode.limit { current.append(id) }
        setSelection(current)
    }

    // MARK: Grid input

    /// Rebuilds the grid input from the library and match store. Called from `.onChange`
    /// observers in a tiny feed view, never from the grid's own body.
    func refresh(library: PhotoLibraryStore, matches: PhotoMatchStore) {
        let members: Set<String>?
        switch (library.sourceMemberIDs, categoryMembers) {
        case (nil, nil): members = nil
        case (let source?, nil): members = source
        case (nil, let category?): members = category
        case (let source?, let category?): members = source.intersection(category)
        }
        let months = library.months.map { PhotoMonthSectionSnapshot(id: $0.id, items: $0.items) }
        grid.update(
            PhotoGridSnapshotModel.Input(
                months: months, membership: matches.membershipSnapshot, sourceMembers: members,
                structureRevision: .init(
                    months: library.monthsRevision,
                    source: library.sourceRevision &* 10_000 &+ categoryRevision)))
        scheduleSuggestions(months: months, matches: matches)
    }

    /// Publishes a category and its membership together once the cache read succeeds.
    func setCategory(
        _ category: PhotoCategory?, analysisStore: PhotoAnalysisStore?, library: PhotoLibraryStore,
        matches: PhotoMatchStore
    ) {
        requestedCategory = category
        refreshCategory(analysisStore: analysisStore, library: library, matches: matches)
    }

    func refreshCategory(
        analysisStore: PhotoAnalysisStore?, library: PhotoLibraryStore, matches: PhotoMatchStore
    ) {
        categoryTask?.cancel()
        categoryGeneration += 1
        let generation = categoryGeneration
        guard let requestedCategory else {
            guard category != nil || categoryError != nil else { return }
            category = nil
            categoryMembers = nil
            categoryError = nil
            categoryRevision += 1
            refresh(library: library, matches: matches)
            return
        }
        guard let analysisStore else {
            categoryError = "Photo categories are unavailable."
            return
        }
        categoryTask = Task { [weak self] in
            guard let self else { return }
            do {
                let members = try await analysisStore.ids(
                    in: requestedCategory.key, newerThan: PhotoClassificationSweep.categoriesVersion)
                guard categoryGeneration == generation, !Task.isCancelled else { return }
                category = requestedCategory
                categoryMembers = members
                categoryError = nil
                categoryRevision += 1
                refresh(library: library, matches: matches)
            } catch {
                guard categoryGeneration == generation, !error.isCancellation, !Task.isCancelled else {
                    return
                }
                categoryError = "Couldn't load photo category. \(error.userMessage)"
                Diagnostics.report(error, context: "photos.categories")
            }
        }
    }

    /// Attach mode's "Suggested for" strip, recomputed off the grid's body after match or library
    /// changes settle.
    /// The pass walks every library photo, so it runs off the main actor and hands back the items
    /// themselves: no whole-library flatten or id lookup table on main.
    private func scheduleSuggestions(months: [PhotoMonthSectionSnapshot], matches: PhotoMatchStore) {
        guard let target = mode.attachTarget else { return }
        suggestionTask?.cancel()
        let membership = matches.membershipSnapshot
        suggestionTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(300)) } catch { return }
            let suggested = await Self.suggestions(membership: membership, target: target, months: months)
            guard let self, !Task.isCancelled else { return }
            if suggested != suggestedItems { suggestedItems = suggested }
        }
    }

    @concurrent
    nonisolated private static func suggestions(
        membership: PhotoMatchMembership, target: PhotoAttachTarget, months: [PhotoMonthSectionSnapshot]
    ) async -> [PhotoGridAssetItem] {
        membership.suggestions(for: target, in: months, limit: 24)
    }

    // MARK: Preparing a selection

    /// Fetches full previews (from iCloud when needed) for `ids`, then hands them to `deliver`.
    func prepare(
        _ ids: [String], library: PhotoLibraryStore,
        deliver: @escaping @MainActor ([PhotoSelectionItem]) async -> Void
    ) {
        guard !ids.isEmpty else { return }
        run(context: "photos.picker.selection") {
            let items = try await library.selection(ids)
            try Task.checkCancellation()
            await deliver(items)
        }
    }

    func cancelPreparation() {
        preparationGeneration = UUID()
        preparation?.cancel()
        preparation = nil
        isPreparing = false
    }

    /// Runs a selection source using the same cancellation and busy state as grid preparation.
    func run(context: String, _ work: @escaping @MainActor () async throws -> Void) {
        guard !isPreparing else { return }
        let generation = UUID()
        preparationGeneration = generation
        isPreparing = true
        message = nil
        preparation = Task { [weak self] in
            defer {
                if let self, self.preparationGeneration == generation {
                    self.preparation = nil
                    self.isPreparing = false
                }
            }
            do {
                try Task.checkCancellation()
                try await work()
            } catch is CancellationError {
            } catch {
                guard !Task.isCancelled else { return }
                self?.message = error.userMessage
                Diagnostics.report(error, context: context)
            }
        }
    }
}

/// The grid's stable action target, held outside Observation so tiles never re-render because of
/// it. Tiles report taps and visibility here; it debounces visibility into a PhotoKit preheat
/// window and a scroll-idle match check for what is on screen.
@MainActor
final class PhotoGridActions {
    var onTap: (String) -> Void = { _ in }
    var onPreview: (String) -> Void = { _ in }
    var onOpenRecord: (String) -> Void = { _ in }
    var onInspect: (String) -> Void = { _ in }
    var onVisibleMonths: ([Date]) -> Void = { _ in }
    var onTop: (PhotoMealShelfModel.Top?) -> Void = { _ in }
    var onOpenCard: (PhotoMealCard) -> Void = { _ in }
    var onAddCard: (_ chosen: PhotoMealCard, _ original: PhotoMealCard) -> Void = { _, _ in }
    var onReviewShelf: (Date) -> Void = { _ in }
    weak var library: PhotoLibraryStore?
    weak var matches: PhotoMatchStore?
    var isAttach = false
    var pixelSize = 256

    private var visible: Set<String> = []
    private var index: [String: Int] = [:]
    private var ordered: [String] = []
    private var monthOf: [String: Date] = [:]
    private var debounce: Task<Void, Never>?
    private var lastMonths: [Date] = []

    /// The grid's display order, for preheating the tiles just past the visible ones.
    func setOrder(_ snapshot: PhotoGridSnapshot) {
        ordered = snapshot.sections.flatMap { $0.items.map(\.id) }
        index = Dictionary(ordered.enumerated().map { ($1, $0) }, uniquingKeysWith: { first, _ in first })
        monthOf = Dictionary(
            snapshot.sections.flatMap { section in section.items.map { ($0.id, section.id) } },
            uniquingKeysWith: { first, _ in first })
        schedule()
    }

    var orderedIDs: [String] { ordered }

    func appeared(_ id: String) {
        visible.insert(id)
        schedule()
    }

    func disappeared(_ id: String) {
        visible.remove(id)
        schedule()
    }

    func stop() {
        debounce?.cancel()
        library?.stopPreheating()
    }

    private func schedule() {
        debounce?.cancel()
        debounce = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(150)) } catch { return }
            self?.flush()
        }
    }

    private func flush() {
        guard let library else { return }
        let positions = visible.compactMap { index[$0] }.sorted()
        guard let low = positions.first, let high = positions.last else {
            library.stopPreheating()
            return
        }
        let span = high - low + 1
        let lower = max(0, low - span)
        let upper = min(ordered.count - 1, high + span)
        library.updatePreheatWindow(ids: Array(ordered[lower...upper]), pixelSize: pixelSize)
        if let matches {
            library.prioritizeMatchCheck(
                for: positions.map { ordered[$0] }, matches: matches, isAttach: isAttach)
        }
        if let month = monthOf[ordered[low]] {
            let showsStart = low == 0 || monthOf[ordered[low - 1]] != month
            onTop(.init(month: month, showsStart: showsStart))
        }
        let months = Array(Set(positions.compactMap { monthOf[ordered[$0]] })).sorted()
        if months != lastMonths {
            lastMonths = months
            onVisibleMonths(months)
        }
    }
}

extension EnvironmentValues {
    @Entry var photoGridActions: PhotoGridActions?
}
