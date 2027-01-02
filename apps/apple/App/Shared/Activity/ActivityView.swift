import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecords
import SwiftUI

/// Work shows alerts and runs, device activity, and a handoff to the household queue.
struct ActivityView: View {
    @Environment(AppModel.self) private var appModel
    @Environment(\.scenePhase) private var scenePhase

    @State private var inProgress: GenericEntityListModel?
    @State private var attention: GenericEntityListModel?
    @State private var needsYou: TodayNeedsYouModel?
    @State private var loadedSession: Int?
    @State private var showingHouseholdWork = false

    private var hasLocalWork: Bool {
        appModel.companionImageActivity.phase == .processing
            || !appModel.backgroundActivity.visibleActivities.isEmpty
    }

    /// Poll only while work is actively running and the scene is active; idle
    /// views never poll so an open window cannot keep a scale-to-zero database awake.
    private var activePollInterval: Duration? {
        guard scenePhase == .active else { return nil }
        return hasLocalWork || !(inProgress?.rows.isEmpty ?? true) ? .seconds(15) : nil
    }

    var body: some View {
        List {
            Group {
                Section {
                    Button {
                        showingHouseholdWork = true
                    } label: {
                        Label("Review household work", icon: .transactionImport)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("activity.householdWork")
                    .accessibilityHint("Opens the household work queue")
                    activityDestination(.workResearch()) {
                        Label("Research", icon: .search)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("activity.research")
                }
                if let needsYou,
                    needsYou.showsAlertsOrStatus || needsYou.hasMissingFacts || needsYou.domain != nil
                {
                    needsYouSection(needsYou)
                }
                if isQuietRunList(attention), isQuietRunList(inProgress) {
                    Section {
                        Text("No runs in progress or needing attention.")
                            .font(.callout)
                            .foregroundStyle(.secondary)
                    }
                } else {
                    if !isQuietRunList(attention) {
                        runSection("Runs needing attention", phase: "needs", model: attention)
                    }
                    if !isQuietRunList(inProgress) {
                        runSection("In progress", phase: "active", model: inProgress)
                    }
                }
                localExecution()
                Section {
                    activityDestination(.auditHistory) {
                        Label("All changes", icon: .pending)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityIdentifier("activity.changes")
                    // On Mac the sidebar nests these under Work.
                    #if os(iOS)
                        ForEach(Self.manifestDestinations) { destination in
                            manifestDestinationRow(destination)
                        }
                    #endif
                }
            }
            // Rows are sheets on the Sunroom canvas, as on Today and record detail.
            .sunroomRowOnPhone()
        }
        .cubbySectionStyle()
        .sunroomListCanvas()
        .navigationTitle("Work")
        .sheet(isPresented: $showingHouseholdWork, onDismiss: { Task { await load() } }) {
            NavigationStack {
                HostedWorkspaceView(
                    surface: .work(cluster: nil, domain: needsYou?.domain), title: "Household work")
            }
        }
        .refreshControl { await load() }
        .task(id: "\(appModel.sessionGeneration)-\(scenePhase == .active)-\(hasLocalWork)") {
            guard scenePhase == .active else { return }
            await load()
        }
        .onChange(of: needsYou?.householdBadgeCount) { _, count in
            guard appModel.phase == .signedIn, loadedSession == appModel.sessionGeneration,
                let count
            else { return }
            appModel.needsYouCount = count
        }
        .task(id: activePollInterval) {
            guard let interval = activePollInterval else { return }
            while !Task.isCancelled {
                do { try await Task.sleep(for: interval) } catch { return }
                await loadRuns()
            }
        }
        #if os(macOS)
            .onChange(of: initialSelections, initial: true) { _, selections in
                if appModel.navigator.selectedActivity == nil {
                    appModel.navigator.selectedActivity = selections.first
                }
            }
        #else
            .inspector(
                isPresented: Binding(
                    get: { appModel.navigator.selectedActivity != nil },
                    set: { if !$0 { appModel.navigator.selectedActivity = nil } }
                )
            ) {
                if let selection = appModel.navigator.selectedActivity {
                    ActivitySelectionDetailView(selection: selection)
                    .inspectorColumnWidth(min: 300, ideal: 380, max: 540)
                }
            }
        #endif
    }

    #if os(macOS)
        private var initialSelections: [ActivitySelection] {
            let local = appModel.backgroundActivity.visibleActivities.map { activity in
                if case .serverRun(let id) = activity.link { return ActivitySelection.serverRun(id) }
                return ActivitySelection.localActivity(activity.id)
            }
            return local + (inProgress?.rows ?? []).map { .serverRun($0.id) }
                + (attention?.rows ?? []).map { .serverRun($0.id) }
        }
    #endif

    /// Priority groups lead with the warning badge. Optional groups follow in the same queue.
    private func needsYouSection(_ needsYou: TodayNeedsYouModel) -> some View {
        Section {
            ChoiceStrip(
                "Questions",
                selection: Binding(
                    get: { needsYou.domain },
                    set: { domain in Task { await needsYou.show(domain) } }),
                options: [(nil, "All"), (.finance, "Finance")]
            )
            .accessibilityIdentifier("activity.needsYou.domain")
            NeedsYouRows(model: needsYou, expanded: true)
            if needsYou.domain == .finance, needsYou.digest != nil, needsYou.groups.isEmpty {
                Text("No finance questions.")
                    .font(.callout)
                    .foregroundStyle(.secondary)
            }
        } header: {
            if needsYou.showsAlertsOrStatus {
                HStack {
                    Text((needsYou.badgeCount ?? 0) > 0 ? "Priority" : "Needs you")
                    Spacer()
                    if let count = needsYou.badgeCount, count > 0 {
                        LiveCountBadge(count: count, attention: true)
                    }
                }
            }
        }
        .accessibilityIdentifier("activity.needsYou")
    }

    private func load() async {
        guard appModel.phase == .signedIn, !Task.isCancelled else { return }
        let session = appModel.sessionGeneration
        if loadedSession != session {
            needsYou = nil
            inProgress = nil
            attention = nil
            loadedSession = session
        }
        if needsYou == nil { needsYou = TodayNeedsYouModel(client: appModel.client, scope: .work) }
        await needsYou?.refresh()
        guard session == appModel.sessionGeneration else { return }
        await loadRuns()
    }

    private func loadRuns() async {
        guard !Task.isCancelled, appModel.phase == .signedIn,
            loadedSession == appModel.sessionGeneration
        else { return }
        if inProgress == nil { inProgress = Self.runs(phase: "active", client: appModel.client) }
        if attention == nil { attention = Self.runs(phase: "needs", client: appModel.client) }
        // The active rows set the next polling interval, which can restart the polling task.
        let session = appModel.sessionGeneration
        await attention?.refresh()
        guard !Task.isCancelled, session == appModel.sessionGeneration else { return }
        await inProgress?.refresh()
    }

    /// The Run list's opening filters narrowed to one phase (Active, Needs you), flat and bounded
    /// to 10.
    private static func phaseFilters(_ phase: String) -> EntityFilterState {
        var filters = EntityFilterState(filters: EntityCatalog[.run].presentation.initialFilters)
        filters.set([phase], for: GenericEntityListModel.phaseGroupingKey)
        return filters
    }

    private static func runs(phase: String, client: CubbyClient) -> GenericEntityListModel {
        GenericEntityListModel(
            descriptor: EntityCatalog[.run], client: client, pageSize: 10, filters: phaseFilters(phase),
            groupDimensions: [], nested: false)
    }

    private func isQuietRunList(_ model: GenericEntityListModel?) -> Bool {
        guard let model, model.phase == .loaded else { return false }
        return model.rows.isEmpty && model.refreshError == nil && (model.meta?.totalCount ?? 0) == 0
    }

    @ViewBuilder private func runSection(
        _ title: String, phase: String, model: GenericEntityListModel?
    ) -> some View {
        Section(title) {
            if let model {
                ForEach(model.rows) { row in
                    activityDestination(.entityDetail(.run, id: row.id)) {
                        #if os(iOS)
                            WorkRunRow(row: row)
                        #else
                            EntityRowView(key: .run, row: row)
                        #endif
                    }
                    .navigationLinkIndicatorVisibility(.hidden)
                    .recordListRowInsets()
                    .accessibilityIdentifier("activity.run.\(row.id)")
                }
                listState(model)
                // The section shows at most a page; the full saved view opens only when more match.
                if let total = model.meta?.totalCount, total > model.rows.count {
                    activityDestination(.entityList(.run, filters: Self.phaseFilters(phase))) {
                        HStack {
                            Text("Show all")
                            Spacer(minLength: CubbyTokens.Space.sm)
                            Text(ValueFormat.count(Double(total)))
                                .monospacedDigit().foregroundStyle(.secondary)
                        }
                        .contentShape(Rectangle())
                    }
                    .accessibilityLabel("Show all \(ValueFormat.count(Double(total))) \(title)")
                }
            } else {
                LoadingIndicator(label: "Loading runs")
            }
        }
    }

    /// Every Work destination declared in `SidebarManifest` except Work itself (Sources,
    /// Transaction imports, Suggested categories, Finance triage, etc.), rendered on iPhone and
    /// iPad even when the review queue is empty.
    static var manifestDestinations: [SidebarManifest.Destination] {
        SidebarManifest.destinations(in: .work).filter { $0.id != .work }
    }

    #if os(iOS)
        private func manifestDestinationRow(_ destination: SidebarManifest.Destination) -> some View {
            let icon = destination.entity.map { EntityCatalog[$0].icon } ?? destination.icon ?? .openInBrowser
            return OpenOnWebButton(target: destination.webTarget) {
                HStack(spacing: CubbyTokens.Space.sm) {
                    Label("Open \(destination.label) on web", icon: icon)
                        .foregroundStyle(CubbyTokens.foreground)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Image(.open)
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("activity.destination.\(destination.id.rawValue)")
        }
    #endif

    @ViewBuilder private func activityDestination<Label: View>(
        _ route: Route, @ViewBuilder label: () -> Label
    ) -> some View {
        #if os(macOS)
            Button {
                if case .workResearch(let entity) = route {
                    appModel.navigator.openResearch(entity: entity)
                } else if case .entityDetail(.run, let id) = route {
                    appModel.navigator.selectedActivity = .serverRun(id)
                    appModel.navigator.paths[.activity] = []
                } else {
                    appModel.navigator.paths[.activity, default: []].append(route)
                }
            } label: {
                label()
            }
            .buttonStyle(.plain)
        #else
            NavigationLink(value: route, label: label)
        #endif
    }

    @ViewBuilder private func listState(_ model: GenericEntityListModel) -> some View {
        switch model.phase {
        case .idle, .loading: LoadingIndicator(label: "Loading runs")
        case .failed(let message):
            InlineLoadFailure(message: message) { await model.refresh() }
        case .unavailable(let message):
            // Not a transient failure: Retry would ask the same unsupported question again.
            Label(message, icon: .warning)
                .font(.callout).foregroundStyle(CubbyTokens.warningInk)
        case .loaded:
            if let error = model.refreshError {
                InlineLoadFailure(message: error) { await model.refresh() }
            }
        }
    }

    @ViewBuilder private func localExecution() -> some View {
        let activities = appModel.backgroundActivity.visibleActivities
        let worker = appModel.companionImageActivity
        Section {
            if worker.showsStatusInWork {
                CompanionWorkerStatusRow(activity: worker)
            }
            ForEach(activities) { activity in
                let openAction: (() -> Void)? =
                    if case .serverRun(let runID) = activity.link {
                        {
                            appModel.navigator.selectedActivity = .serverRun(runID)
                            #if os(macOS)
                                appModel.navigator.paths[.activity] = []
                            #endif
                        }
                    } else {
                        nil
                    }
                LocalActivityRow(
                    activity: activity,
                    onOpen: openAction,
                    onCancel: { appModel.backgroundActivity.cancel(id: activity.id) }
                )
            }
            Toggle("Automatic work on this device", isOn: automaticWorkBinding)
        } header: {
            Text("This device")
        }
    }

    private var automaticWorkBinding: Binding<Bool> {
        Binding(
            get: { appModel.participation.automaticWork },
            set: { appModel.setParticipation(automaticWork: $0) })
    }
}

struct ActivitySelectionDetailView: View {
    let selection: ActivitySelection

    var body: some View {
        switch selection {
        // A server record is a Run or an Image job; each opens its own generic detail.
        case .serverRun(let id) where id.hasPrefix("IPR-"):
            EntityDetailView(key: .imageJob, id: id).id("imageJob/\(id)")
        case .serverRun(let id): RunConsoleView(runID: id).id(id)
        case .localActivity(BackgroundActivity.healthImportID): HealthArchiveView()
        case .localActivity(let id): LocalActivityDetailView(id: id)
        }
    }
}

private struct LocalActivityRow: View {
    let activity: BackgroundActivity
    let onOpen: (() -> Void)?
    let onCancel: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
            if let onOpen {
                Button(action: onOpen) {
                    leadingSummary
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            } else {
                leadingSummary
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if activity.isCancellable {
                Button(role: .destructive, action: onCancel) {
                    Text("Stop")
                        .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private var leadingSummary: some View {
        HStack(alignment: .top, spacing: CubbyTokens.Space.md) {
            Group {
                if let progress = activity.progress {
                    ProgressView(value: progress)
                } else {
                    LoadingIndicator.spinner(label: "\(activity.title) in progress", controlSize: .regular)
                }
            }
            .cubbyIconSlot(width: 22)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(activity.title).font(.headline)
                if let detail = activity.detail {
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
                DateDisplay(date: activity.startedAt).font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }
}

/// A device-local `BackgroundActivity`'s own detail, reached from `Route.localActivity` (the
/// bar/sidebar-row tap target, or a resumed local-activity link). Reads the activity fresh by id
/// on every access — once the id is no longer among `BackgroundActivityCenter.activities`, the
/// work is done and the screen shows "Finished" rather than a distinct terminal state.
struct LocalActivityDetailView: View {
    let id: String
    @Environment(AppModel.self) private var appModel

    private var activity: BackgroundActivity? {
        appModel.backgroundActivity.activities.first { $0.id == id }
    }

    var body: some View {
        List {
            if let activity {
                // The navigation title already names the task; rows add only what it does not.
                Section {
                    if let detail = activity.detail {
                        LabeledContent("Detail", value: detail)
                    }
                    LabeledContent("Started") {
                        DateDisplay(date: activity.startedAt)
                    }
                    LabeledContent("Progress") {
                        if let progress = activity.progress {
                            HStack(spacing: CubbyTokens.Space.sm) {
                                ProgressView(value: progress).frame(maxWidth: 160)
                                Text(progress, format: .percent.precision(.fractionLength(0)))
                                    .monospacedDigit()
                            }
                        } else {
                            LoadingIndicator.spinner(label: "In progress")
                        }
                    }
                }
                if activity.isCancellable {
                    Section {
                        Button("Stop", role: .destructive) {
                            appModel.backgroundActivity.cancel(id: activity.id)
                        }
                    }
                }
            }
        }
        .overlay {
            if activity == nil {
                EmptyState("Finished", icon: .approve, style: .page)
            }
        }
        .cubbySectionStyle()
        .navigationTitle(activity?.title ?? "Activity")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
        #endif
    }
}

#if os(iOS)
    /// The queue needs the run title and outcome. Cost, traces and individual steps live in detail.
    private struct WorkRunRow: View {
        let row: EntityRow

        var body: some View {
            let descriptor = EntityCatalog[.run]
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(row.title)
                    .font(.subheadline.weight(.medium))
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
                WrappingFactsLayout(spacing: CubbyTokens.Space.sm) {
                    if let state = descriptor.recordState(in: row.raw) {
                        Text(state.label).fontWeight(.semibold).foregroundStyle(CubbyTokens.foreground)
                    }
                    if let progress = descriptor.recordProgress(in: row.raw) {
                        Text(progress.label)
                    }
                    if let start = row.raw["startedAt"]?.stringValue {
                        DateDisplay(start, relativeOnly: true)
                    }
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, minHeight: CubbyTokens.touchTarget, alignment: .leading)
            .padding(.vertical, CubbyTokens.Space.sm)
            .contentShape(Rectangle())
            .accessibilityElement(children: .combine)
        }
    }
#endif
