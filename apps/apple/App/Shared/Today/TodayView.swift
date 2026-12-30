import CubbyAppCore
import CubbyAppServices
import CubbyCalendar
import CubbyCooking
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import CubbyRecords
import SwiftUI

@MainActor @Observable
final class AuditHistoryModel {
    private(set) var entries: [AuditLogEntryOut] = []
    private(set) var cursor: String?
    private(set) var loading = false
    private(set) var error: String?
    /// Whose orders this audit log includes (`mine` or `everyone`).
    private(set) var orders = OrderScope.mine
    /// When true, narrows the log to entries at or after the member's activity watermark.
    private(set) var sinceOnly = false
    private(set) var isMarkingCaughtUp = false
    private(set) var markCaughtUpError: String?
    /// Counts scope switches, so a read begun before one never lands after it.
    private var visit = 0

    func show(_ orders: OrderScope, client: CubbyClient, sinceAt: Date?) async {
        guard orders != self.orders else { return }
        self.orders = orders
        await load(client: client, reset: true, sinceAt: sinceAt)
    }

    func setSinceOnly(_ enabled: Bool, client: CubbyClient, sinceAt: Date?) async {
        guard enabled != sinceOnly else { return }
        sinceOnly = enabled
        await load(client: client, reset: true, sinceAt: sinceAt)
    }

    func load(client: CubbyClient, reset: Bool = false, sinceAt: Date? = nil) async {
        if !reset, loading { return }
        if reset {
            visit += 1
            entries = []
            cursor = nil
            error = nil
        }
        let activeVisit = visit
        loading = true
        defer { if visit == activeVisit { loading = false } }
        let createdAtFrom = sinceOnly ? sinceAt : nil
        do {
            let page = try await client.auditHistory(
                cursor: reset ? nil : cursor, orders: orders, createdAtFrom: createdAtFrom)
            guard visit == activeVisit else { return }
            if reset {
                entries = page.entries
            } else {
                let known = Set(entries.map(\.entryKey))
                entries += page.entries.filter { !known.contains($0.entryKey) }
            }
            cursor = page.nextCursor
            error = nil
        } catch is CancellationError {
            return
        } catch {
            guard visit == activeVisit else { return }
            self.error = error.userMessage
            Diagnostics.report(error, context: "audit.history")
        }
    }

    func markCaughtUp(
        client: CubbyClient, host: String, watermark: ActivityWatermarkState = .shared
    ) async {
        guard !isMarkingCaughtUp else { return }
        isMarkingCaughtUp = true
        markCaughtUpError = nil
        defer { isMarkingCaughtUp = false }
        do {
            let seen = try await client.markActivitySeen()
            watermark.record(seenAt: seen.activitySeenAt, host: host)
            if sinceOnly {
                sinceOnly = false
                await load(client: client, reset: true, sinceAt: seen.activitySeenAt)
            }
        } catch is CancellationError {
            return
        } catch {
            markCaughtUpError = error.userMessage
            Diagnostics.report(error, context: "observability.markActivitySeen")
        }
    }
}

struct AuditHistoryView: View {
    @Environment(AppModel.self) private var appModel
    @State private var history = AuditHistoryModel()

    private var sinceAt: Date? {
        ActivityWatermarkState.shared.seenAt(for: appModel.host)
    }

    var body: some View {
        List {
            Section {
                OrderScopePicker(
                    selection: Binding(
                        get: { history.orders },
                        set: { next in
                            Task {
                                await history.show(
                                    next, client: appModel.client, sinceAt: sinceAt)
                            }
                        }))
                if let sinceAt {
                    Toggle(
                        "Since \(DatePresentation.format(sinceAt, as: .monthDayTime))",
                        isOn: Binding(
                            get: { history.sinceOnly },
                            set: { enabled in
                                Task {
                                    await history.setSinceOnly(
                                        enabled, client: appModel.client, sinceAt: sinceAt)
                                }
                            })
                    )
                    .accessibilityIdentifier("auditHistory.sinceToggle")
                }
                if let markError = history.markCaughtUpError {
                    ActionFailureNotice(title: "Couldn’t mark caught up", message: markError)
                }
            }
            if let error = history.error {
                if history.entries.isEmpty {
                    LoadFailureView(title: "Couldn’t load changes", message: error) {
                        await history.load(
                            client: appModel.client, reset: true, sinceAt: sinceAt)
                    }
                } else {
                    InlineLoadFailure(message: error, isRetrying: history.loading) {
                        await history.load(
                            client: appModel.client, reset: true, sinceAt: sinceAt)
                    }
                }
            }
            ForEach(AuditEntryFolding.fold(history.entries)) { AuditEntryRow(group: $0) }
            if history.entries.isEmpty && !history.loading && history.error == nil {
                ContentUnavailableView("No changes yet", systemImage: CubbyIcon.pending.systemName)
            }
            if history.cursor != nil {
                Button("Load more") {
                    Task { await history.load(client: appModel.client, sinceAt: sinceAt) }
                }
                .disabled(history.loading)
            }
        }
        .recordListStyle()
        .navigationTitle("Changes")
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Button(history.isMarkingCaughtUp ? "Marking…" : "Mark caught up") {
                    Task {
                        await history.markCaughtUp(
                            client: appModel.client, host: appModel.host)
                    }
                }
                .disabled(history.isMarkingCaughtUp)
                .accessibilityIdentifier("auditHistory.markCaughtUp")
            }
        }
        .task(id: appModel.host) {
            await history.load(client: appModel.client, reset: true, sinceAt: sinceAt)
        }
        .refreshable {
            await history.load(client: appModel.client, reset: true, sinceAt: sinceAt)
        }
    }
}

/// One audit event: a single entry, or a folded burst of updates to one record by one writer
/// ("3 updates · 2 fields") that expands to each update's changes.
struct AuditEntryRow: View {
    let group: AuditEntryGroup
    @Environment(AppModel.self) private var appModel

    private var entry: AuditLogEntryOut { group.lead }

    private var record: RecordSelection? {
        guard entry.action != .delete,
            let key = EntityKey(rawValue: entry.entityKind.rawValue),
            let id = entry.canonicalEntityId ?? entry.entityId
        else { return nil }
        return RecordSelection(key: key, id: id)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Group {
                if let record {
                    Button {
                        appModel.navigator.openRecord(record)
                    } label: {
                        content
                    }
                    .buttonStyle(.borderless)
                    .tint(.primary)
                } else {
                    content
                }
            }
            .accessibilityElement(children: .combine)
            if group.isFolded {
                DisclosureGroup("Show \(group.entries.count) updates") {
                    ForEach(group.entries, id: \.entryKey) { update in
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            DateDisplay(date: update.createdAt)
                                .font(.caption2).foregroundStyle(.secondary)
                            AuditChangeLines(entry: update)
                        }
                    }
                }
                .font(.caption)
            }
        }
        .recordListRowInsets()
    }

    private var content: some View {
        let key = EntityKey(rawValue: entry.entityKind.rawValue)
        let imageURL = entry.displayImage.flatMap { URL(string: $0.representations?.preferred ?? $0.url) }
        return CompactEntityRow(
            title: entry.entityName ?? entry.entityKind.rawValue.capitalized,
            imageURL: imageURL,
            symbol: key.map { EntityCatalog[$0].icon } ?? .history,
            people: PeopleMark.people(
                key: key, id: entry.entityId, title: entry.entityName ?? "", imageURL: imageURL)
        ) {
            let kind = key.map { EntityCatalog[$0].singular } ?? entry.entityKind.rawValue
            HStack(spacing: CubbyTokens.Space.xs) {
                Text(kind)
                Image(entry.source.symbol).accessibilityHidden(true)
                Text(entry.source.label).accessibilityLabel("Source: \(entry.source.label)")
            }
        } rail: {
            Text(group.foldSummary ?? entry.action.rawValue.capitalized)
            #if os(iOS)
                DateDisplay(date: entry.createdAt)
            #endif
        } supplement: {
            #if os(macOS)
                DateDisplay(date: entry.createdAt)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
            #else
                EmptyView()
            #endif
        }
        // A deleted record keeps its logo, faded: there is nothing left to open.
        .opacity(entry.action == .delete ? 0.6 : 1)
    }
}

/// An update's diff at a glance: the first two changed fields inline, the rest counted.
struct AuditChangeLines: View {
    let entry: AuditLogEntryOut

    var body: some View {
        let descriptor = EntityKey(rawValue: entry.entityKind.rawValue).map { EntityCatalog[$0] }
        let count = entry.changedFieldCount
        let effects = entry.identifierEffects
        let changes = Array(
            entry.fieldChanges(prefix: effects.isEmpty ? 2 : 3).filter {
                effects.isEmpty || $0.field != "externalIds"
            }.prefix(2))
        let omitted = count - changes.count - (effects.isEmpty ? 0 : 1)
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            ForEach(changes, id: \.field) { change in
                let field = descriptor?.field(change.field)
                AttributeLabel(
                    "\(field?.label ?? change.label): \(change.from ?? "(empty)") → \(change.to ?? "(empty)")",
                    icon: field?.icon ?? .info
                )
                .lineLimit(1)
            }
            ForEach(effects, id: \.self) { effect in
                AttributeLabel(effect, icon: descriptor?.field("externalIds")?.icon ?? .identifier)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
            }
            if omitted > 0 {
                Text("\(omitted) more \(omitted == 1 ? "field" : "fields")")
                    .foregroundStyle(.secondary)
            }
        }
        .font(.caption)
    }
}

struct TodayView: View {
    private enum SyncTrigger {
        /// Initial mount or host change.
        case initial
        /// Routine 60-second foreground pulse (only fetches when the household day rolled over).
        case pulse
        /// Returning to `.active` (coalesced with an in-flight/just-finished launch sync).
        case sceneActive
        /// Explicit user pull-to-refresh or post-creation reload.
        case explicit
    }

    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif
    @State private var today: TodayModel?
    @State private var nutrition: MealNutritionModel?
    @State private var pulse: TodayPulseModel?
    /// Whose orders This week and Arriving show, for as long as Today is open.
    @State private var orders = OrderScope.mine
    @State private var needsYou: TodayNeedsYouModel?
    @State private var trends: TodayTrendsModel?
    /// The session the dashboard models were built for.
    @State private var loadedSession: Int?
    @State private var householdDay = HouseholdDay.string(for: .now)
    @State private var creation: TodayCreation?
    @State private var activeSync: (host: String, day: String, session: Int, task: Task<Void, Never>)?
    @State private var lastSyncCompleted:
        (host: String, day: String, session: Int, at: ContinuousClock.Instant)?

    var body: some View {
        Group {
            if let today {
                TodayContent(
                    dateText: displayDate,
                    today: today, nutrition: nutrition,
                    nutritionDay: householdDay,
                    onRefresh: { await synchronizeDay(trigger: .explicit) },
                    orders: $orders,
                    pulse: pulse,
                    browseCounts: model.browseCounts,
                    needsYou: needsYou,
                    trends: trends,
                    onCreate: { creation = $0 }
                )
            } else {
                LoadingIndicator.screen(label: "Loading Today")
            }
        }
        .navigationTitle("Today")
        .sheet(item: $creation) { creation in
            EntityEditorSheet(
                key: creation.key,
                mode: .create(
                    prefill: creation == .task
                        ? ["due": .object(["start": .string(HouseholdDay.string(for: .now)), "end": .null])]
                        : [:])
            ) { _ in
                Task { await synchronizeDay(trigger: .explicit) }
            }
        }
        #if os(iOS)
            // A large "Today" title with the household date as its subtitle leads the canvas.
            .toolbarTitleDisplayMode(.large)
            .toolbar {
                if horizontalSizeClass == .compact {
                    ToolbarItem(placement: .topBarLeading) {
                        NavigationLink {
                            SettingsView()
                        } label: {
                            Image(.settings)
                        }
                        .accessibilityLabel("Settings")
                    }
                }
            }
        #endif
        .task(id: model.sessionGeneration) {
            let sessionChanged = loadedSession != model.sessionGeneration
            await synchronizeDay(trigger: sessionChanged ? .initial : .pulse)
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(60))
                } catch {
                    return
                }
                await synchronizeDay(trigger: .pulse)
            }
        }
        .onChange(of: model.navigator.section) { _, section in
            // A tab keeps this view, and any record pushed over it, while another shows; the next
            // visit starts on Mine. Pushing a record is still the same visit.
            if section != .today { orders = .mine }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task {
                    await synchronizeDay(trigger: .sceneActive)
                }
            }
        }
        // Any write the app makes may settle or add a row; a task write also moves Next up.
        // `AppModel.recordEntityMutation` already refreshes `model.browseCounts`.
        .onChange(of: model.entityMutationRevision) { _, _ in
            let tasksChanged = model.entityMutationKeys.contains(.task)
            Task {
                async let report: Void? = needsYou?.refresh()
                if tasksChanged { await today?.refreshTasks() }
                _ = await report
            }
        }
        // Reconnects refresh Needs you only while the scene is active: a backgrounded app
        // (overnight, or a Mac left open) must not wake the database on every Wi-Fi flap.
        // Returning to `.active` already refreshes through `synchronizeDay(trigger: .sceneActive)`,
        // so a reconnect missed while inactive needs no pending replay.
        .task(id: scenePhase == .active ? model.host : nil) {
            guard scenePhase == .active else { return }
            await TodayNeedsYouModel.onReconnect { await needsYou?.refresh() }
        }
        // The iPhone Work badge and the Mac sidebar read the same live alert count; quiet
        // missing facts never raise a badge.
        .onChange(of: needsYou?.badgeCount, initial: true) { _, count in
            guard model.phase == .signedIn, loadedSession == model.sessionGeneration,
                let count
            else { return }
            model.needsYouCount = count
        }
    }

    private var displayDate: String {
        DatePresentation.format(day: householdDay, as: .weekdayLongMonthDay) ?? householdDay
    }

    /// Keeps the visible day, nutrition query, and breakdown link on one household-day value.
    /// Coalesces overlapping launch triggers (`.task(id: model.sessionGeneration)` + `.onChange(of: scenePhase)`)
    /// onto one in-flight `batch~` read, and reuses `CubbyClient`'s shared 15-minute
    /// shared 15-minute `plot.catalog` cache on routine launches and activations.
    private func synchronizeDay(trigger: SyncTrigger) async {
        guard model.phase == .signedIn, !Task.isCancelled else { return }
        let sessionChanged = loadedSession != model.sessionGeneration
        if sessionChanged {
            activeSync?.task.cancel()
            activeSync = nil
            lastSyncCompleted = nil
            today = nil
            nutrition = nil
            pulse = nil
            needsYou = nil
            trends = nil
            orders = .mine
            loadedSession = model.sessionGeneration
        }
        let now = Date.now
        let currentDay = HouseholdDay.string(for: now)
        let dayChanged = currentDay != householdDay
        if dayChanged { householdDay = currentDay }

        if needsYou == nil { needsYou = TodayNeedsYouModel(client: model.client) }
        if trends == nil { trends = TodayTrendsModel(client: model.client) }
        if pulse == nil { pulse = TodayPulseModel(client: model.client, host: model.host) }
        if today == nil {
            let today = TodayModel(client: model.client)
            // A briefing command (a task's Done) can settle a Needs you row.
            today.taskCommands.reload = { [weak today, weak needsYou] in
                async let tasks: Void? = today?.refreshTasks()
                async let report: Void? = needsYou?.refresh()
                _ = await (tasks, report)
            }
            self.today = today
        }
        if nutrition == nil || dayChanged {
            nutrition = MealNutritionModel(query: .day(currentDay), client: model.client)
        }

        guard sessionChanged || dayChanged || trigger != .pulse,
            let today, let nutrition, let pulse, let needsYou, let trends
        else { return }

        let host = model.host
        let session = model.sessionGeneration
        if trigger != .explicit, !dayChanged {
            if let active = activeSync, active.host == host, active.day == currentDay,
                active.session == session
            {
                await active.task.value
                return
            }
            if trigger == .sceneActive,
                let last = lastSyncCompleted,
                last.host == host, last.day == currentDay, last.session == session,
                ContinuousClock.now - last.at < .seconds(2)
            {
                return
            }
        }

        let client = model.client
        let calendarDay = CalendarDays.householdToday(now)
        let reloadCatalog = trigger == .explicit
        let includeCounts = trigger == .explicit || model.browseCounts.needsLoad(for: host)
        let browseCounts = model.browseCounts
        activeSync?.task.cancel()
        today.prepareEvents(for: calendarDay)
        // A retry or mutation can start a newer read for one section while this batch runs.
        let tasksGeneration = today.tasks.generation
        let eventsGeneration = today.events.generation
        let nutritionGeneration = nutrition.load.generation
        let needsYouRevision = needsYou.revision
        let countsGeneration = browseCounts.generation

        let task = Task { @MainActor in
            @MainActor func isCurrent() -> Bool {
                !Task.isCancelled && model.host == host && model.sessionGeneration == session
                    && householdDay == currentDay
            }

            let includePlotCatalog: Bool
            if reloadCatalog {
                includePlotCatalog = true
            } else {
                includePlotCatalog = !(await client.hasFreshPlotCatalog())
            }
            guard isCurrent() else { return }
            async let mealsRefresh: Void = today.refreshMeals()
            // Dedicated pulse read (never batched) so quiet-hours auth keeps Neon asleep,
            // then shared with the Home Screen widget and delivery Live Activity on iOS.
            #if os(iOS)
                let pulseReadStartedAt = ContinuousClock.now
            #endif
            async let pulseOutcome: Result<HouseholdPulse, any Error> = pulse.refresh()
            do {
                try await client.loadTodayBatch(
                    day: currentDay,
                    calendarDay: calendarDay,
                    includeCounts: includeCounts,
                    includePlotCatalog: includePlotCatalog
                ) { @MainActor update in
                    guard isCurrent() else { return }
                    switch update {
                    case .tasks(let result) where today.tasks.generation == tasksGeneration:
                        today.tasks.apply(result)
                    case .events(let result) where today.events.generation == eventsGeneration:
                        today.events.apply(result)
                    case .nutrition(let result) where nutrition.load.generation == nutritionGeneration:
                        nutrition.apply(result)
                    case .needsYou(let result) where needsYou.revision == needsYouRevision:
                        needsYou.apply(result)
                    case .counts(let result) where browseCounts.generation == countsGeneration:
                        browseCounts.apply(result, host: host)
                    default:
                        break
                    }
                }
            } catch {
                return
            }

            guard isCurrent() else { return }
            let settledPulse = await pulseOutcome
            guard isCurrent() else { return }
            #if os(iOS)
                await HouseholdPulseCoordinator.shared.ingest(
                    settledPulse, now: now, readStartedAt: pulseReadStartedAt)
            #else
                _ = settledPulse
            #endif

            // `loadTodayBatch` already seeded `plotCatalogCache` when `plot.catalog` succeeded, so
            // `trends.refresh(reloadCatalog: false)` proceeds directly to `plot.query`.
            async let trendsRefresh: Void = trends.refresh(reloadCatalog: false, now: now)
            _ = await (mealsRefresh, trendsRefresh)
        }
        activeSync = (host, currentDay, session, task)
        await task.value
        if activeSync?.task == task {
            activeSync = nil
            lastSyncCompleted = (host, currentDay, session, ContinuousClock.now)
        }
    }
}

struct TodayContent: View {
    private static let todayPriorityLimit = 3

    let dateText: String
    let today: TodayModel
    let nutrition: MealNutritionModel?
    let nutritionDay: String
    let onRefresh: @Sendable () async -> Void
    @Binding var orders: OrderScope
    var pulse: TodayPulseModel?
    var browseCounts: BrowseCountsModel?
    var needsYou: TodayNeedsYouModel?
    /// The last 30 days' trend strip; nil (previews) leaves it out.
    var trends: TodayTrendsModel?
    /// Runs a Needs you row's write; nil (previews) draws those controls inert.
    /// Opens the toolbar's own editors from an empty section; nil (previews) hides those rows.
    var onCreate: ((TodayCreation) -> Void)?
    @Environment(AppModel.self) private var model
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif
    @State private var macDashboardWidth: CGFloat = 0
    @State private var selectedEvent: CalendarEntry?
    @State private var showingUpdateStatus = false

    private let pinned = EntityCatalog.pinnedSavedViews(surface: "home")
    private let browseEntities: [EntityDescriptor] = {
        var seen = Set<EntityKey>()
        return SidebarManifest.sections.flatMap(\.destinations).compactMap { dest -> EntityDescriptor? in
            guard let key = dest.entity, dest.nativeDestination != nil, seen.insert(key).inserted
            else { return nil }
            return EntityCatalog[key]
        }
    }()

    var body: some View {
        Group {
            if let message = TodayModel.failureMessage(
                tasks: today.tasks.state, meals: today.meals.state,
                nutrition: nutrition?.load.state ?? .loading,
                pulseError: pulse?.failureForOutage,
                events: today.events.state)
            {
                LoadFailureView(title: "Couldn’t load Today", message: message, retry: onRefresh)
            } else {
                #if os(macOS)
                    macDashboard
                #else
                    iOSList
                #endif
            }
        }
        .sheet(item: $selectedEvent) { entry in
            NavigationStack {
                CalendarEventDetail(entry: entry)
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Done") { selectedEvent = nil }
                        }
                    }
            }
            #if os(macOS)
                .frame(minWidth: 360, minHeight: 280)
            #endif
        }
        .navigationSubtitle(dateText)
    }

    private func openWork() {
        #if os(macOS)
            model.navigator.section = .activity
        #else
            model.navigator.push(.activityList)
        #endif
    }

    #if os(iOS)
        /// The iPhone and iPad Today: each section is a titled group on the warm canvas holding one
        /// flat sheet of hairline-parted rows. No tray wraps the sheets, so a section reads as one
        /// card under a plain heading rather than a box nested in a box.
        private var iOSList: some View {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                    if let pulse { statusLine(pulse) }
                    CalendarWeekGlance(orders: $orders)
                    if let needsYou {
                        TodayNeedsYouSection(
                            model: needsYou, maxPriorityGroups: Self.todayPriorityLimit,
                            onOpenWork: openWork)
                    }
                    eventsSection
                    TodayGroup(section: .tasks) { taskContent }
                    if let needsYou, !needsYou.showsAlertsOrStatus, needsYou.hasMissingFacts {
                        NeedsYouRows(
                            model: needsYou, style: .inline,
                            maxPriorityGroups: Self.todayPriorityLimit,
                            onOpenWork: openWork)
                    }
                    if let pulse, pulse.hasArrivals {
                        TodayGroup(
                            section: .arriving,
                            orders: pulse.hasOtherArrivals ? $orders : nil
                        ) { arrivingContent(pulse) }
                    }
                    if let pulse {
                        TodayGroup(section: .handled) { handledContent(pulse) }
                        if let update = pulse.data?.whereIsMyUpdate {
                            whereIsMyUpdateCard(update)
                        }
                    }
                    TodayGroup(section: .meals) { mealContent }
                    TodayGroup(section: .nutrition) { nutritionContent }
                    if !pinned.isEmpty {
                        TodayGroup(section: .views) { pinnedViewLinks }
                    }
                    if let trends {
                        TodayGroup(section: .trends) { TodayTrendRows(model: trends) }
                    }
                    if !browseEntities.isEmpty {
                        TodayGroup(section: .browse) { browseRecordsContent }
                    }
                    TodayGroup(section: .work) { workLinks }
                }
                .padding(.horizontal, CubbyTokens.Space.lg)
                .padding(.top, CubbyTokens.Space.sm)
                .padding(.bottom, CubbyTokens.Space.lg)
                .frame(maxWidth: horizontalSizeClass == .regular ? 760 : .infinity)
                .frame(maxWidth: .infinity)
            }
            .background(CubbyTokens.canvas)
            .refreshControl(onRefresh)
            .accessibilityIdentifier("today.sections")
        }

    #endif

    @ViewBuilder private func statusLine(_ pulse: TodayPulseModel) -> some View {
        if pulse.data != nil {
            let retained = pulse.error != nil || pulse.meta?.fromCache == true
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                let openQuestionCount = needsYou?.error == nil ? needsYou?.digest?.totalCount : nil
                if let summary = pulse.statusSummary(openQuestionCount: openQuestionCount) {
                    let dotColor: Color =
                        if retained {
                            CubbyTokens.graphiteSecondary
                        } else {
                            switch summary.tone {
                            case .ok, .unrecognized: CubbyTokens.positive
                            case .warn: CubbyTokens.warning
                            case .quiet: CubbyTokens.graphiteSecondary
                            }
                        }
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                        Circle()
                            .fill(dotColor)
                            .frame(width: 7, height: 7)
                            .accessibilityHidden(true)
                        Text(summary.text)
                            .font(.footnote)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }
                if retained, let computedAt = pulse.meta?.computedAt {
                    Text("Observed \(DatePresentation.format(computedAt, as: .monthDayTime))")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                if pulse.error != nil {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        Text("Refresh failed")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        Button("Retry") { Task { _ = await pulse.refresh() } }
                            .font(.caption.weight(.medium))
                            .buttonStyle(.borderless)
                    }
                }
            }
            .padding(.horizontal, CubbyTokens.Space.xs)
            .accessibilityIdentifier("today.statusLine")
        } else if pulse.isQuietNightWithoutData {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                Circle()
                    .fill(CubbyTokens.graphiteSecondary)
                    .frame(width: 7, height: 7)
                    .accessibilityHidden(true)
                Text("Quiet hours · Cubby catches up at \(pulse.quietHoursWakeText)")
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
            .padding(.horizontal, CubbyTokens.Space.xs)
            .accessibilityIdentifier("today.statusLine")
        } else if pulse.error != nil {
            HStack(spacing: CubbyTokens.Space.sm) {
                Circle()
                    .fill(CubbyTokens.graphiteSecondary)
                    .frame(width: 7, height: 7)
                    .accessibilityHidden(true)
                Text("Household status unavailable")
                    .font(.footnote)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                Button("Retry") { Task { _ = await pulse.refresh() } }
                    .font(.caption.weight(.medium))
                    .buttonStyle(.borderless)
            }
            .padding(.horizontal, CubbyTokens.Space.xs)
            .accessibilityIdentifier("today.statusLine")
        }
    }

    @ViewBuilder private func arrivingContent(_ pulse: TodayPulseModel) -> some View {
        let visible = pulse.arriving(for: orders)
        if visible.isEmpty {
            emptyStateText(
                "No packages of yours arriving. Switch to Everyone to see the household’s.")
        } else {
            ForEach(visible, id: \.shipmentShortcode) { item in
                NavigationLink(value: Route.entityDetail(.shipment, id: item.shipmentShortcode)) {
                    arrivalRow(item)
                }
                .navigationLinkIndicatorVisibility(.hidden)
                .todayRowStyle()
            }
        }
        NavigationLink(value: Route.entityList(.shipment)) {
            TodayLinkLabel(title: "All shipments", symbol: .shipment)
        }
        .todayRowStyle()
        .accessibilityIdentifier("today.arriving.all")
    }

    private func arrivalRow(_ item: HouseholdPulseDataArrivingItem) -> some View {
        let tone: StatusPill.Tone =
            switch TodayPulseModel.arrivalStatusTone(for: item) {
            case .live, .done: .positive
            case .warn: .warning
            case .neutral: .neutral
            }
        let etaText: String? =
            if item.convergence.delivered {
                nil
            } else if let etaWindow = item.etaWindow, !etaWindow.isEmpty {
                "ETA \(etaWindow)"
            } else if let etaDate = item.etaDate,
                let formatted = DatePresentation.format(day: etaDate, as: .weekdayMonthDay)
            {
                "ETA \(formatted)"
            } else {
                nil
            }
        let subtitleParts = [item.carrier, etaText].compactMap { $0 }.filter { !$0.isEmpty }
        let evidence = [
            item.convergence.hasEmail ? "Email" : nil,
            item.convergence.hasShop ? "Shop" : nil,
            item.convergence.hasCharge ? "Charge" : nil,
        ].compactMap { $0 }
        return HStack(alignment: .top, spacing: CubbyTokens.Space.sm) {
            Image(.shipment)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
                .cubbyIconSlot()
                .padding(.top, CubbyTokens.Space.xs)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(item.itemSummary ?? item.vendorName)
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(CubbyTokens.foreground)
                    .lineLimit(2)
                if item.itemSummary != nil {
                    Text(item.vendorName)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                }
                HStack(spacing: CubbyTokens.Space.xs) {
                    StatusPill(text: TodayPulseModel.arrivalStatusLabel(for: item), tone: tone)
                    if !subtitleParts.isEmpty {
                        Text(subtitleParts.joined(separator: " · "))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                if !evidence.isEmpty {
                    Text(evidence.joined(separator: " · "))
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
            }
            Spacer(minLength: CubbyTokens.Space.xs)
            Image(.chevronRight)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .todayRowFrame()
        .accessibilityElement(children: .combine)
    }

    /// Single outcome digest on Today: what Cubby handled this week, member watermark
    /// ("since you last looked"), Mark caught up, and the link to Work › Changes.
    @ViewBuilder private func handledContent(_ pulse: TodayPulseModel) -> some View {
        if pulse.isLoading && pulse.pulse == nil {
            loadingRow("Loading what Cubby handled")
        } else if pulse.data == nil {
            emptyStateText("Not available right now.")
        } else if pulse.handledItems.isEmpty {
            emptyStateText("Nothing handled this week.")
        } else {
            ForEach(pulse.handledItems, id: \.key) { item in
                let sinceCount = pulse.sinceLastSeenCount(for: item)
                let row = HStack(spacing: CubbyTokens.Space.sm) {
                    Text(TodayPulseModel.receiptText(verbLabel: item.verbLabel, count: item.count))
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.foreground)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    if sinceCount > 0 {
                        Text("\(ValueFormat.count(sinceCount)) since you last looked")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CubbyTokens.interaction)
                    }
                    if TodayPulseModel.digestDestination(for: item.key) != nil {
                        Image(.chevronRight)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.tertiary)
                            .accessibilityHidden(true)
                    }
                }
                .todayRowFrame()
                .accessibilityElement(children: .combine)

                if let entity = TodayPulseModel.digestDestination(for: item.key) {
                    NavigationLink(value: Route.entityList(entity)) { row }
                        .todayRowStyle()
                } else {
                    row
                }
            }
        }
        if pulse.freshHandledCount > 0 {
            Button {
                Task { await pulse.markCaughtUp() }
            } label: {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Label(
                        pulse.isMarkingCaughtUp ? "Marking…" : "Mark caught up",
                        icon: .approve
                    )
                    .foregroundStyle(CubbyTokens.interaction)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Text("\(ValueFormat.count(pulse.freshHandledCount)) new")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                .todayRowFrame()
            }
            .todayRowStyle()
            .disabled(pulse.isMarkingCaughtUp)
            .accessibilityIdentifier("today.handled.markCaughtUp")
        }
        NavigationLink(value: Route.auditHistory) {
            TodayLinkLabel(title: "All changes", symbol: .pending)
        }
        .todayRowStyle()
        .accessibilityIdentifier("today.handled.allChanges")
        if let markError = pulse.markCaughtUpError {
            ActionFailureNotice(title: "Couldn’t mark caught up", message: markError)
        }
        if let error = pulse.error {
            InlineLoadFailure(message: error) { _ = await pulse.refresh() }
        }
    }

    private func whereIsMyUpdateCard(_ update: HouseholdPulseDataWhereIsMyUpdate) -> some View {
        DisclosureGroup("Where is my update?", isExpanded: $showingUpdateStatus) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                if let photoRun = update.photoRun {
                    NavigationLink(value: Route.entityDetail(.run, id: photoRun.shortcode)) {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                            HStack {
                                Label("Photos", icon: .run)
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                Spacer(minLength: CubbyTokens.Space.xs)
                                Text(DatePresentation.relativeInstant(photoRun.updatedAt, compact: true))
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            Text("\(photoRun.label) · \(photoRun.stateSummary)")
                                .font(.subheadline)
                                .foregroundStyle(CubbyTokens.foreground)
                            Text("Next: \(photoRun.nextActor)")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .todayRowStyle()
                } else {
                    LabeledContent("Photos", value: "No photo import yet")
                        .font(.subheadline)
                }
                Divider()
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Label("Calendar", icon: .calendar)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.secondary)
                    Text(update.calendarFeed.statusLabel)
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.foreground)
                }
            }
            .padding(.top, CubbyTokens.Space.xs)
        }
        .font(.subheadline.weight(.medium))
        .padding(.horizontal, CubbyTokens.Space.md)
        .padding(.vertical, CubbyTokens.Space.sm)
        .background(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .fill(CubbyTokens.surface)
        )
        .overlay(
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
        )
        .accessibilityIdentifier("today.whereIsMyUpdate")
    }

    @ViewBuilder private var taskContent: some View {
        switch today.tasks.state {
        case .loading: loadingRow("Loading tasks")
        case .failed: EmptyView()
        case .loaded(let briefing):
            let presentation = TodayBriefingPresentation(briefing)
            ReportBlocksView(report: ReportPresentation(presentation.tasks), model: today.taskCommands)
            ForEach(presentation.moreReady, id: \.self) { footer in
                NavigationLink(value: Route.entityList(.task)) {
                    TodayLinkLabel(title: footer, symbol: .more)
                }
                .todayRowStyle()
            }
            if presentation.hasNoTasks { createRow(.task) }
        }
        RetainedLoadFailure(load: today.tasks) { await today.refreshTasks() }
        if let failure = today.taskCommands.actionError {
            ActionFailureNotice(title: "Couldn’t update task", message: failure)
        }
    }

    /// The full Work screen and the web Problems handoff.
    @ViewBuilder private var workLinks: some View {
        #if os(macOS)
            Button {
                model.navigator.section = .activity
            } label: {
                TodayLinkLabel(title: "All work", symbol: AppSection.activity.symbol)
            }
            .todayRowStyle()
            .accessibilityIdentifier("today.work.all")
        #else
            NavigationLink(value: Route.activityList) {
                TodayLinkLabel(title: "All work", symbol: AppSection.activity.symbol)
            }
            .todayRowStyle()
            .accessibilityIdentifier("today.work.all")
        #endif
        problemsLink
    }

    @ViewBuilder
    private var eventsSection: some View {
        switch today.events.state {
        case .loading:
            eventGroup { loadingRow("Loading calendar") }
        case .failed:
            eventGroup { eventFailure }
        case .loaded(let entries):
            let failed = today.events.failure != nil
            if !entries.isEmpty || failed {
                TimelineView(.periodic(from: .now, by: 60)) { context in
                    let schedule = TodaySchedule(entries: entries, now: context.date)
                    if !schedule.isEmpty || failed {
                        eventGroup {
                            ForEach(schedule.ongoing) { eventButton($0, ongoing: true) }
                            ForEach(schedule.upcoming) { eventButton($0) }
                            if !schedule.allDay.isEmpty {
                                Text("All day")
                                    .font(.footnote.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                    .accessibilityAddTraits(.isHeader)
                                ForEach(schedule.allDay) { eventButton($0, compact: true) }
                            }
                            eventFailure
                        }
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func eventGroup(@ViewBuilder content: () -> some View) -> some View {
        #if os(macOS)
            MacTodayGroup(title: "Calendar", content: content)
        #else
            TodayGroup(section: .events, content: content)
        #endif
    }

    private func eventButton(_ entry: CalendarEntry, compact: Bool = false, ongoing: Bool = false)
        -> some View
    {
        Button {
            selectedEvent = entry
        } label: {
            CalendarEventRow(entry: entry, compact: compact, ongoing: ongoing)
        }
        .todayRowStyle()
    }

    private var eventFailure: some View {
        RetainedLoadFailure(load: today.events) { await today.refreshEvents() }
    }

    @ViewBuilder private var mealContent: some View {
        switch today.meals.state {
        case .loading: loadingRow("Loading meals")
        case .failed: EmptyView()
        case .loaded(let rows):
            if rows.isEmpty {
                emptyStateText("No meals planned")
                createRow(.meal)
            }
            ForEach(rows) { meal in
                NavigationLink(value: Route.entityDetail(.meal, id: meal.id)) { mealRow(meal) }
                    .navigationLinkIndicatorVisibility(.hidden)
                    .todayRowStyle()
                    .recordListRowInsets()
            }
        }
        RetainedLoadFailure(load: today.meals) { await today.refreshMeals() }
    }

    @ViewBuilder private var nutritionContent: some View {
        switch nutrition?.load.state ?? .loading {
        case .loading: loadingRow("Loading nutrition")
        case .failed: EmptyView()
        case .loaded(let summary):
            DayNutrition(summary: summary)
            NavigationLink(value: Route.nutrition(day: nutritionDay)) {
                TodayLinkLabel(title: "Food breakdown", symbol: .breakdown)
            }
            .todayRowStyle()
        }
        if let nutrition {
            RetainedLoadFailure(load: nutrition.load) { await nutrition.refresh() }
        }
    }

    @ViewBuilder private var browseRecordsContent: some View {
        ForEach(browseEntities, id: \.key) { descriptor in
            HStack(spacing: CubbyTokens.Space.sm) {
                NavigationLink(value: Route.entityList(descriptor.key)) {
                    TodayLinkLabel(
                        title: descriptor.plural,
                        symbol: descriptor.icon,
                        count: browseCounts?.count(for: descriptor.key))
                }
                .todayRowStyle()
                if let onCreate, descriptor.key.nativeActions.contains(.create) {
                    Button {
                        onCreate(TodayCreation(key: descriptor.key))
                    } label: {
                        Image(.add)
                            .foregroundStyle(.secondary)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("New \(descriptor.singular)")
                    .accessibilityIdentifier("today.browse.create.\(descriptor.key.rawValue)")
                }
            }
        }
    }

    private var problemsLink: some View {
        OpenOnWebButton(
            target: .route(path: "/system/pipelines")
        ) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Label("Open stuck work on web", icon: .openInBrowser)
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                Image(.open).foregroundStyle(.secondary)
            }
            .todayRowFrame()
        }
        // Same plain row as its Work neighbours; on Mac the default is a grey push button.
        .todayRowStyle()
    }

    /// Home-pinned saved views from the manifest (`pin.surface == "home"`), one link per view into
    /// its entity's generic list with the view's filters, sort and list view applied.
    @ViewBuilder private var pinnedViewLinks: some View {
        ForEach(pinned) { item in
            VStack(alignment: .leading, spacing: 0) {
                pinnedViewLink(item.entity, id: item.savedView.id, title: item.savedView.label)
                    .todayRowStyle()
                    .accessibilityLabel("\(item.savedView.label), \(EntityCatalog[item.entity].plural)")
                    .accessibilityIdentifier("today.pinned.\(item.id)")

                ForEach(item.savedView.pin?.links ?? [], id: \.self) { link in
                    let descriptor = EntityCatalog[link.entity]
                    if let view = descriptor.presentation.savedViews.first(where: { $0.id == link.view }) {
                        NavigationLink(value: Route.entityList(link.entity, savedView: view.id)) {
                            TodayLinkLabel(title: link.label, symbol: descriptor.icon)
                        }
                        .todayRowStyle()
                        .accessibilityLabel(view.label)
                        .accessibilityIdentifier("today.pinned.\(link.entity.rawValue)/\(view.id)")
                        .padding(.leading, CubbyTokens.Space.lg)
                    }
                }
            }
        }
    }

    @ViewBuilder private func pinnedViewLink(_ entity: EntityKey, id: String, title: String) -> some View {
        #if os(iOS)
            if entity == .inventory, id == "wardrobe" {
                Button {
                    model.navigator.open(.wardrobe)
                } label: {
                    TodayLinkLabel(title: title, symbol: EntityCatalog[entity].icon)
                }
            } else {
                pinnedListLink(entity, id: id, title: title)
            }
        #else
            pinnedListLink(entity, id: id, title: title)
        #endif
    }

    private func pinnedListLink(_ entity: EntityKey, id: String, title: String) -> some View {
        NavigationLink(value: Route.entityList(entity, savedView: id)) {
            TodayLinkLabel(title: title, symbol: EntityCatalog[entity].icon)
        }
    }

    #if os(macOS)
        /// Two columns of native grouped rows: links read as navigation rows with a trailing
        /// chevron, not push buttons, and section titles are plain headers.
        private var macDashboard: some View {
            ScrollView {
                Group {
                    if macDashboardWidth < 760 {
                        VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                            macLeftColumn
                            macRightColumn
                        }
                    } else {
                        HStack(alignment: .top, spacing: CubbyTokens.Space.xl) {
                            macLeftColumn.frame(maxWidth: .infinity, alignment: .topLeading)
                            macRightColumn.frame(maxWidth: .infinity, alignment: .topLeading)
                        }
                    }
                }
                .frame(maxWidth: 1080, alignment: .leading)
                .onGeometryChange(for: CGFloat.self) {
                    $0.size.width
                } action: {
                    macDashboardWidth = $0
                }
                .frame(maxWidth: .infinity, alignment: .top)
                .padding(CubbyTokens.Space.xl)
            }
            .scrollBounceBehavior(.basedOnSize)
            .background(CubbyTokens.canvas)
            .refreshControl(onRefresh)
            .accessibilityIdentifier("today.sections")
        }

        private var macLeftColumn: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                if let pulse { statusLine(pulse) }
                if let needsYou, needsYou.showsAlertsOrStatus {
                    MacTodayGroup(title: TodaySection.needsYou.rawValue) {
                        NeedsYouRows(
                            model: needsYou,
                            maxPriorityGroups: Self.todayPriorityLimit,
                            onOpenWork: openWork)
                    }
                }
                eventsSection
                MacTodayGroup(title: TodaySection.tasks.rawValue, detail: taskStats) { taskContent }
                if let needsYou, !needsYou.showsAlertsOrStatus, needsYou.hasMissingFacts {
                    MacTodayGroup(title: TodaySection.needsYou.rawValue) {
                        NeedsYouRows(
                            model: needsYou,
                            maxPriorityGroups: Self.todayPriorityLimit,
                            onOpenWork: openWork)
                    }
                }
                if let pulse, pulse.hasArrivals {
                    MacTodayGroup(
                        title: TodaySection.arriving.rawValue,
                        orders: pulse.hasOtherArrivals ? $orders : nil
                    ) { arrivingContent(pulse) }
                }
                MacTodayGroup(title: TodaySection.work.rawValue) { workLinks }
                if !browseEntities.isEmpty {
                    MacTodayGroup(title: TodaySection.browse.rawValue) { browseRecordsContent }
                }
            }
        }

        private var macRightColumn: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                if let pulse {
                    MacTodayGroup(title: TodaySection.handled.rawValue) { handledContent(pulse) }
                    if let update = pulse.data?.whereIsMyUpdate {
                        whereIsMyUpdateCard(update)
                    }
                }
                if !pinned.isEmpty {
                    MacTodayGroup(title: TodaySection.views.rawValue) { pinnedViewLinks }
                }
                MacTodayGroup(title: TodaySection.meals.rawValue) { mealContent }
                MacTodayGroup(title: TodaySection.nutrition.rawValue) { nutritionContent }
                if let trends {
                    MacTodayGroup(title: TodaySection.trends.title) { TodayTrendRows(model: trends) }
                }
            }
        }

        /// The briefing's Overdue and Due this week figures beside the Next up header.
        private var taskStats: [ReportPresentation.Figure] {
            guard let briefing = today.tasks.value else { return [] }
            return TodayBriefingPresentation(briefing).statFigures
        }
    #endif

    /// Matches the shared record row's `touchTarget` minHeight so a section's
    /// loading placeholder doesn't collapse to a single text line and then jump taller once its
    /// first real row replaces it.
    private func loadingRow(_ label: String) -> some View {
        LoadingIndicator(label: label)
            .frame(minHeight: CubbyTokens.touchTarget, alignment: .leading)
    }

    private func mealRow(_ meal: EntityRow) -> some View {
        let descriptor = EntityCatalog[.meal]
        var supplied: Set<String> = ["date"]
        if let rows = today.meals.value {
            let rails = rows.flatMap { EntityRowPresentation.rail(descriptor: descriptor, row: $0) }
            if rails.allSatisfy({ $0.value == nil && $0.sub == nil }) {
                supplied.formUnion(rails.map(\.id))
            }
        }
        return EntityRowView(
            key: .meal, row: meal, columns: ["mealType", "recipeNames"], contextFields: supplied)
    }

    /// The one empty-section style, matching loading and inline-failure rows (callout, secondary).
    private func emptyStateText(_ text: String) -> some View {
        Text(text).font(.callout).foregroundStyle(.secondary)
    }

    /// An empty section's next step, through the toolbar's own editor.
    @ViewBuilder private func createRow(_ creation: TodayCreation) -> some View {
        if let onCreate {
            Button {
                onCreate(creation)
            } label: {
                Label(
                    creation == .task ? "New task" : "Log a meal",
                    icon: creation == .task ? .add : .meal
                )
                .todayRowFrame()
            }
            .buttonStyle(.borderless)
            .accessibilityIdentifier("today.create.\(creation.rawValue)")
        }
    }
}

/// A Today navigation row: glyph and title, then an optional count, then the trailing chevron a
/// navigation row draws (Today's rows sit in flat sheets, not a List, on every platform).
private struct TodayLinkLabel: View {
    let title: String
    let symbol: CubbyIcon
    var count: Int?

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Label(title, icon: symbol)
                .foregroundStyle(CubbyTokens.foreground)
            Spacer(minLength: CubbyTokens.Space.sm)
            if let count {
                Text(ValueFormat.count(Double(count)))
                    .font(.callout.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            Image(.chevronRight)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.tertiary)
                .accessibilityHidden(true)
        }
        .todayRowFrame()
        .accessibilityElement(children: .combine)
    }
}

extension View {
    /// A navigation row's hit area and height: the whole row, 44 points on iPhone, compact on Mac.
    fileprivate func todayRowFrame() -> some View {
        #if os(macOS)
            frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
                .contentShape(Rectangle())
        #else
            frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
                .contentShape(Rectangle())
        #endif
    }

    /// Today's rows sit in a scroll view rather than a List, where a NavigationLink or Button
    /// would draw as a tinted (Mac: bordered push) button; plain style keeps it a row.
    fileprivate func todayRowStyle() -> some View {
        buttonStyle(.plain)
    }
}

#if os(iOS)
    /// One iPhone and iPad Today section: a plain heading over a single zero-padding sheet whose
    /// rows part on hairlines, sitting directly on the canvas (no tray around the sheet).
    private struct TodayGroup<Content: View>: View {
        let section: TodaySection
        /// Set where the section shows someone's orders, for the Mine and Everyone switch.
        var orders: Binding<OrderScope>?
        @ViewBuilder let content: Content

        var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                CubbySectionHeader(section.title) {
                    if let orders { OrderScopePicker(selection: orders) }
                }
                .padding(.horizontal, CubbyTokens.Space.xs)
                SheetCard(padding: 0, spacing: 0) {
                    Group(subviews: content) { rows in
                        let firstID = rows.first?.id
                        ForEach(rows) { row in
                            if row.id != firstID { SheetCardDivider() }
                            row
                                .padding(.horizontal, CubbyTokens.Space.md)
                                .padding(.vertical, CubbyTokens.Space.xs)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }
        }
    }
#endif

#if os(macOS)
    /// One Mac Today section: a plain system header (with optional quiet detail) over grouped rows
    /// separated by hairlines, on the content surface a grouped Form uses.
    private struct MacTodayGroup<Content: View>: View {
        let title: String
        var detail: [ReportPresentation.Figure] = []
        /// Set where the section shows someone's orders, for the Mine and Everyone switch.
        var orders: Binding<OrderScope>?
        @ViewBuilder let content: Content

        var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(title).font(.headline)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    ForEach(detail) { figure in
                        AttributeLabel("\(figure.label) \(figure.text)", icon: figure.icon)
                            .font(.subheadline.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    if let orders { OrderScopePicker(selection: orders) }
                }
                VStack(alignment: .leading, spacing: 0) {
                    Group(subviews: content) { rows in
                        let firstID = rows.first?.id
                        ForEach(rows) { row in
                            if row.id != firstID { Divider() }
                            row.padding(.vertical, CubbyTokens.Space.xs)
                        }
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.xs)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                        .fill(CubbyTokens.surface)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                        .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                )
            }
        }
    }
#endif
