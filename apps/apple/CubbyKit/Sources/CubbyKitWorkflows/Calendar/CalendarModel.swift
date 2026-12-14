import CubbyAPI
import CubbyKitCore
import Foundation
import Observation

/// The calendar screen's state: the period and anchor, which kinds show, the selected day, and
/// one cached read per window. It reads the window on show, prefetches the period before and after
/// so stepping is instant, and drops its cache when a write touches a kind it reads.
@MainActor
@Observable
public final class CalendarModel {
    public enum Phase: Equatable {
        case loading
        case ready
        case failed(String)
    }

    public enum YearLayout: String, CaseIterable, Sendable {
        case weeks = "Weeks"
        case months = "Month rows"
        case continuous = "Continuous"

        public func placement(in range: DayRange) -> CalendarLayout.Placement {
            switch self {
            case .weeks: CalendarLayout.placeWeeks(range, weeksPerRow: 4)
            case .months: CalendarLayout.placeMonths(range)
            case .continuous: CalendarLayout.placeContinuous(range, cols: 28)
            }
        }

        public var columns: Int { self == .months ? CalendarLayout.monthRowColumns : 28 }
    }

    /// Narrows a read to the records a list's filters match (an entity calendar slot).
    public typealias Narrow = @MainActor (CalendarWindow) async throws -> CalendarWindow

    public private(set) var period: CalendarViewPeriod
    public private(set) var anchor: EpochDay
    public private(set) var today: EpochDay
    /// Kinds the read is limited to (an entity calendar); nil reads every kind.
    public let lockedKinds: Set<CalendarEntryKind>?
    /// Kinds the member hid with the kind toggles; hidden kinds are still read.
    public var hiddenKinds: Set<CalendarEntryKind> = []
    public private(set) var googleCalendars: [GoogleCalendarSource] = []
    public var hiddenCalendarIDs: Set<String> = []
    public var hideRecurring = false
    public var yearLayout: YearLayout = .weeks
    public private(set) var isSyncingGoogle = false
    public private(set) var googleSyncError: String?
    private var timedInYear = false
    private var timedOutsideYear = true

    public var showTimed: Bool {
        get { period == .year ? timedInYear : timedOutsideYear }
        set {
            if period == .year { timedInYear = newValue } else { timedOutsideYear = newValue }
        }
    }

    public var supportsGoogleCalendars: Bool { lockedKinds?.contains(.event) ?? true }

    public struct WindowKey: Hashable, Sendable {
        let range: DayRange
        let excludedCalendarIDs: [String]
        let includeTimed: Bool
        let includeRecurring: Bool

        func withRange(_ range: DayRange) -> Self {
            Self(
                range: range, excludedCalendarIDs: excludedCalendarIDs, includeTimed: includeTimed,
                includeRecurring: includeRecurring)
        }
    }

    public var windowKey: WindowKey {
        WindowKey(
            range: range.visible, excludedCalendarIDs: hiddenCalendarIDs.sorted(),
            includeTimed: showTimed, includeRecurring: !hideRecurring)
    }

    public var selectedDay: EpochDay?
    public private(set) var phase: Phase = .loading
    public private(set) var window: CalendarWindow?

    private let client: CubbyClient
    private let narrow: Narrow?
    private var cache: [WindowKey: CalendarWindow] = [:]
    private var inFlight: [WindowKey: Task<CalendarWindow, any Error>] = [:]
    private var generation = 0
    private var lastGoogleRefresh: Date?
    private var lastGoogleListing: GoogleCalendarList?

    public init(
        client: CubbyClient, period: CalendarViewPeriod = .month, anchor: EpochDay? = nil,
        lockedKinds: Set<CalendarEntryKind>? = nil, narrow: Narrow? = nil, today: EpochDay? = nil
    ) {
        let today = today ?? CalendarDays.householdToday()
        self.client = client
        self.period = period
        self.today = today
        self.anchor = anchor ?? today
        self.lockedKinds = lockedKinds
        self.narrow = narrow
    }

    public var range: CalendarPeriodRange { CalendarPeriodMath.range(anchor: anchor, period: period) }

    /// Kinds on show: the lock (or every kind) minus the member's hidden ones.
    public var visibleKinds: Set<CalendarEntryKind> {
        (lockedKinds ?? Set(CalendarEntryKind.allCases)).subtracting(hiddenKinds)
    }

    public func isVisible(_ entry: CalendarEntry) -> Bool {
        guard visibleKinds.contains(entry.kind) else { return false }
        guard entry.kind == .event else { return true }
        return (showTimed || entry.isAllDay) && (!hideRecurring || !entry.isRecurring)
            && (entry.eventCalendars.isEmpty
                || entry.eventCalendars.contains { !hiddenCalendarIDs.contains($0.id) })
    }

    /// Dinners x/7 is shown only while meals are on show and the kinds are not locked.
    public var showsDinners: Bool { lockedKinds == nil && visibleKinds.contains(.meal) }

    /// The entities whose writes make a read stale.
    public var refreshKeys: Set<EntityKey> {
        Set((lockedKinds ?? Set(CalendarEntryKind.allCases)).compactMap(\.entity))
    }

    // MARK: Navigation

    public func show(period: CalendarViewPeriod) {
        guard period != self.period else { return }
        self.period = period
        // Look-back periods end at the anchor's month; keep the selected day as the anchor.
        if let selectedDay { anchor = selectedDay }
    }

    /// A period on a given day: a mini-month opening its Month, a range opening as weeks.
    public func show(period: CalendarViewPeriod, at day: EpochDay) {
        self.period = period
        anchor = day
    }

    public func step(_ direction: Int) {
        anchor = CalendarPeriodMath.shift(anchor: anchor, period: period, by: direction)
        if let selectedDay, !range.active.contains(selectedDay) { self.selectedDay = nil }
    }

    public func goToToday() {
        today = CalendarDays.householdToday()
        anchor = today
    }

    public func jump(to day: EpochDay) {
        if !range.visible.contains(day) { anchor = day }
        selectedDay = day
    }

    /// Moves the selection by `days`, stepping the period when it leaves the window.
    public func moveSelection(by days: Int) {
        let next = (selectedDay ?? today) + days
        if !range.active.contains(next) { anchor = next }
        selectedDay = next
    }

    // MARK: Reading

    /// Reads the current window (from cache when held), then prefetches its neighbours unless a
    /// glance (Today's week strip) never steps.
    public func load(prefetchingNeighbours: Bool = true) async {
        let wanted = windowKey
        let token = generation
        if let held = cache[wanted] {
            window = held
            phase = .ready
        } else {
            phase = .loading
            do {
                let read = try await fetch(wanted)
                guard token == generation, wanted == windowKey else { return }
                window = read
                phase = .ready
            } catch  where error.isCancellation {
                return
            } catch {
                guard token == generation, wanted == windowKey else { return }
                phase = .failed(error.userMessage)
                return
            }
        }
        guard prefetchingNeighbours else { return }
        for direction in [1, -1] {
            let neighbour = CalendarPeriodMath.range(
                anchor: CalendarPeriodMath.shift(anchor: anchor, period: period, by: direction),
                period: period
            ).visible
            guard token == generation, wanted == windowKey, !Task.isCancelled else { return }
            let key = wanted.withRange(neighbour)
            if cache[key] == nil { _ = try? await fetch(key) }
        }
    }

    /// Drops every cached window and reads the current one again behind what is shown.
    public func refresh() async {
        generation += 1
        cache = [:]
        inFlight.values.forEach { $0.cancel() }
        inFlight = [:]
        today = CalendarDays.householdToday()
        await load()
    }

    /// A write elsewhere: re-read when it touched a kind this calendar shows.
    public func handleMutation(of keys: Set<EntityKey>) async {
        guard !refreshKeys.isDisjoint(with: keys) else { return }
        await refresh()
    }

    /// Calendar events have no entity mutation key. On appearance, refresh stale Google sources.
    public func refreshStaleGoogleCalendars() async {
        guard lastGoogleRefresh.map({ Date.now.timeIntervalSince($0) >= 300 }) ?? true else { return }
        await syncGoogleCalendars(force: false)
    }

    public func refreshGoogleCalendars() async {
        await syncGoogleCalendars(force: true)
    }

    private func syncGoogleCalendars(force: Bool) async {
        guard supportsGoogleCalendars, !isSyncingGoogle else { return }
        isSyncingGoogle = true
        googleSyncError = nil
        defer { isSyncingGoogle = false }
        do {
            let list = try await client.listGoogleCalendars()
            // A source enabled, disabled, renamed, recolored, reassigned or imported since the
            // last listing changes what the cached windows should show.
            let listingChanged =
                lastGoogleListing.map { $0.readSignature != list.readSignature } ?? false
            googleCalendars = list.sources
            try Task.checkCancellation()
            let result = try await client.syncGoogle(list, force: force, staleAfterMinutes: 5)
            lastGoogleRefresh = .now
            googleSyncError = result.error
            // An explicit refresh always re-reads: an empty replacement import reports no
            // upserted or deleted events but still changes the calendar.
            if force || listingChanged || result.changed { await refresh() }
            // Advance the recorded listing only after sync and any cache refresh complete so a
            // cancelled or failed sync never swallows a pending listing change.
            lastGoogleListing = list
        } catch  where error.isCancellation {
            return
        } catch {
            googleSyncError = error.userMessage
        }
    }

    private func fetch(_ key: WindowKey) async throws -> CalendarWindow {
        if let held = cache[key] { return held }
        if let running = inFlight[key] { return try await running.value }
        let client = client
        let kinds = lockedKinds.map { Array(Set($0.map(\.source))) }
        let rollTo = key.range.contains(today) ? today : nil
        let narrow = narrow
        let token = generation
        let task = Task { @MainActor in
            let response = try await client.calendarRange(
                key.range, kinds: kinds, rollForwardTo: rollTo,
                calendarsExclude: key.excludedCalendarIDs.isEmpty ? nil : key.excludedCalendarIDs,
                includeTimed: key.includeTimed, includeRecurring: key.includeRecurring)
            let read = CalendarWindow(range: key.range, response: response)
            return try await narrow?(read) ?? read
        }
        inFlight[key] = task
        defer { if token == generation { inFlight[key] = nil } }
        let read = try await task.value
        guard token == generation else { return read }
        cache[key] = read
        // Twelve windows is a year of months or several years of weeks: plenty for back-and-forth.
        if cache.count > 12,
            let far = cache.keys.filter({ $0 != key })
                .max(by: { abs($0.range.start - anchor) < abs($1.range.start - anchor) })
        {
            cache[far] = nil
        }
        return read
    }
}
