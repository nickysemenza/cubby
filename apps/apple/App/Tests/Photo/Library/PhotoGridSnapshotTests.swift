import CubbyKit
import Foundation
import Testing

@testable import Cubby
@testable import CubbyPhotoServices

/// Off-body scope filtering (`PhotoGridSnapshot.swift`) and the whole-library prune guard for
/// album sources (`PhotoLibrarySource.swift`, `PhotoLibraryStore.pruneLiveIDs`).
@MainActor
@Suite("PhotoGridSnapshot")
struct PhotoGridSnapshotTests {
    private static let day: TimeInterval = 24 * 60 * 60
    private static let reference = Date(timeIntervalSinceReferenceDate: 800_000_000)
    private static let march = Date(timeIntervalSinceReferenceDate: 790_000_000)
    private static let april = Date(timeIntervalSinceReferenceDate: 799_000_000)

    private static func item(_ id: String, _ date: Date?) -> PhotoGridAssetItem {
        PhotoGridAssetItem(id: id, modificationStamp: 0, creationDate: date)
    }

    private static func candidate(_ image: String, _ confidence: DedupCandidate.Confidence)
        -> DedupCandidate
    {
        DedupCandidate(id: ImageCode(image), basis: .content, confidence: confidence, distance: 2)
    }

    /// strong → IMG-A (owned by MEAL-1), possible → IMG-B (owned by TASK-2), checked no-match,
    /// unchecked, near the reference date, and strong to the attach target itself.
    private static let months = [
        PhotoMonthSectionSnapshot(
            id: april,
            items: [
                item("strong", reference.addingTimeInterval(-10 * day)),
                item("possible", reference.addingTimeInterval(-12 * day)),
                item("near", reference.addingTimeInterval(-0.5 * day)),
                item("on-target", reference.addingTimeInterval(-0.25 * day)),
            ]),
        PhotoMonthSectionSnapshot(
            id: march,
            items: [item("checked-none", march), item("unchecked", march), item("draft-only", march)]),
    ]

    private static let membership = PhotoMatchMembership(
        candidates: [
            "strong": [candidate("IMG-A", .strong)],
            "possible": [candidate("IMG-B", .possible)],
            "checked-none": [],
            "on-target": [candidate("IMG-T", .strong)],
            "draft-only": [candidate("draft:other", .strong)],
        ],
        directOwnersByImageID: ["IMG-A": ["MEAL-1"], "IMG-B": ["TASK-2"], "IMG-T": ["TASK-2"]])

    private func ids(_ snapshot: PhotoGridSnapshot) -> [String] {
        snapshot.sections.flatMap(\.items).map(\.id)
    }

    private func build(
        _ scope: PhotoPickerScope, target: PhotoAttachTarget? = nil, source: Set<String>? = nil
    ) -> PhotoGridSnapshot {
        PhotoGridSnapshot.build(
            months: Self.months, scope: scope, membership: Self.membership, target: target,
            sourceMembers: source)
    }

    @Test func scopesPartitionByMatchState() {
        #expect(ids(build(.all)).count == 7)
        #expect(Set(ids(build(.inCubby))) == ["strong", "on-target"])
        #expect(ids(build(.suggested)) == ["possible"])
        // `.new` is checked-with-no-match plus unchecked; draft candidates never count as matches.
        #expect(Set(ids(build(.new))) == ["near", "checked-none", "unchecked", "draft-only"])
    }

    @Test func emptyMonthsDropAndCountsFollow() {
        let snapshot = build(.suggested)
        #expect(snapshot.sections.map(\.id) == [Self.april])
        #expect(snapshot.totalCount == 1)
    }

    @Test func attachModeSuggestsTargetMatchesAndNearbyCapturesOnly() {
        let target = PhotoAttachTarget(shortcode: "TASK-2", referenceDate: Self.reference)
        // Both visual candidates remain selectable, including the strong match to the target.
        #expect(ids(build(.suggested, target: target)) == ["possible", "near", "on-target"])
        let elsewhere = PhotoAttachTarget(shortcode: "MEAL-9", referenceDate: nil)
        #expect(ids(build(.suggested, target: elsewhere)).isEmpty)
    }

    /// A date-only record day is a local calendar day: an evening Pacific photo is on it, and the
    /// window is one calendar day either side, not 24 hours from midnight UTC.
    @Test func dateOnlyReferenceDatesMatchByLocalCalendarDay() throws {
        var pacific = Calendar(identifier: .gregorian)
        pacific.timeZone = try #require(TimeZone(identifier: "America/Los_Angeles"))
        let reference = try #require(PhotoPickerMode.referenceDate(parsing: "2026-06-10", calendar: pacific))
        #expect(
            reference == pacific.date(from: DateComponents(year: 2026, month: 6, day: 10, hour: 0, minute: 0))
        )
        let target = PhotoAttachTarget(shortcode: "MEAL-9", referenceDate: reference, calendar: pacific)
        func taken(_ day: Int, _ hour: Int, _ minute: Int = 0) -> Date? {
            pacific.date(from: DateComponents(year: 2026, month: 6, day: day, hour: hour, minute: minute))
        }
        #expect(target.isNearReferenceDate(taken(10, 21, 30)))
        #expect(target.isNearReferenceDate(taken(11, 23, 59)))
        #expect(target.isNearReferenceDate(taken(9, 0, 5)))
        #expect(!target.isNearReferenceDate(taken(12, 0, 5)))
        #expect(!target.isNearReferenceDate(taken(8, 23, 55)))
        // A full timestamp is still that instant.
        #expect(
            PhotoPickerMode.referenceDate(parsing: "2026-06-10T19:30:00Z", calendar: pacific)
                == Date(timeIntervalSince1970: 1_781_119_800))
        #expect(PhotoPickerMode.referenceDate(parsing: "2026-02-30", calendar: pacific) == nil)
    }

    @Test func sourceMembershipFiltersBeforeScope() {
        #expect(ids(build(.all, source: ["unchecked", "strong"])) == ["strong", "unchecked"])
        #expect(ids(build(.new, source: ["unchecked", "strong"])) == ["unchecked"])
    }

    @Test func pruneRunsOnlyForTheWholeLibrary() {
        let ids = ["a", "b"]
        #expect(
            PhotoLibraryStore.pruneLiveIDs(
                indexedSource: .allPhotos, indexedIDs: ids, hasCompletedFullEnumeration: true) == ["a", "b"])
        for source in [
            PhotoLibrarySource.favorites, .screenshots, .album(id: "album-1", title: "Kitchen"),
        ] {
            #expect(!source.allowsPruneMissing)
            #expect(
                PhotoLibraryStore.pruneLiveIDs(
                    indexedSource: source, indexedIDs: ids, hasCompletedFullEnumeration: true) == nil)
        }
    }

    /// An interrupted enumeration's partial index must never prune the photos it did not reach.
    @Test func pruneNeverRunsAgainstAnUnfinishedEnumeration() {
        #expect(
            PhotoLibraryStore.pruneLiveIDs(
                indexedSource: .allPhotos, indexedIDs: ["a"], hasCompletedFullEnumeration: false) == nil)
    }

    @Test func modelBumpsRevisionOnlyWhenMembershipChanges() async {
        let model = PhotoGridSnapshotModel(scope: .new, debounce: .zero)
        var input = PhotoGridSnapshotModel.Input(
            months: Self.months, membership: Self.membership, sourceMembers: nil,
            structureRevision: .init(months: 1, source: 0))
        model.update(input)
        await model.flush()
        #expect(model.gridRevision == 1)
        #expect(model.snapshot.totalCount == 4)

        // A match update that leaves `.new` membership unchanged (a new strong owner for an
        // already-strong photo) must not republish.
        var candidates = Self.membership.candidates
        candidates["strong"] = [Self.candidate("IMG-A", .strong), Self.candidate("IMG-C", .strong)]
        input.membership = PhotoMatchMembership(
            candidates: candidates, directOwnersByImageID: Self.membership.directOwnersByImageID)
        model.update(input)
        await model.flush()
        #expect(model.gridRevision == 1)

        // A photo leaving `.new` does republish.
        candidates["unchecked"] = [Self.candidate("IMG-A", .possible)]
        input.membership = PhotoMatchMembership(
            candidates: candidates, directOwnersByImageID: Self.membership.directOwnersByImageID)
        model.update(input)
        await model.flush()
        #expect(model.gridRevision == 2)
        #expect(!model.snapshot.sections.flatMap(\.items).contains { $0.id == "unchecked" })

        model.setScope(.all)
        await model.flush()
        #expect(model.gridRevision == 3)
        #expect(model.snapshot.totalCount == 7)
        // `.all` ignores match-only updates entirely.
        candidates["checked-none"] = [Self.candidate("IMG-A", .strong)]
        input.membership = PhotoMatchMembership(
            candidates: candidates, directOwnersByImageID: Self.membership.directOwnersByImageID)
        model.update(input)
        await model.flush()
        #expect(model.gridRevision == 3)
    }
}
