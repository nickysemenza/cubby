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

    /// Narrows a read to the records a list's filters match (an entity calendar slot).
    public typealias Narrow = @MainActor (CalendarWindow) async throws -> CalendarWindow

    public private(set) var period: CalendarViewPeriod
    public private(set) var anchor: EpochDay
    public private(set) var today: EpochDay
    /// Kinds the read is limited to (an entity calendar); nil reads every kind.
    public let lockedKinds: Set<CalendarEntryKind>?
    /// Kinds the member hid with the kind toggles; hidden kinds are still read.
    public var hiddenKinds: Set<CalendarEntryKind> = []
    public var selectedDay: EpochDay?
    public private(set) var phase: Phase = .loading
    public private(set) var window: CalendarWindow?

    private let client: CubbyClient
    private let narrow: Narrow?
    private var cache: [DayRange: CalendarWindow] = [:]
    private var inFlight: [DayRange: Task<CalendarWindow, any Error>] = [:]
    private var generation = 0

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

    public func isVisible(_ entry: CalendarEntry) -> Bool { visibleKinds.contains(entry.kind) }

    /// Dinners x/7 is shown only while meals are on show and the kinds are not locked.
    public var showsDinners: Bool { lockedKinds == nil && visibleKinds.contains(.meal) }

    /// The entities whose writes make a read stale.
    public var refreshKeys: Set<EntityKey> {
        Set((lockedKinds ?? Set(CalendarEntryKind.allCases)).map(\.entity))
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
        let wanted = range.visible
        let token = generation
        if let held = cache[wanted] {
            window = held
            phase = .ready
        } else {
            if window?.range != wanted { phase = .loading }
            do {
                let read = try await fetch(wanted)
                guard token == generation, wanted == range.visible else { return }
                window = read
                phase = .ready
            } catch  where error.isCancellation {
                return
            } catch {
                guard token == generation, wanted == range.visible else { return }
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
            if cache[neighbour] == nil { _ = try? await fetch(neighbour) }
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

    private func fetch(_ wanted: DayRange) async throws -> CalendarWindow {
        if let held = cache[wanted] { return held }
        if let running = inFlight[wanted] { return try await running.value }
        let client = client
        let kinds = lockedKinds.map { Array(Set($0.map(\.source))) }
        let rollTo = wanted.contains(today) ? today : nil
        let narrow = narrow
        let task = Task { @MainActor in
            let response = try await client.calendarRange(wanted, kinds: kinds, rollForwardTo: rollTo)
            let read = CalendarWindow(range: wanted, response: response)
            return try await narrow?(read) ?? read
        }
        inFlight[wanted] = task
        defer { inFlight[wanted] = nil }
        let read = try await task.value
        cache[wanted] = read
        // Twelve windows is a year of months or several years of weeks: plenty for back-and-forth.
        if cache.count > 12, let far = cache.keys.max(by: { abs($0.start - anchor) < abs($1.start - anchor) })
        {
            cache[far] = nil
        }
        return read
    }
}
