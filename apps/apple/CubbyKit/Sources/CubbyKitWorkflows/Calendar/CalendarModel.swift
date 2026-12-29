import CubbyAPI
import CubbyKitCore
import Foundation
import Observation

/// The calendar screen's state: the period and anchor, which kinds show, the selected day, and
/// one cached read per window. It reads the window on show, prefetches the period before and after
/// so stepping is instant, and drops its cache when a write touches a kind it reads. Cards are
/// worded for the household day they were read on, so a new day re-reads what is held behind it.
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
    /// Whose purchases, expenses and shipments a read includes. Opens on the member's own and
    /// lasts as long as the screen: nothing stores it.
    public var orders: OrderScope {
        didSet {
            guard orders != oldValue, supportsOrderScope else { return }
            // The other scope's records leave the screen now, not once this one's are read.
            let key = windowKey
            window = cache[key]?.window
            shownKey = window == nil ? nil : key
            phase = window == nil ? .loading : .ready
        }
    }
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

    /// A calendar locked to a list's kinds shows whatever that list's filters match, so it has no
    /// scope of its own.
    public var supportsOrderScope: Bool { lockedKinds == nil && narrow == nil }

    public var supportsGoogleCalendars: Bool { lockedKinds?.contains(.event) ?? true }

    public struct WindowKey: Hashable, Sendable {
        let range: DayRange
        let excludedCalendarIDs: [String]
        let includeTimed: Bool
        let includeRecurring: Bool
        let orders: OrderScope

        func withRange(_ range: DayRange) -> Self {
            Self(
                range: range, excludedCalendarIDs: excludedCalendarIDs, includeTimed: includeTimed,
                includeRecurring: includeRecurring, orders: orders)
        }
    }

    public var windowKey: WindowKey {
        WindowKey(
            range: range.visible, excludedCalendarIDs: hiddenCalendarIDs.sorted(),
            includeTimed: showTimed, includeRecurring: !hideRecurring,
            orders: supportsOrderScope ? orders : .everyone)
    }

    public var selectedDay: EpochDay?
    public private(set) var phase: Phase = .loading
    public private(set) var window: CalendarWindow?
    /// What `window` was read for, so a failed read never leaves another scope's or period's
    /// records standing in for it.
    private var shownKey: WindowKey?

    private let client: CubbyClient
    private let narrow: Narrow?
    /// A read window and the household day the server worded it for.
    private struct Held {
        let window: CalendarWindow
        let readOn: EpochDay
    }
    private let householdDay: () -> EpochDay
    private var cache: [WindowKey: Held] = [:]
    private var inFlight: [WindowKey: Task<CalendarWindow, any Error>] = [:]
    private var generation = 0
    private var lastGoogleRefresh: Date?
    private var lastGoogleListing: GoogleCalendarList?

    public init(
        client: CubbyClient, period: CalendarViewPeriod = .month, anchor: EpochDay? = nil,
        lockedKinds: Set<CalendarEntryKind>? = nil, narrow: Narrow? = nil,
        orders: OrderScope = .mine,
        householdDay: @escaping () -> EpochDay = { CalendarDays.householdToday() }
    ) {
        let today = householdDay()
        self.client = client
        self.householdDay = householdDay
        self.period = period
        self.today = today
        self.anchor = anchor ?? today
        self.lockedKinds = lockedKinds
        self.narrow = narrow
        self.orders = orders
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
        let day = householdDay()
        if day != today { cancelReads() }
        today = day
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
    /// glance (Today's week strip) never steps. A window held from another household day shows at
    /// once and stays if its new read fails.
    public func load(prefetchingNeighbours: Bool = true) async {
        let wanted = windowKey
        let token = generation
        let held = cache[wanted]
        if let held {
            window = held.window
            shownKey = wanted
            phase = .ready
        } else {
            phase = .loading
        }
        if held?.readOn != today {
            do {
                let read = try await fetch(wanted)
                guard token == generation, wanted == windowKey else { return }
                window = read
                shownKey = wanted
                phase = .ready
            } catch  where error.isCancellation {
                return
            } catch {
                guard token == generation, wanted == windowKey else { return }
                if held == nil {
                    if shownKey != wanted { window = nil }
                    phase = .failed(error.userMessage)
                }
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
            _ = try? await fetch(wanted.withRange(neighbour))
        }
    }

    /// Drops every cached window and reads the current one again behind what is shown.
    public func refresh(prefetchingNeighbours: Bool = true) async {
        cancelReads()
        cache = [:]
        followToday()
        await load(prefetchingNeighbours: prefetchingNeighbours)
    }

    /// Moves to the household's current day and re-reads what was read on another one. The screen
    /// calls it at household midnight and on resume; a read that failed at midnight is still dated
    /// the day before, so the next resume tries again.
    public func refreshForHouseholdDay(prefetchingNeighbours: Bool = true) async {
        if householdDay() != today {
            cancelReads()
            followToday()
        }
        await load(prefetchingNeighbours: prefetchingNeighbours)
    }

    private func cancelReads() {
        generation += 1
        inFlight.values.forEach { $0.cancel() }
        inFlight = [:]
    }

    /// A calendar showing today's period keeps showing it when the day changes.
    private func followToday() {
        let day = householdDay()
        if anchor == today { anchor = day }
        today = day
    }

    /// A write elsewhere: re-read when it touched a kind this calendar shows.
    public func handleMutation(of keys: Set<EntityKey>, prefetchingNeighbours: Bool = true) async {
        guard !refreshKeys.isDisjoint(with: keys) else { return }
        await refresh(prefetchingNeighbours: prefetchingNeighbours)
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
        let readOn = today
        if let held = cache[key], held.readOn == readOn { return held.window }
        if let running = inFlight[key] { return try await running.value }
        let client = client
        let kinds = lockedKinds.map { Array(Set($0.map(\.source))) }
        let rollTo = key.range.contains(readOn) ? readOn : nil
        let narrow = narrow
        let token = generation
        let task = Task { @MainActor in
            let response = try await client.calendarRange(
                key.range, kinds: kinds, rollForwardTo: rollTo,
                calendarsExclude: key.excludedCalendarIDs.isEmpty ? nil : key.excludedCalendarIDs,
                includeTimed: key.includeTimed, includeRecurring: key.includeRecurring,
                orders: key.orders)
            let read = CalendarWindow(range: key.range, response: response)
            return try await narrow?(read) ?? read
        }
        inFlight[key] = task
        defer { if token == generation { inFlight[key] = nil } }
        let read = try await task.value
        guard token == generation else { return read }
        cache[key] = Held(window: read, readOn: readOn)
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
