import CubbyKit
import Foundation
import Observation

/// Which photos a picker grid shows, by Cubby match state.
nonisolated package enum PhotoPickerScope: String, CaseIterable, Identifiable, Sendable {
    /// Not in Cubby: checked with no strong or possible match, plus photos not checked yet.
    case new
    /// Possible matches. In attach mode: possible matches to the target record, plus photos
    /// captured within a calendar day of its reference date.
    case suggested
    /// Strong matches.
    case inCubby
    /// Everything.
    case all

    package var id: String { rawValue }
}

/// The record an attach-mode picker adds photos to.
nonisolated package struct PhotoAttachTarget: Hashable, Sendable {
    package let shortcode: String
    /// The record's own date (a meal's time, a purchase date); photos captured within
    /// `PhotoAttachTarget.captureWindowDays` calendar days of it are suggested.
    package let referenceDate: Date?
    /// The calendar days are compared in: the member's own (`Calendar.current`), so a date-only
    /// record day and an evening photo land on the same local day.
    package let calendar: Calendar

    package init(shortcode: String, referenceDate: Date?, calendar: Calendar = .current) {
        self.shortcode = shortcode
        self.referenceDate = referenceDate
        self.calendar = calendar
    }

    /// The reference day plus one calendar day either side.
    package static let captureWindowDays = 1

    /// Whether `creationDate` falls on the reference date's local calendar day or one either side.
    /// Days, not a 24-hour interval: a date-only `2026-06-10` (local midnight) must still reach an
    /// `06-11` evening photo.
    package func isNearReferenceDate(_ creationDate: Date?) -> Bool {
        guard let referenceDate, let creationDate else { return false }
        let days = calendar.dateComponents(
            [.day], from: calendar.startOfDay(for: referenceDate), to: calendar.startOfDay(for: creationDate)
        ).day
        guard let days else { return false }
        return abs(days) <= Self.captureWindowDays
    }
}

/// A value copy of `PhotoMatchStore`'s match results, cheap to take (both dictionaries are
/// copy-on-write) and safe to classify off the main actor.
nonisolated package struct PhotoMatchMembership: Sendable {
    package enum Kind: Sendable, Equatable {
        case strong
        case possible
        /// Checked with no match, or not checked yet: both belong to `.new`.
        case unmatched
    }

    package var candidates: [String: [DedupCandidate]]
    package var directOwnersByImageID: [String: [String]]

    package init(
        candidates: [String: [DedupCandidate]] = [:], directOwnersByImageID: [String: [String]] = [:]
    ) {
        self.candidates = candidates
        self.directOwnersByImageID = directOwnersByImageID
    }

    package static let empty = PhotoMatchMembership()

    /// Review-only draft candidates (`draft:` codes from an in-progress import) never count.
    private func stored(_ id: String) -> [DedupCandidate] {
        (candidates[id] ?? []).filter { !$0.id.rawValue.hasPrefix("draft:") }
    }

    package func kind(for id: String) -> Kind {
        let stored = stored(id)
        if stored.contains(where: { $0.confidence == .strong }) { return .strong }
        return stored.isEmpty ? .unmatched : .possible
    }

    package func owners(for id: String, confidence: DedupCandidate.Confidence) -> [String] {
        stored(id).filter { $0.confidence == confidence }
            .flatMap { directOwnersByImageID[$0.id.rawValue] ?? [] }
    }

    /// Whether `item` belongs in `scope`. Attach mode narrows `.suggested` to the target record
    /// and never re-suggests a photo already strongly linked to it.
    package func includes(
        _ item: PhotoGridAssetItem, in scope: PhotoPickerScope, target: PhotoAttachTarget?
    ) -> Bool {
        switch scope {
        case .all: return true
        case .inCubby: return kind(for: item.id) == .strong
        case .new: return kind(for: item.id) == .unmatched
        case .suggested:
            guard let target else { return kind(for: item.id) == .possible }
            return isSuggested(item, for: target)
        }
    }

    package func isSuggested(_ item: PhotoGridAssetItem, for target: PhotoAttachTarget) -> Bool {
        let kind = kind(for: item.id)
        if kind == .strong, owners(for: item.id, confidence: .strong).contains(target.shortcode) {
            return false
        }
        if kind == .possible, owners(for: item.id, confidence: .possible).contains(target.shortcode) {
            return true
        }
        return target.isNearReferenceDate(item.creationDate)
    }

    /// Attach mode's "Suggested for <record>" strip, at most `limit` photos: photos with a possible
    /// match to the target record first (closest hash first), then photos captured near its
    /// reference date (closest capture time first). Photos already strongly linked to the target
    /// are left out. A pure pass over `months`, so callers run it off the main actor.
    package func suggestions(
        for target: PhotoAttachTarget, in months: [PhotoMonthSectionSnapshot], limit: Int
    ) -> [PhotoGridAssetItem] {
        var possible: [(item: PhotoGridAssetItem, distance: Int)] = []
        var nearby: [(item: PhotoGridAssetItem, gap: TimeInterval)] = []
        for month in months {
            for item in month.items where isSuggested(item, for: target) {
                if kind(for: item.id) == .possible,
                    owners(for: item.id, confidence: .possible).contains(target.shortcode)
                {
                    let distance =
                        stored(item.id)
                        .filter { directOwnersByImageID[$0.id.rawValue]?.contains(target.shortcode) == true }
                        .map(\.distance).min() ?? .max
                    possible.append((item, distance))
                } else if let referenceDate = target.referenceDate, let creationDate = item.creationDate {
                    nearby.append((item, abs(creationDate.timeIntervalSince(referenceDate))))
                }
            }
        }
        possible.sort { $0.distance != $1.distance ? $0.distance < $1.distance : $0.item.id < $1.item.id }
        nearby.sort { $0.gap != $1.gap ? $0.gap < $1.gap : $0.item.id < $1.item.id }
        return Array((possible.map(\.item) + nearby.map(\.item)).prefix(limit))
    }
}

/// One month of a grid snapshot, newest first within the month.
nonisolated package struct PhotoMonthSectionSnapshot: Identifiable, Equatable, Sendable {
    package let id: Date
    package let items: [PhotoGridAssetItem]

    package init(id: Date, items: [PhotoGridAssetItem]) {
        self.id = id
        self.items = items
    }
}

/// The immutable section list a picker grid renders. Built off the main actor; the grid body
/// reads only this and `PhotoGridSnapshotModel.gridRevision`, never `PhotoMatchStore` revisions.
nonisolated package struct PhotoGridSnapshot: Equatable, Sendable {
    package let sections: [PhotoMonthSectionSnapshot]
    package let totalCount: Int

    package init(sections: [PhotoMonthSectionSnapshot]) {
        self.sections = sections
        self.totalCount = sections.reduce(0) { $0 + $1.items.count }
    }

    package static let empty = PhotoGridSnapshot(sections: [])

    /// Filters `months` to `sourceMembers` (an album or smart collection; `nil` is the whole
    /// library) and then to `scope`. Empty months are dropped.
    nonisolated package static func build(
        months: [PhotoMonthSectionSnapshot], scope: PhotoPickerScope, membership: PhotoMatchMembership,
        target: PhotoAttachTarget?, sourceMembers: Set<String>?
    ) -> PhotoGridSnapshot {
        if scope == .all, sourceMembers == nil {
            return PhotoGridSnapshot(sections: months.filter { !$0.items.isEmpty })
        }
        var sections: [PhotoMonthSectionSnapshot] = []
        for month in months {
            let items = month.items.filter { item in
                (sourceMembers?.contains(item.id) ?? true)
                    && membership.includes(item, in: scope, target: target)
            }
            if !items.isEmpty { sections.append(PhotoMonthSectionSnapshot(id: month.id, items: items)) }
        }
        return PhotoGridSnapshot(sections: sections)
    }
}

/// Owns one picker grid's filtered snapshot. Library and match changes feed `update(_:)`; the
/// rebuild runs off the main actor, debounced for match-dependent scopes, and `snapshot` and
/// `gridRevision` change only when the visible membership actually changes. Scan batches bumping
/// `PhotoMatchStore.revision` therefore never re-render the whole grid on their own.
@Observable
package final class PhotoGridSnapshotModel {
    /// Identifies the library structure a rebuild saw: the library's `monthsRevision` and
    /// `sourceRevision`. Lets `.all` skip match-only updates without comparing arrays.
    package struct StructureRevision: Hashable, Sendable {
        package let months: Int
        package let source: Int

        package init(months: Int, source: Int) {
            self.months = months
            self.source = source
        }
    }

    /// Everything a rebuild reads, captured on the main actor as cheap copy-on-write values.
    package struct Input: Sendable {
        package var months: [PhotoMonthSectionSnapshot]
        package var membership: PhotoMatchMembership
        package var sourceMembers: Set<String>?
        /// Must change whenever `months` or `sourceMembers` change.
        package var structureRevision: StructureRevision

        package init(
            months: [PhotoMonthSectionSnapshot], membership: PhotoMatchMembership,
            sourceMembers: Set<String>?, structureRevision: StructureRevision
        ) {
            self.months = months
            self.membership = membership
            self.sourceMembers = sourceMembers
            self.structureRevision = structureRevision
        }
    }

    package private(set) var snapshot: PhotoGridSnapshot = .empty
    /// Bumped only when `snapshot`'s membership changes. Key grid identity off this.
    package private(set) var gridRevision = 0
    package private(set) var scope: PhotoPickerScope
    package private(set) var attachTarget: PhotoAttachTarget?

    @ObservationIgnored private var input: Input?
    @ObservationIgnored private var builtStructureRevision: StructureRevision?
    @ObservationIgnored private var builtScope: PhotoPickerScope?
    @ObservationIgnored private var task: Task<Void, Never>?
    @ObservationIgnored private var buildToken = 0
    @ObservationIgnored private let debounce: Duration

    package init(
        scope: PhotoPickerScope = .all, attachTarget: PhotoAttachTarget? = nil,
        debounce: Duration = .milliseconds(250)
    ) {
        self.scope = scope
        self.attachTarget = attachTarget
        self.debounce = debounce
    }

    /// Call from `.onChange` of the library's `monthsRevision`/`sourceRevision` and the match
    /// store's `revision`, never from a view body.
    package func update(library: PhotoLibraryStore, matches: PhotoMatchStore) {
        update(
            Input(
                months: library.months.map { PhotoMonthSectionSnapshot(id: $0.id, items: $0.items) },
                membership: matches.membershipSnapshot, sourceMembers: library.sourceMemberIDs,
                structureRevision: StructureRevision(
                    months: library.monthsRevision, source: library.sourceRevision)))
    }

    package func update(_ input: Input) {
        self.input = input
        let structureChanged = builtStructureRevision != input.structureRevision
        if scope == .all, !structureChanged, builtScope == .all { return }
        schedule(debounced: !structureChanged && scope != .all)
    }

    /// A user action: rebuilds now, without the debounce.
    package func setScope(_ scope: PhotoPickerScope) {
        guard self.scope != scope else { return }
        self.scope = scope
        schedule(debounced: false)
    }

    package func setAttachTarget(_ target: PhotoAttachTarget?) {
        guard attachTarget != target else { return }
        attachTarget = target
        schedule(debounced: false)
    }

    /// Waits for any scheduled rebuild (tests, and callers that must read a settled snapshot).
    package func flush() async {
        while let task {
            await task.value
            if self.task == task { break }
        }
    }

    private func schedule(debounced: Bool) {
        guard let input else { return }
        task?.cancel()
        buildToken &+= 1
        let token = buildToken
        let scope = scope
        let target = attachTarget
        let previous = snapshot
        let delay = debounced ? debounce : nil
        task = Task { [weak self] in
            if let delay {
                do { try await Task.sleep(for: delay) } catch { return }
            }
            let next = await Self.build(input: input, scope: scope, target: target, previous: previous)
            guard let self, buildToken == token, !Task.isCancelled else { return }
            builtStructureRevision = input.structureRevision
            builtScope = scope
            if let next {
                snapshot = next
                gridRevision += 1
            }
        }
    }

    /// `nil` when the rebuilt snapshot equals `previous`, so nothing republishes.
    @concurrent
    nonisolated private static func build(
        input: Input, scope: PhotoPickerScope, target: PhotoAttachTarget?, previous: PhotoGridSnapshot
    ) async -> PhotoGridSnapshot? {
        let next = PhotoGridSnapshot.build(
            months: input.months, scope: scope, membership: input.membership, target: target,
            sourceMembers: input.sourceMembers)
        return next == previous ? nil : next
    }
}
