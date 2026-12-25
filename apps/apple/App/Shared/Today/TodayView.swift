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
final class WorkHighlightsModel {
    private(set) var entries: [AuditLogEntryOut] = []
    private(set) var error: String?
    /// Whose changes `entries` are.
    private(set) var orders = OrderScope.mine
    /// Counts scope switches, so a read begun before one never lands after it.
    private(set) var visit = 0

    init(entries: [AuditLogEntryOut] = [], error: String? = nil) {
        self.entries = entries
        self.error = error
    }

    func apply(_ result: Result<AuditLogListOut, any Error>, visit: Int) {
        guard visit == self.visit else { return }
        switch result {
        case .success(let page):
            entries = page.entries
            error = nil
        case .failure(let error):
            guard !error.isCancellation else { return }
            self.error = error.userMessage
            Diagnostics.report(error, context: "work.highlights")
        }
    }

    /// Drops the other scope's changes at once, then reads this one's.
    func show(_ orders: OrderScope, client: CubbyClient) {
        guard orders != self.orders else { return }
        self.orders = orders
        visit += 1
        entries = []
        error = nil
        let visit = visit
        Task {
            do {
                apply(.success(try await client.auditHistory(limit: 6, orders: orders)), visit: visit)
            } catch {
                apply(.failure(error), visit: visit)
            }
        }
    }
}

@MainActor @Observable
final class AuditHistoryModel {
    private(set) var entries: [AuditLogEntryOut] = []
    private(set) var cursor: String?
    private(set) var loading = false
    private(set) var error: String?

    func load(client: CubbyClient, reset: Bool = false) async {
        guard !loading else { return }
        loading = true
        defer { loading = false }
        do {
            let page = try await client.auditHistory(cursor: reset ? nil : cursor)
            if reset {
                entries = page.entries
            } else {
                let known = Set(entries.map(\.entryKey))
                entries += page.entries.filter { !known.contains($0.entryKey) }
            }
            cursor = page.nextCursor
            error = nil
        } catch {
            self.error = error.userMessage
            Diagnostics.report(error, context: "audit.history")
        }
    }
}

struct AuditHistoryView: View {
    @Environment(AppModel.self) private var appModel
    @State private var history = AuditHistoryModel()

    var body: some View {
        List {
            if let error = history.error {
                if history.entries.isEmpty {
                    LoadFailureView(title: "Couldn’t load changes", message: error) {
                        await history.load(client: appModel.client, reset: true)
                    }
                } else {
                    InlineLoadFailure(message: error, isRetrying: history.loading) {
                        await history.load(client: appModel.client, reset: true)
                    }
                }
            }
            ForEach(AuditEntryFolding.fold(history.entries)) { AuditEntryRow(group: $0) }
            if history.entries.isEmpty && !history.loading && history.error == nil {
                ContentUnavailableView("No changes yet", systemImage: CubbyIcon.pending.systemName)
            }
            if history.cursor != nil {
                Button("Load more") { Task { await history.load(client: appModel.client) } }
                    .disabled(history.loading)
            }
        }
        .recordListStyle()
        .navigationTitle("Changes")
        .task(id: appModel.host) { await history.load(client: appModel.client, reset: true) }
        .refreshable { await history.load(client: appModel.client, reset: true) }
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
                        VStack(alignment: .leading, spacing: 2) {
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
        return CompactEntityRow(
            title: entry.entityName ?? entry.entityKind.rawValue.capitalized,
            imageURL: entry.displayImage.flatMap { URL(string: $0.representations?.preferred ?? $0.url) },
            symbol: key.map { EntityCatalog[$0].icon } ?? .history,
            people: PeopleMark.people(key: key, title: entry.entityName ?? "")
        ) {
            let kind = key.map { EntityCatalog[$0].singular } ?? entry.entityKind.rawValue
            if let writer = entry.writerText {
                Text("\(kind) · \(writer)")
            } else {
                Text(kind)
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
        VStack(alignment: .leading, spacing: 2) {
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
    @State private var today: TodayModel?
    @State private var nutrition: MealNutritionModel?
    @State private var highlights = WorkHighlightsModel()
    /// Whose orders This week and Recent changes show, for as long as Today is open.
    @State private var orders = OrderScope.mine
    @State private var needsYou: TodayNeedsYouModel?
    @State private var trends: TodayTrendsModel?
    /// The host `today`, `nutrition`, `needsYou` and `trends` were built for.
    @State private var loadedHost: String?
    @State private var householdDay = HouseholdDay.string(for: .now)
    @State private var creation: TodayCreation?
    @State private var activeSync: (host: String, day: String, task: Task<Void, Never>)?
    @State private var lastSyncCompleted: (host: String, day: String, at: ContinuousClock.Instant)?

    var body: some View {
        Group {
            if let today {
                TodayContent(
                    dateText: displayDate,
                    today: today, nutrition: nutrition,
                    nutritionDay: householdDay,
                    onRefresh: { await synchronizeDay(trigger: .explicit) },
                    orders: $orders,
                    highlights: highlights,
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
        .toolbar {
            ToolbarItem(placement: .primaryAction) {
                Menu {
                    Button("New task", systemImage: CubbyIcon.task.systemName) { creation = .task }
                    Button("Log meal", systemImage: CubbyIcon.food.systemName) { creation = .meal }
                    #if os(macOS)
                        Button("Camera", systemImage: CubbyIcon.camera.systemName) {
                            model.navigator.section = .capture
                        }
                    #endif
                    let more = TodayCreation.additionalCreatable
                    if !more.isEmpty {
                        Divider()
                        Menu("New record", systemImage: CubbyIcon.add.systemName) {
                            ForEach(more, id: \.key) { descriptor in
                                Button(descriptor.singular, systemImage: descriptor.icon.systemName) {
                                    creation = TodayCreation(key: descriptor.key)
                                }
                            }
                        }
                    }
                } label: {
                    Image(.add)
                }
                .accessibilityLabel("Add")
                .accessibilityIdentifier("today.add")
            }
        }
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
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink {
                        SettingsView()
                    } label: {
                        Image(.settings)
                    }
                    .accessibilityLabel("Settings")
                }
            }
        #endif
        .task(id: model.host) {
            // A tab switch re-runs this task with the same host: keep what is on screen and
            // refresh it only if the minute pulse would have. A new host starts clean.
            let hostChanged = loadedHost != model.host
            if hostChanged {
                activeSync?.task.cancel()
                activeSync = nil
                lastSyncCompleted = nil
                today = nil
                nutrition = nil
                needsYou = nil
                trends = nil
                orders = .mine
                highlights = WorkHighlightsModel()
                loadedHost = model.host
            }
            await synchronizeDay(trigger: hostChanged ? .initial : .pulse)
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(60))
                } catch {
                    return
                }
                await synchronizeDay(trigger: .pulse)
            }
        }
        .onChange(of: orders) { _, orders in
            highlights.show(orders, client: model.client)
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
            if let count { model.needsYouCount = count }
        }
    }

    private var displayDate: String {
        DatePresentation.format(day: householdDay, as: .weekdayLongMonthDay) ?? householdDay
    }

    /// Keeps the visible day, nutrition query, and breakdown link on one household-day value.
    /// Coalesces overlapping launch triggers (`.task(id: model.host)` + `.onChange(of: scenePhase)`)
    /// onto one in-flight `batch~` read, and reuses `CubbyClient`'s shared 15-minute
    /// shared 15-minute `plot.catalog` cache on routine launches and activations.
    private func synchronizeDay(trigger: SyncTrigger) async {
        let now = Date.now
        let currentDay = HouseholdDay.string(for: now)
        let dayChanged = currentDay != householdDay
        if dayChanged { householdDay = currentDay }

        if needsYou == nil { needsYou = TodayNeedsYouModel(client: model.client) }
        if trends == nil { trends = TodayTrendsModel(client: model.client) }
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
        #if os(iOS)
            // The Home Screen pulse and delivery Live Activities follow Today's refreshes.
            HouseholdPulseCoordinator.shared.refresh(force: trigger != .pulse)
        #endif

        guard dayChanged || trigger != .pulse,
            let today, let nutrition, let needsYou, let trends
        else { return }

        let host = model.host
        if trigger != .explicit, !dayChanged {
            if let active = activeSync, active.host == host, active.day == currentDay {
                await active.task.value
                return
            }
            if trigger == .sceneActive,
                let last = lastSyncCompleted,
                last.host == host, last.day == currentDay,
                ContinuousClock.now - last.at < .seconds(2)
            {
                return
            }
        }

        let client = model.client
        let calendarDay = CalendarDays.householdToday(now)
        let reloadCatalog = trigger == .explicit
        let includeCounts = trigger == .explicit || model.browseCounts.needsLoad(for: host)
        let highlights = self.highlights
        let orders = highlights.orders
        let visit = highlights.visit
        let browseCounts = model.browseCounts

        let task = Task { @MainActor in
            let includePlotCatalog: Bool
            if reloadCatalog {
                includePlotCatalog = true
            } else {
                includePlotCatalog = !(await client.hasFreshPlotCatalog(HealthScope()))
            }
            async let mealsRefresh: Void = today.refreshMeals()
            let batchOutcome: Result<TodayBatchResult, any Error>
            do {
                batchOutcome = .success(
                    try await client.fetchTodayBatch(
                        day: currentDay,
                        calendarDay: calendarDay,
                        includeCounts: includeCounts,
                        includePlotCatalog: includePlotCatalog,
                        orders: orders))
            } catch {
                batchOutcome = .failure(error)
            }

            guard !Task.isCancelled else { return }
            switch batchOutcome {
            case .success(let batch):
                today.applyBatched(
                    tasks: batch.tasks, events: batch.events, calendarDay: calendarDay)
                nutrition.apply(batch.nutrition)
                needsYou.apply(batch.needsYou)
                highlights.apply(batch.highlights, visit: visit)
                if let countsOutcome = batch.counts {
                    browseCounts.apply(countsOutcome, host: host)
                }
            case .failure(let error):
                guard !error.isCancellation else { return }
                today.applyBatched(
                    tasks: .failure(error), events: .failure(error), calendarDay: calendarDay)
                nutrition.apply(.failure(error))
                needsYou.apply(.failure(error))
                highlights.apply(.failure(error), visit: visit)
                if includeCounts {
                    browseCounts.apply(.failure(error), host: host)
                }
            }

            // `fetchTodayBatch` already seeded `plotCatalogCache` when `plot.catalog` ran, so
            // `trends.refresh(reloadCatalog: false)` proceeds directly to `plot.query`.
            async let trendsRefresh: Void = trends.refresh(reloadCatalog: false, now: now)
            _ = await (mealsRefresh, trendsRefresh)
        }
        activeSync = (host, currentDay, task)
        await task.value
        if activeSync?.task == task {
            activeSync = nil
            lastSyncCompleted = (host, currentDay, ContinuousClock.now)
        }
    }
}

struct TodayContent: View {
    let dateText: String
    let today: TodayModel
    let nutrition: MealNutritionModel?
    let nutritionDay: String
    let onRefresh: @Sendable () async -> Void
    @Binding var orders: OrderScope
    var highlights: WorkHighlightsModel?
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
                changesError: highlights?.entries.isEmpty == true ? highlights?.error : nil,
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

    #if os(iOS)
        /// The iPhone and iPad Today: each section is a titled group on the warm canvas holding one
        /// flat sheet of hairline-parted rows. No tray wraps the sheets, so a section reads as one
        /// card under a plain heading rather than a box nested in a box.
        private var iOSList: some View {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                    CalendarWeekGlance(orders: $orders)
                    if let needsYou, needsYou.showsAlertsOrStatus { needsYouGroup(needsYou) }
                    TodayGroup(section: .tasks) { taskContent }
                    if let needsYou, !needsYou.showsAlertsOrStatus, needsYou.hasMissingFacts {
                        TodayNeedsYouRows(model: needsYou, style: .cards)
                    }
                    eventsSection
                    if let trends {
                        TodayGroup(section: .trends) { TodayTrendRows(model: trends) }
                    }
                    TodayGroup(section: .meals) { mealContent }
                    TodayGroup(section: .nutrition) { nutritionContent }
                    if !browseEntities.isEmpty {
                        TodayGroup(section: .browse) { browseRecordsContent }
                    }
                    TodayGroup(section: .changes, orders: $orders) { recentChanges }
                    if !pinned.isEmpty {
                        TodayGroup(section: .views) { pinnedViewLinks }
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

        /// Needs you: one flat action card per cluster under the heading, which carries the one
        /// live count in citron.
        private func needsYouGroup(_ needsYou: TodayNeedsYouModel) -> some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                TodayGroupHeader(title: TodaySection.needsYou.rawValue) {
                    if let count = needsYou.badgeCount, count > 0 {
                        LiveCountBadge(count: count, attention: true)
                    }
                }
                TodayNeedsYouRows(model: needsYou, style: .cards)
            }
        }
    #endif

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
            MealNutritionCompactView(summary: summary)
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

    @ViewBuilder private var recentChanges: some View {
        ForEach(AuditEntryFolding.fold(highlights?.entries ?? [])) { group in
            AuditEntryRow(group: group)
        }
        NavigationLink(value: Route.auditHistory) {
            TodayLinkLabel(title: "All changes", symbol: .pending)
        }
        .todayRowStyle()
        if let error = highlights?.error {
            InlineLoadFailure(message: error, retry: onRefresh)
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
            NavigationLink(value: Route.entityList(item.entity, savedView: item.savedView.id)) {
                TodayLinkLabel(title: item.savedView.label, symbol: EntityCatalog[item.entity].icon)
            }
            .todayRowStyle()
            .accessibilityLabel("\(item.savedView.label), \(EntityCatalog[item.entity].plural)")
            .accessibilityIdentifier("today.pinned.\(item.id)")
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
                if let needsYou, needsYou.showsAlertsOrStatus {
                    MacTodayGroup(title: TodaySection.needsYou.rawValue) {
                        TodayNeedsYouRows(model: needsYou)
                    }
                }
                MacTodayGroup(title: TodaySection.tasks.rawValue, detail: taskStats) { taskContent }
                if let needsYou, !needsYou.showsAlertsOrStatus, needsYou.hasMissingFacts {
                    TodayNeedsYouRows(model: needsYou)
                }
                if !browseEntities.isEmpty {
                    MacTodayGroup(title: TodaySection.browse.rawValue) { browseRecordsContent }
                }
                MacTodayGroup(title: TodaySection.work.rawValue) { workLinks }
                if !pinned.isEmpty {
                    MacTodayGroup(title: TodaySection.views.rawValue) { pinnedViewLinks }
                }
            }
        }

        private var macRightColumn: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xl) {
                eventsSection
                if let trends {
                    MacTodayGroup(title: TodaySection.trends.rawValue) { TodayTrendRows(model: trends) }
                }
                MacTodayGroup(title: TodaySection.meals.rawValue) { mealContent }
                MacTodayGroup(title: TodaySection.nutrition.rawValue) { nutritionContent }
                MacTodayGroup(title: "Recent changes", orders: $orders) { recentChanges }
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
    /// One iPhone and iPad Today section heading: a plain title on the canvas with an optional
    /// trailing count or action.
    private struct TodayGroupHeader<Accessory: View>: View {
        let title: String
        @ViewBuilder var accessory: Accessory

        var body: some View {
            HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                Text(title)
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.foreground)
                    .accessibilityAddTraits(.isHeader)
                Spacer(minLength: CubbyTokens.Space.sm)
                accessory
            }
            .padding(.horizontal, CubbyTokens.Space.xs)
        }
    }

    /// One iPhone and iPad Today section: a plain heading over a single zero-padding sheet whose
    /// rows part on hairlines, sitting directly on the canvas (no tray around the sheet).
    private struct TodayGroup<Content: View>: View {
        let section: TodaySection
        /// Set where the section shows someone's orders, for the Mine and Everyone switch.
        var orders: Binding<OrderScope>?
        @ViewBuilder let content: Content

        var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                TodayGroupHeader(title: section.rawValue) {
                    if let orders { OrderScopePicker(selection: orders) }
                }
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
