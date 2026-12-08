import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyRecords
import SwiftUI

@MainActor @Observable
final class WorkHighlightsModel {
    private(set) var entries: [AuditLogEntryOut] = []
    private(set) var error: String?

    init(entries: [AuditLogEntryOut] = [], error: String? = nil) {
        self.entries = entries
        self.error = error
    }

    func refresh(client: CubbyClient) async {
        do {
            entries = try await client.auditHistory(limit: 6).entries
            error = nil
        } catch {
            self.error = error.userMessage
            Diagnostics.report(error, context: "work.highlights")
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
                ContentUnavailableView("No changes yet", systemImage: "clock")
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
        CompactEntityRow(
            title: entry.entityName ?? entry.entityKind.rawValue.capitalized,
            imageURL: entry.displayImage.flatMap { URL(string: $0.representations?.preferred ?? $0.url) },
            symbol: EntityKey(rawValue: entry.entityKind.rawValue).map { EntityCatalog[$0].sfSymbol }
                ?? "clock.arrow.circlepath"
        ) {
            Text(
                EntityKey(rawValue: entry.entityKind.rawValue).map { EntityCatalog[$0].singular }
                    ?? entry.entityKind.rawValue)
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
    }
}

/// An update's diff at a glance: the first two changed fields inline, the rest counted.
struct AuditChangeLines: View {
    let entry: AuditLogEntryOut

    var body: some View {
        let count = entry.changedFieldCount
        let effects = entry.identifierEffects
        let changes = Array(
            entry.fieldChanges(prefix: effects.isEmpty ? 2 : 3).filter {
                effects.isEmpty || $0.field != "externalIds"
            }.prefix(2))
        let omitted = count - changes.count - (effects.isEmpty ? 0 : 1)
        VStack(alignment: .leading, spacing: 2) {
            ForEach(changes, id: \.field) { change in
                Text("\(change.label): \(change.from ?? "(empty)") → \(change.to ?? "(empty)")")
                    .lineLimit(1)
            }
            ForEach(effects, id: \.self) { effect in
                Text(effect).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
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
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var today: TodayModel?
    @State private var nutrition: MealNutritionModel?
    @State private var highlights = WorkHighlightsModel()
    @State private var browseCounts = BrowseCountsModel()
    @State private var needsYou: TodayNeedsYouModel?
    /// The host `today`, `nutrition` and `needsYou` were built for.
    @State private var loadedHost: String?
    @State private var householdDay = HouseholdDay.string(for: .now)
    @State private var creation: TodayCreation?

    var body: some View {
        Group {
            if let today {
                let nutrition = nutrition
                TodayContent(
                    dateText: displayDate,
                    tasks: today.tasks, meals: today.meals,
                    taskCommands: today.taskCommands,
                    nutrition: nutrition?.state ?? .loading,
                    nutritionDay: householdDay,
                    onRefresh: {
                        async let changesRefresh: Void = highlights.refresh(client: model.client)
                        async let countsRefresh: Void = browseCounts.load(
                            client: model.client, host: model.host, force: true)
                        async let needsYouRefresh: Void? = needsYou?.refresh()
                        if let nutrition {
                            async let todayRefresh: Void = today.refresh()
                            async let nutritionRefresh: Void = nutrition.refresh()
                            _ = await (todayRefresh, nutritionRefresh)
                        } else {
                            await today.refresh()
                        }
                        _ = await (changesRefresh, countsRefresh, needsYouRefresh)
                    },
                    tasksError: today.tasksError, mealsError: today.mealsError,
                    nutritionError: nutrition?.refreshError,
                    onRetryTasks: { await today.refreshTasks() },
                    onRetryMeals: { await today.refreshMeals() },
                    onRetryNutrition: { await nutrition?.refresh() },
                    tasksIsLoading: today.tasksIsLoading,
                    mealsIsLoading: today.mealsIsLoading,
                    nutritionIsLoading: nutrition?.isLoading ?? false,
                    highlights: highlights,
                    browseCounts: browseCounts,
                    needsYou: needsYou,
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
                    Button("New task", systemImage: "checklist") { creation = .task }
                    Button("Log meal", systemImage: "fork.knife") { creation = .meal }
                    Button("Camera", systemImage: "camera") {
                        model.navigator.section = .capture
                    }
                    let more = TodayCreation.additionalCreatable
                    if !more.isEmpty {
                        Divider()
                        Menu("New record", systemImage: "plus.square.on.square") {
                            ForEach(more, id: \.key) { descriptor in
                                Button(descriptor.singular, systemImage: descriptor.sfSymbol) {
                                    creation = TodayCreation(key: descriptor.key)
                                }
                            }
                        }
                    }
                } label: {
                    Image(systemName: "plus")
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
                Task { await synchronizeDay(forceRefresh: true) }
            }
        }
        #if os(iOS)
            // The dawn/dusk header already says "Today" and the date; the bar keeps only its
            // buttons. The title stays set for the back button and the tab's accessibility.
            .toolbarTitleDisplayMode(.inline)
            .toolbar(removing: .title)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    NavigationLink {
                        SettingsView()
                    } label: {
                        Image(systemName: "gearshape")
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
                today = nil
                nutrition = nil
                needsYou = nil
                loadedHost = model.host
            }
            await synchronizeDay(forceRefresh: hostChanged)
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .seconds(60))
                } catch {
                    return
                }
                await synchronizeDay()
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                Task {
                    await synchronizeDay(forceRefresh: true)
                    await highlights.refresh(client: model.client)
                }
            }
        }
        // Any write the app makes may settle or add a row; a task write also moves Next up.
        .onChange(of: model.entityMutationRevision) { _, _ in
            let tasksChanged = model.entityMutationKeys.contains(.task)
            Task {
                async let report: Void? = needsYou?.refresh()
                async let counts: Void = browseCounts.load(
                    client: model.client, host: model.host, force: true)
                if tasksChanged { await today?.refreshTasks() }
                _ = await (report, counts)
            }
        }
        .task(id: model.host) {
            await highlights.refresh(client: model.client)
        }
        .task(id: model.host) {
            await browseCounts.load(client: model.client, host: model.host)
        }
        .task(id: model.host) {
            await TodayNeedsYouModel.onReconnect { await needsYou?.refresh() }
        }
        // The iPhone Work badge and the Mac sidebar read the same live count.
        .onChange(of: needsYou?.digest?.count, initial: true) { _, count in
            if let count { model.needsYouCount = count }
        }
    }

    private var displayDate: String {
        HouseholdDay.date(from: householdDay)?.formatted(
            Date.FormatStyle(date: .omitted, time: .omitted, timeZone: HouseholdDay.timeZone)
                .weekday(.wide).month(.wide).day()) ?? householdDay
    }

    /// Keeps the visible day, nutrition query, and breakdown link on one household-day value.
    /// The minute pulse handles an open foreground app; scene activation covers suspended time.
    private func synchronizeDay(forceRefresh: Bool = false) async {
        let currentDay = HouseholdDay.string(for: .now)
        let dayChanged = currentDay != householdDay
        if dayChanged { householdDay = currentDay }

        if needsYou == nil { needsYou = TodayNeedsYouModel(client: model.client) }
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
            HouseholdPulseCoordinator.shared.refresh(force: forceRefresh)
        #endif
        guard dayChanged || forceRefresh, let today, let nutrition else { return }
        async let todayRefresh: Void = today.refresh()
        async let nutritionRefresh: Void = nutrition.refresh()
        async let needsYouRefresh: Void? = needsYou?.refresh()
        _ = await (todayRefresh, nutritionRefresh, needsYouRefresh)
    }
}

struct TodayContent: View {
    let dateText: String
    let tasks: TodaySectionState<EntityReportOut>
    let meals: TodaySectionState<[EntityRow]>
    /// Runs the briefing rows' commands; nil (previews) draws them inert.
    var taskCommands: ReportSlotModel? = nil
    var nutrition: TodaySectionState<MealNutritionOut> = .loading
    var nutritionDay = HouseholdDay.string(for: .now)
    let onRefresh: @Sendable () async -> Void
    var tasksError: String?
    var mealsError: String?
    var nutritionError: String?
    var onRetryTasks: (@Sendable () async -> Void)?
    var onRetryMeals: (@Sendable () async -> Void)?
    var onRetryNutrition: (@Sendable () async -> Void)?
    var tasksIsLoading = false
    var mealsIsLoading = false
    var nutritionIsLoading = false
    var highlights: WorkHighlightsModel?
    var browseCounts: BrowseCountsModel?
    var needsYou: TodayNeedsYouModel?
    /// Runs a Needs you row's write; nil (previews) draws those controls inert.
    /// Opens the toolbar's own editors from an empty section; nil (previews) hides those rows.
    var onCreate: ((TodayCreation) -> Void)?
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    #if os(iOS)
        @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    #endif
    @State private var macDashboardWidth: CGFloat = 0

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
                tasks: tasks, meals: meals, nutrition: nutrition,
                changesError: highlights?.entries.isEmpty == true ? highlights?.error : nil)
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
        #if os(macOS)
            // iPhone and iPad already carry the date in the dawn/dusk header.
            .navigationSubtitle(dateText)
        #endif
    }

    #if os(iOS)
        /// The iPhone and iPad Today: the dawn/dusk header and KPI strip lead on the canvas, then
        /// each section is a titled tray holding one sheet of hairline-parted rows.
        private var iOSList: some View {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    todayHeader
                    Group {
                        if let needsYou { needsYouTray(needsYou) }
                        TodayTray(section: .tasks, symbol: "checklist") { taskContent }
                        TodayTray(section: .meals, symbol: "fork.knife") { mealContent }
                        TodayTray(section: .nutrition, symbol: "chart.bar") { nutritionContent }
                        if !browseEntities.isEmpty {
                            TodayTray(section: .browse, symbol: "square.grid.2x2") { browseRecordsContent }
                        }
                        TodayTray(section: .changes, symbol: "clock") { recentChanges }
                        if !pinned.isEmpty {
                            TodayTray(section: .views, symbol: "pin") { pinnedViewLinks }
                        }
                        TodayTray(section: .work, symbol: "bolt") { workLinks }
                    }
                    .padding(.horizontal, CubbyTokens.Space.lg)
                }
                .padding(.top, CubbyTokens.Space.xs)
                .padding(.bottom, CubbyTokens.Space.lg)
                .frame(maxWidth: horizontalSizeClass == .regular ? 760 : .infinity)
                .frame(maxWidth: .infinity)
            }
            .captureButtonClearance()
            .background(CubbyTokens.canvas)
            .refreshControl(onRefresh)
            .accessibilityIdentifier("today.sections")
        }

        /// The greeting and date lead the screen on the 16pt gutter; the KPI strip below runs
        /// edge to edge so its capsules scroll out from under the screen edge, not a clipped inset.
        private var todayHeader: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                DawnDuskHeader(title: "Today", subtitle: dateText)
                    .padding(.horizontal, CubbyTokens.Space.lg)
                if !kpis.isEmpty {
                    KPICapsuleStrip(capsules: kpis, onSelect: openKPI)
                }
            }
        }

        /// Needs you: one action card per cluster on the tray, with the live count in citron.
        private func needsYouTray(_ needsYou: TodayNeedsYouModel) -> some View {
            TrayContainer(TodaySection.needsYou.rawValue, symbol: "sparkles") {
                TodayNeedsYouRows(model: needsYou, style: .cards)
            } accessory: {
                if let count = needsYou.digest?.count, count > 0 {
                    LiveCountBadge(count: count, attention: true)
                }
            }
        }

        /// Today's headline figures: Needs You (citron), the briefing's own stats (Overdue reads
        /// as urgency once above zero), and today's meals.
        private var kpis: [KPICapsule] {
            var capsules: [KPICapsule] = []
            if let digest = needsYou?.digest {
                capsules.append(
                    KPICapsule(
                        id: "needsYou", label: "Needs you", value: ValueFormat.count(Double(digest.count)),
                        symbol: "sparkles", tone: digest.count > 0 ? .attention : .plain))
            }
            if case .loaded(let briefing) = tasks {
                for figure in TodayBriefingPresentation(briefing).statFigures {
                    let urgent = figure.tone == .destructive && (figure.value ?? 0) > 0
                    capsules.append(
                        KPICapsule(
                            id: "task.\(figure.key ?? figure.label)", label: figure.label, value: figure.text,
                            symbol: "checklist", tone: urgent ? .urgency : .plain))
                }
            }
            if case .loaded(let rows) = meals {
                capsules.append(
                    KPICapsule(
                        id: "meals", label: "Meals today", value: ValueFormat.count(Double(rows.count)),
                        symbol: "fork.knife"))
            }
            return capsules
        }

        private func openKPI(_ capsule: KPICapsule) {
            switch capsule.id {
            case "needsYou": model.navigator.openActivity(nil)
            case "meals": model.navigator.push(.entityList(.meal))
            default: model.navigator.push(.entityList(.task))
            }
        }
    #endif

    @ViewBuilder private var taskContent: some View {
        switch tasks {
        case .loading: loadingRow("Loading tasks")
        case .failed(let message):
            InlineLoadFailure(
                message: message, isRetrying: tasksIsLoading, retry: onRetryTasks ?? onRefresh)
        case .loaded(let briefing):
            let presentation = TodayBriefingPresentation(briefing)
            ReportBlocksView(report: ReportPresentation(presentation.tasks), model: taskCommands)
            ForEach(presentation.moreReady, id: \.self) { footer in
                NavigationLink(value: Route.entityList(.task)) {
                    TodayLinkLabel(title: footer, symbol: "ellipsis.circle")
                }
                .todayRowStyle()
            }
            if presentation.hasNoTasks { createRow(.task) }
        }
        if let tasksError {
            InlineLoadFailure(
                message: tasksError, isRetrying: tasksIsLoading, retry: onRetryTasks ?? onRefresh)
        }
        if let failure = taskCommands?.actionError {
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

    @ViewBuilder private var mealContent: some View {
        switch meals {
        case .loading: loadingRow("Loading meals")
        case .failed(let message):
            InlineLoadFailure(
                message: message, isRetrying: mealsIsLoading, retry: onRetryMeals ?? onRefresh)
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
        if let mealsError {
            InlineLoadFailure(
                message: mealsError, isRetrying: mealsIsLoading, retry: onRetryMeals ?? onRefresh)
        }
    }

    @ViewBuilder private var nutritionContent: some View {
        switch nutrition {
        case .loading: loadingRow("Loading nutrition")
        case .failed(let message):
            InlineLoadFailure(
                message: message, isRetrying: nutritionIsLoading, retry: onRetryNutrition ?? onRefresh)
        case .loaded(let summary):
            MealNutritionCompactView(summary: summary)
            NavigationLink(value: Route.nutrition(day: nutritionDay)) {
                TodayLinkLabel(title: "Food breakdown", symbol: "chart.bar.doc.horizontal")
            }
            .todayRowStyle()
        }
        if let nutritionError {
            InlineLoadFailure(
                message: nutritionError, isRetrying: nutritionIsLoading, retry: onRetryNutrition ?? onRefresh)
        }
    }

    @ViewBuilder private var browseRecordsContent: some View {
        ForEach(browseEntities, id: \.key) { descriptor in
            HStack(spacing: CubbyTokens.Space.sm) {
                NavigationLink(value: Route.entityList(descriptor.key)) {
                    TodayLinkLabel(
                        title: descriptor.plural,
                        symbol: descriptor.sfSymbol,
                        count: browseCounts?.count(for: descriptor.key))
                }
                .todayRowStyle()
                if let onCreate, descriptor.key.nativeActions.contains(.create) {
                    Button {
                        onCreate(TodayCreation(key: descriptor.key))
                    } label: {
                        Image(systemName: "plus.circle")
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
            TodayLinkLabel(title: "All changes", symbol: "clock")
        }
        .todayRowStyle()
        if let error = highlights?.error {
            InlineLoadFailure(message: error, retry: onRefresh)
        }
    }

    private var problemsLink: some View {
        OpenOnWebButton(
            target: .route(path: "/system/pipelines", query: ["pane": "queue", "view": "problems"])
        ) {
            HStack(spacing: CubbyTokens.Space.sm) {
                Label("Problems on web", systemImage: "safari")
                    .foregroundStyle(CubbyTokens.foreground)
                Spacer(minLength: CubbyTokens.Space.sm)
                Image(systemName: "arrow.up.right").foregroundStyle(.secondary)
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
                TodayLinkLabel(title: item.savedView.label, symbol: EntityCatalog[item.entity].sfSymbol)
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
                    if dynamicTypeSize.isAccessibilitySize || macDashboardWidth < 760 {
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
                if let needsYou {
                    MacTodayGroup(title: TodaySection.needsYou.rawValue) {
                        TodayNeedsYouRows(model: needsYou)
                    }
                }
                MacTodayGroup(title: TodaySection.tasks.rawValue, detail: taskStats) { taskContent }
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
                MacTodayGroup(title: TodaySection.meals.rawValue) { mealContent }
                MacTodayGroup(title: TodaySection.nutrition.rawValue) { nutritionContent }
                MacTodayGroup(title: "Recent changes") { recentChanges }
            }
        }

        /// The briefing's Overdue and Due this week figures beside the Next up header.
        private var taskStats: String? {
            guard case .loaded(let briefing) = tasks else { return nil }
            return TodayBriefingPresentation(briefing).statsSummary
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
        if case .loaded(let rows) = meals {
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
                    systemImage: creation == .task ? "plus.circle" : "fork.knife.circle"
                )
                .todayRowFrame()
            }
            .buttonStyle(.borderless)
            .accessibilityIdentifier("today.create.\(creation.rawValue)")
        }
    }
}

/// A Today navigation row: glyph and title, then an optional count, then the trailing chevron a
/// navigation row draws (Today's rows sit in trays and sheets, not a List, on every platform).
private struct TodayLinkLabel: View {
    let title: String
    let symbol: String
    var count: Int?

    var body: some View {
        HStack(spacing: CubbyTokens.Space.sm) {
            Label(title, systemImage: symbol)
                .foregroundStyle(CubbyTokens.foreground)
            Spacer(minLength: CubbyTokens.Space.sm)
            if let count {
                Text(ValueFormat.count(Double(count)))
                    .font(.callout.monospacedDigit())
                    .foregroundStyle(.secondary)
            }
            Image(systemName: "chevron.forward")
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
    /// One iPhone and iPad Today section: a titled tray holding a single zero-padding sheet whose
    /// rows part on hairlines, so a section reads as one card rather than a stack of boxes.
    private struct TodayTray<Content: View>: View {
        let section: TodaySection
        let symbol: String
        @ViewBuilder let content: Content

        var body: some View {
            TrayContainer(section.rawValue, symbol: symbol) {
                SheetCard(padding: 0, spacing: 0) {
                    Group(subviews: content) { rows in
                        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                            if index > 0 { SheetCardDivider() }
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
        var detail: String?
        @ViewBuilder let content: Content

        var body: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    Text(title).font(.headline)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    if let detail {
                        Text(detail).font(.subheadline.monospacedDigit()).foregroundStyle(.secondary)
                    }
                }
                VStack(alignment: .leading, spacing: 0) {
                    Group(subviews: content) { rows in
                        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                            if index > 0 { Divider() }
                            row.padding(.vertical, CubbyTokens.Space.xs)
                        }
                    }
                }
                .padding(.horizontal, CubbyTokens.Space.md)
                .padding(.vertical, CubbyTokens.Space.xs)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel).fill(
                        CubbyTokens.surface)
                )
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel)
                        .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                )
            }
        }
    }
#endif
