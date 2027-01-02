import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import Foundation
import SwiftUI

/// Values stay local to this screen and are discarded on account changes.
struct HealthArchiveView: View {
    @Environment(AppModel.self) private var model
    @State private var status: HealthStatus?
    @State private var member: LedgerPartyShortcode?
    @State private var filter = ""
    @State private var showAll = false
    @State private var loadError: ErrorDiagnostic?
    @State private var refreshError: ErrorDiagnostic?
    @State private var disconnectFailure: (erase: Bool, message: String)?
    @State private var statusGeneration = 0
    @State private var confirmErase = false
    @State private var confirmDisconnect = false
    @State private var busy = false
    @State private var liveProgress: HealthLiveSyncProgress?
    @State private var sleepStages = HealthSleepStagesModel()
    @State private var bodyComposition = HealthBodyCompositionModel()
    @State private var vitals: [PlotQueryOutputSeriesItem] = []
    @State private var vitalsFailure: String?
    #if os(iOS)
        @State private var liveSnapshot: HealthSyncSnapshot?
        @State private var priorIdleTimerDisabled: Bool?
    #endif

    private var summary: HealthArchiveSummary? {
        status.map { HealthArchiveSummary(status: $0, live: liveProgress) }
    }

    private var continuation: HealthImportContinuation {
        #if os(iOS)
            let sync = DeviceSyncCoordinator.shared
            return sync.isContinuing ? .continues : sync.isCharging ? .stopsWithApp : .needsCharger
        #else
            return .stopsWithApp
        #endif
    }

    private var shouldPollRemoteSync: Bool {
        guard let status, let summary else { return false }
        return status.connected && !summary.isUsingLiveSession && summary.isSyncing
    }

    var body: some View {
        Group {
            if status == nil, let loadError {
                LoadFailureView(
                    title: "Health",
                    diagnostic: loadError
                ) {
                    await refresh(silent: false)
                }
            } else if status == nil {
                LoadingIndicator.screen(label: "Loading Health")
            } else if let status, let summary {
                archiveList(status: status, summary: summary)
            }
        }
        .navigationTitle("Health")
        .searchable(text: $filter, prompt: "Find a measurement")
        .task(id: member) {
            status = nil
            disconnectFailure = nil
            filter = ""
            showAll = false
            await refresh(silent: false)
        }
        // Its own task: the chart's catalog and query never hold up the archive status.
        .task(id: member) {
            sleepStages.reset()
            await sleepStages.load(member: member, client: model.client)
        }
        .task(id: member) {
            bodyComposition.reset()
            await bodyComposition.load(member: member, client: model.client)
        }
        .task(id: member) {
            vitals = []
            vitalsFailure = nil
            await refreshVitals()
        }
        #if os(iOS)
            .task {
                await observeLocalSync()
            }
            // Returning from a measurement re-appears without a change, so save and restore the prior value.
            .onAppear {
                if priorIdleTimerDisabled == nil {
                    priorIdleTimerDisabled = UIApplication.shared.isIdleTimerDisabled
                }
                if liveProgress?.isImporting == true {
                    UIApplication.shared.isIdleTimerDisabled = true
                } else if let prior = priorIdleTimerDisabled {
                    UIApplication.shared.isIdleTimerDisabled = prior
                }
            }
            .onChange(of: liveProgress?.isImporting == true) { _, importing in
                if importing {
                    if priorIdleTimerDisabled == nil {
                        priorIdleTimerDisabled = UIApplication.shared.isIdleTimerDisabled
                    }
                    UIApplication.shared.isIdleTimerDisabled = true
                } else {
                    UIApplication.shared.isIdleTimerDisabled = priorIdleTimerDisabled ?? false
                }
            }
            .onDisappear {
                if let prior = priorIdleTimerDisabled {
                    UIApplication.shared.isIdleTimerDisabled = prior
                    priorIdleTimerDisabled = nil
                }
            }
        #endif
        .task(id: shouldPollRemoteSync) {
            guard shouldPollRemoteSync else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard !Task.isCancelled else { return }
                await refresh(silent: true)
            }
        }
        .refreshControl {
            async let stages: Void = sleepStages.load(
                member: member, client: model.client, forceRefreshCatalog: true)
            async let composition: Void = bodyComposition.load(
                member: member, client: model.client, forceRefreshCatalog: true)
            async let vitalRead: Void = refreshVitals()
            await refresh(silent: false)
            await stages
            await composition
            await vitalRead
        }
        .confirmationDialog("Disconnect and keep saved history?", isPresented: $confirmDisconnect) {
            Button("Disconnect") { Task { await disconnect(erase: false) } }
        }
        .confirmationDialog(
            "Permanently erase your imported Health measurements and stop syncing?",
            isPresented: $confirmErase, titleVisibility: .visible
        ) {
            Button("Erase my archive", role: .destructive) { Task { await disconnect(erase: true) } }
        } message: {
            Text("Your original records in Apple Health are unchanged.")
        }
    }

    private func refreshVitals() async {
        let requestedMember = member
        do {
            let result = try await HealthVitalsSection.read(member: requestedMember, client: model.client)
            guard !Task.isCancelled, requestedMember == member else { return }
            vitals = result
            vitalsFailure = nil
        } catch {
            guard !Task.isCancelled, !error.isCancellation, requestedMember == member else { return }
            vitals = []
            vitalsFailure = HealthPresentation.chartFailureMessage(for: error)
        }
    }

    private func archiveList(status: HealthStatus, summary: HealthArchiveSummary) -> some View {
        List {
            if let failure = disconnectFailure {
                Section {
                    ActionFailureNotice(
                        title: failure.erase ? "Couldn’t erase Health archive" : "Couldn’t disconnect iPhone",
                        message: failure.message, canRetry: false
                    )
                    .sunroomRowOnPhone()
                    Button("Try again") {
                        if failure.erase { confirmErase = true } else { confirmDisconnect = true }
                    }
                    .disabled(busy)
                    .sunroomRowOnPhone()
                }
            }
            if let refreshError {
                Section {
                    InlineLoadFailure(title: "Health status", diagnostic: refreshError) {
                        await refresh(silent: false)
                    }
                    .sunroomRowOnPhone()
                }
            }

            if status.members.count > 1 {
                Section {
                    ChoiceStrip(
                        "Member",
                        selection: Binding(get: { status.member }, set: { member = $0 }),
                        options: status.members.map { ($0.id, $0.name) }
                    )
                    .sunroomRowOnPhone()
                }
            }

            overviewSection(status: status, summary: summary)
            HealthVitalsSection(series: vitals, failure: vitalsFailure) { await refreshVitals() }
            HealthSleepStagesSection(member: member, model: sleepStages)
            HealthBodyCompositionSection(member: member, model: bodyComposition)
            measurementsSection(status: status)

            if status.owner && (status.connected || !status.coverage.isEmpty) {
                Section {
                    if status.connected {
                        Button("Disconnect iPhone") { confirmDisconnect = true }
                            .sunroomRowOnPhone()
                    }
                    Button("Erase my Health archive", role: .destructive) { confirmErase = true }
                        .sunroomRowOnPhone()
                } footer: {
                    Text(
                        "Disconnecting stops updates. Saved history remains shared until you erase it."
                    )
                }
                .disabled(busy)
            }
        }
        .sunroomListCanvas()
        .cubbyScreen()
    }

    @ViewBuilder private func overviewSection(status: HealthStatus, summary: HealthArchiveSummary)
        -> some View
    {
        let badge = summary.statusBadge
        Section {
            LabeledContent {
                StatusPill(text: badge.text, tone: badge.tone, symbol: badge.icon)
            } label: {
                Label("Apple Health", icon: .health)
                    .foregroundStyle(CubbyTokens.foreground)
            }
            .sunroomRowOnPhone()

            if summary.connected {
                HealthSyncStatusBlock(
                    summary: summary,
                    serverNarrative: status.presentation?.narrative,
                    continuation: continuation
                )
                .sunroomRowOnPhone()
            }

            HealthMetricsStrip(summary: summary)
                .sunroomRowOnPhone()

            if status.owner {
                #if os(iOS)
                    HealthConnectionControls(
                        status: status,
                        snapshot: liveSnapshot,
                        refresh: { await refresh(silent: true) }
                    )
                #else
                    Text("Manage Apple Health access and sync in Cubby on your iPhone.")
                        .font(.subheadline)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .sunroomRowOnPhone()
                #endif
            }
        } footer: {
            Text(
                "Cubby saves history and updates you allow to your household archive, including sensitive records. Apple Health access is read-only."
            )
        }
    }

    @ViewBuilder private func measurementsSection(status: HealthStatus) -> some View {
        let coverageByType = Dictionary(uniqueKeysWithValues: status.coverage.map { ($0.type, $0) })
        let presentationByType = Dictionary(
            uniqueKeysWithValues: (status.presentation?.measurements ?? []).map { ($0.type, $0) })
        let liveByType =
            liveProgress.flatMap { progress in
                status.connected && progress.isRunning && progress.generation == status.generation
                    ? progress.typesByIdentifier : nil
            } ?? [:]
        let known = Set(status.types).union(coverageByType.keys).union(presentationByType.keys)
        let query = filter.trimmingCharacters(in: .whitespacesAndNewlines)
        let titleFor: (String) -> String = { type in
            presentationByType[type]?.title ?? HealthPresentation.measurementTitle(type)
        }
        let empty = known.filter {
            (presentationByType[$0]?.count ?? coverageByType[$0]?.count ?? 0) == 0
        }
        let types = known.filter {
            query.isEmpty
                ? (showAll || !empty.contains($0))
                : titleFor($0).localizedCaseInsensitiveContains(query)
        }.sorted {
            let lhs = presentationByType[$0]?.count ?? coverageByType[$0]?.count ?? 0
            let rhs = presentationByType[$1]?.count ?? coverageByType[$1]?.count ?? 0
            if lhs != rhs { return lhs > rhs }
            return titleFor($0) < titleFor($1)
        }
        let hasHiddenIssues =
            query.isEmpty && !showAll && !empty.isEmpty
            && status.checks.contains {
                empty.contains($0.type)
                    && ($0.state == .failed || $0.state == .unavailable || $0.state == .waitingForUnlock)
            }

        Section {
            if hasHiddenIssues {
                Label(
                    "Some empty measurements couldn’t sync. Show all to review them.",
                    icon: .warning
                )
                .font(.caption)
                .foregroundStyle(CubbyTokens.warningInk)
                .sunroomRowOnPhone()
            }

            if query.isEmpty && !empty.isEmpty {
                Button(
                    showAll
                        ? "Hide empty measurements"
                        : "Show all measurements (\(empty.count) empty)"
                ) {
                    showAll.toggle()
                }
                .sunroomRowOnPhone()
            }

            if types.isEmpty {
                Text(query.isEmpty ? "No measurements synced yet." : "No matching measurements.")
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                    .sunroomRowOnPhone()
            } else {
                ForEach(types, id: \.self) { type in
                    let coverage = coverageByType[type]
                    let presentation = presentationByType[type]
                    let liveType = liveByType[type]
                    NavigationLink {
                        HealthMeasurementDetailView(
                            type: type,
                            member: status.member,
                            coverage: coverage,
                            presentation: presentation,
                            liveType: liveType
                        )
                    } label: {
                        HealthMeasurementRow(
                            type: type,
                            coverage: coverage,
                            presentation: presentation,
                            liveType: liveType
                        )
                    }
                    .sunroomRowOnPhone()
                }
            }
        } header: {
            Text(query.isEmpty ? "Measurements" : "Matching measurements (\(types.count))")
        }
    }

    #if os(iOS)
        private func observeLocalSync() async {
            var lastRefreshAt: Date = .distantPast
            var lastSignature: Int?
            var wasRefreshing = false

            for await update in await HealthSyncEngine.shared.statusUpdates() {
                guard !Task.isCancelled else { return }
                let progress = HealthLiveSyncProgress(snapshot: update)
                let finished = wasRefreshing && !update.isRefreshing
                wasRefreshing = update.isRefreshing
                liveSnapshot = update
                liveProgress = progress

                guard update.isRunning, let currentStatus = status,
                    currentStatus.connected, update.scope?.generation == currentStatus.generation
                else { continue }

                if finished {
                    lastRefreshAt = .now
                    lastSignature = progress.progressSignature
                    await refresh(silent: true)
                    continue
                }

                guard update.isRefreshing else { continue }
                let signature = progress.progressSignature
                let elapsed = Date.now.timeIntervalSince(lastRefreshAt)
                let minInterval: TimeInterval = lastSignature == nil ? 3 : 10
                if signature != lastSignature && elapsed >= minInterval {
                    lastRefreshAt = .now
                    lastSignature = signature
                    await refresh(silent: true)
                }
            }
        }
    #endif

    private func refresh(silent: Bool) async {
        let requested = member
        statusGeneration += 1
        let generation = statusGeneration
        if !silent {
            loadError = nil
            refreshError = nil
        }
        do {
            let result = try await model.client.healthStatus(.init(member: requested))
            guard member == requested, generation == statusGeneration, !Task.isCancelled else { return }
            status = result
            loadError = nil
            refreshError = nil
        } catch {
            guard !error.isCancellation, member == requested, generation == statusGeneration else { return }
            let diagnostic = model.handleInlineError(error, context: "health.status")
            if status == nil {
                loadError = diagnostic
            } else if !silent {
                refreshError = diagnostic
            }
        }
    }

    private func disconnect(erase: Bool) async {
        guard status?.owner == true, !busy else { return }
        busy = true
        defer { busy = false }
        let requested = member
        let client = model.client
        disconnectFailure = nil
        do {
            _ = try await client.disconnectHealth(.init(erase: erase))
            if erase, member == requested {
                statusGeneration += 1
                status = nil
                sleepStages.reset()
                bodyComposition.reset()
            }
            await client.invalidatePlotCatalogCache()
            #if os(iOS)
                await HealthSyncCoordinator.shared.stop()
            #endif
            await refresh(silent: false)
        } catch {
            guard !error.isCancellation else { return }
            Diagnostics.report(error, context: erase ? "health.erase" : "health.disconnect")
            if member == requested {
                disconnectFailure = (erase, error.userMessage)
            }
        }
    }
}

/// What the sync is doing now, how far the history import has come, how long is left, what
/// comes next, and how fresh the archive is.
private struct HealthSyncStatusBlock: View {
    let summary: HealthArchiveSummary
    let serverNarrative: HealthSyncNarrativePresentation?
    let continuation: HealthImportContinuation

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { context in
            let story = HealthSyncNarrative(
                summary: summary, serverNarrative: serverNarrative, continuation: continuation,
                now: context.date)
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(story.title)
                    .font(.cubbyTitle)
                    .foregroundStyle(CubbyTokens.foreground)
                if let fraction = summary.progressFraction, let headline = summary.progressHeadline {
                    ProgressMeter(fraction: fraction, label: headline)
                }
                if let runLine = story.runLine {
                    Text(runLine)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(
                            summary.isSyncing ? CubbyTokens.foregroundSecondary : CubbyTokens.warningInk
                        )
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let etaLine = story.etaLine, !etaLine.isEmpty {
                    Text(etaLine)
                        .font(.subheadline.weight(.medium).monospacedDigit())
                        .foregroundStyle(CubbyTokens.foreground)
                }
                if let nowLine = story.nowLine {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        LoadingIndicator.spinner(
                            label: "Syncing", controlSize: .mini, hiddenFromAccessibility: true)
                        Text(nowLine)
                            .lineLimit(2)
                    }
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                ForEach(
                    [story.nextLine, story.freshnessLine, story.keepOpenLine].compactMap { $0 }, id: \.self
                ) { line in
                    Text(line)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
                if let attention = summary.attentionSummary {
                    Text(attention)
                        .font(.caption)
                        .foregroundStyle(
                            summary.hasIssues || summary.incompleteTypes > 0
                                ? CubbyTokens.warningInk : CubbyTokens.graphiteSecondary
                        )
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.vertical, CubbyTokens.Space.xs)
            .accessibilityElement(children: .combine)
        }
    }
}

private struct HealthMetricsStrip: View {
    let summary: HealthArchiveSummary

    private var oldestSampleText: String {
        summary.oldestSample.map { DatePresentation.format($0, as: .dateShort) } ?? "None yet"
    }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .top, spacing: CubbyTokens.Space.lg) {
                metric(label: "Samples", value: summary.totalSamples.formatted(.number))
                metric(
                    label: SharedCopy.Health.withData,
                    value: summary.measurementsWithSamples.formatted(.number))
                metric(label: "Oldest sample", value: oldestSampleText)
                Spacer(minLength: 0)
            }
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                HStack(alignment: .top, spacing: CubbyTokens.Space.lg) {
                    metric(label: "Samples", value: summary.totalSamples.formatted(.number))
                    metric(
                        label: SharedCopy.Health.withData,
                        value: summary.measurementsWithSamples.formatted(.number))
                }
                metric(label: "Oldest sample", value: oldestSampleText)
            }
        }
        .padding(.vertical, CubbyTokens.Space.xs)
    }

    private func metric(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label)
                .font(.cubbyLabel)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            Text(value)
                .font(.cubbyData.weight(.medium))
                .foregroundStyle(CubbyTokens.foreground)
        }
        .accessibilityElement(children: .combine)
    }
}

private struct HealthMeasurementRow: View {
    let type: String
    let coverage: HealthStatusCoverageItem?
    let presentation: HealthMeasurementPresentation?
    let liveType: HealthLiveTypeSnapshot?

    var body: some View {
        TimelineView(.periodic(from: .now, by: 60)) { context in
            let rowState = HealthMeasurementRowState(
                presentation: presentation,
                liveType: liveType
            )
            let count =
                (presentation?.count ?? coverage?.count).map { max(0, Int($0.rounded())) }
            let icon = presentation.flatMap { CubbyIcon(rawValue: $0.icon) } ?? .activity
            let title = presentation?.title ?? HealthPresentation.measurementTitle(type)

            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
                    HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.xs) {
                        Image(icon)
                            .font(.caption)
                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                            .accessibilityHidden(true)
                        Text(title)
                            .font(.cubbyTitle)
                            .foregroundStyle(CubbyTokens.foreground)
                    }
                    Spacer(minLength: CubbyTokens.Space.sm)
                    if let count {
                        Text(count, format: .number)
                            .font(.cubbyData)
                            .foregroundStyle(
                                count > 0 ? CubbyTokens.foregroundSecondary : CubbyTokens.graphiteSecondary
                            )
                    }
                }

                if let span = rowState.dateSpan {
                    Text(span)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(CubbyTokens.foregroundSecondary)
                }

                HStack(spacing: CubbyTokens.Space.xs) {
                    if rowState.isSyncing {
                        LoadingIndicator.spinner(
                            label: "Syncing", controlSize: .mini, hiddenFromAccessibility: true)
                    }
                    Text(statusLine(rowState, now: context.date))
                        .font(.caption)
                        .foregroundStyle(
                            rowState.tone == .warning
                                ? CubbyTokens.warningInk : CubbyTokens.graphiteSecondary
                        )
                }

                if let earliestAuthorized = rowState.earliestAuthorized {
                    Text("Access from \(DatePresentation.format(earliestAuthorized, as: .dateShort))")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }
            .padding(.vertical, CubbyTokens.Space.xs)
        }
    }

    private func statusLine(_ state: HealthMeasurementRowState, now: Date) -> String {
        guard !state.isSyncing, let checkedAt = state.checkedAt else {
            return state.label
        }
        return "\(state.label) · \(HealthPresentation.relativeCheckedText(checkedAt, now: now))"
    }
}
