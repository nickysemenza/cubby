import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI

/// A Run's detail screen, drawn through the shared planner-driven `RecordPageContent` shell so
/// Runs gain the Action bar, More menu, fields, and responsive iPhone / iPad / Mac layout.
///
/// One screen-owned session holds polling (`ReportBatchModel`), the shared `ReportBatchStore`,
/// photo grouping (`RunConsoleSession`), and `availableCommands` execution via `run.command`.
/// Scrolling a section off screen never stops progress, and a poll tick never fans out into a
/// full record refresh. Runs have no Edit action.
package struct RunConsoleView: View {
    package let runID: String
    private let isPreview: Bool

    @Environment(AppModel.self) private var appModel
    @State private var session: RunConsoleSession
    @State private var reportBatches = ReportBatchStore()
    @State private var batch: ReportBatchModel?
    /// The generic Run read supplying fields, state, lines, AI summary and `availableCommands`.
    @State private var detail: EntityRow?
    @State private var relationSections: [RelationSectionModel] = []
    @State private var connectedRecords: ConnectedRecordsPreviewModel?
    @State private var quality: DetailQualityModel?
    @State private var detailRefreshToken = 0
    /// Opening order fixed once on first load so finishing does not reorder the page mid-visit.
    @State private var opening: DetailPagePlanner.Opening?
    @State private var busyCommandID: String?
    @State private var commandError: String?
    @State private var confirmingCommand: RunCommand?
    @State private var showingRunEvidence = false
    @State private var pageMoreItems: [DetailPagePlanner.MoreItem] = []
    @State private var revealSectionID: String?
    @State private var openTabID: String?
    @State private var creatingRelation: RelationSectionModel?
    #if os(iOS)
        @State private var showingConnections = false
    #endif

    package init(runID: String, previewSession: RunConsoleSession? = nil) {
        self.runID = runID
        isPreview = previewSession != nil
        _session = State(
            initialValue: previewSession
                ?? RunConsoleSession(reportDiagnostic: { error, context in
                    Diagnostics.report(error, context: context)
                }))  // state-init-ok: fixture
    }

    private var descriptor: EntityDescriptor { EntityCatalog[.run] }

    /// Composes the Run row from the generic detail read, live snapshot, and polled batch status
    /// without mutating or dropping `availableCommands`.
    private func composedRow() -> EntityRow? {
        guard detail != nil || session.snapshot != nil else { return nil }
        var values = detail?.raw.objectValue ?? [:]
        if let snapshot = session.snapshot {
            for (key, value) in snapshot.raw.objectValue ?? [:] {
                if key == "availableCommands", value == .null { continue }
                values[key] = value
            }
            values["purpose"] = .string(snapshot.purpose.rawValue)
            values["status"] = .string(batch?.status ?? snapshot.status.rawValue)
        } else if let liveStatus = batch?.status {
            values["status"] = .string(liveStatus)
        }
        values["id"] = .string(runID)
        let raw = JSONValue.object(values)
        let title =
            detail?.title
            ?? descriptor.field("purpose").flatMap {
                EntityFieldValue.text(in: raw, field: $0, surface: "detail")
            }
            ?? descriptor.singular
        return EntityRow(
            id: runID,
            title: title,
            subtitle: detail?.subtitle,
            imageURL: detail?.imageURL,
            raw: raw)
    }

    private func availableCommands(in row: EntityRow) -> [RunCommand] {
        let fromDetail = detail.map { RunCommand.decodeList(from: $0.raw) } ?? []
        if !fromDetail.isEmpty { return fromDetail }
        return RunCommand.decodeList(from: row.raw)
    }

    package var body: some View {
        let row = composedRow()
        let commands = row.map(availableCommands(in:)) ?? []
        Group {
            if let row {
                RecordPageContent(
                    descriptor: descriptor,
                    row: row,
                    requestedID: runID,
                    relationSections: relationSections,
                    connectedRecords: connectedRecords,
                    quality: quality,
                    reportBatch: batch,
                    reportBatchStore: reportBatches,
                    runSession: session,
                    runCommands: commands,
                    busyRunCommandID: busyCommandID,
                    runCommandError: commandError,
                    runOpening: opening,
                    onRunCommand: { command in
                        Task { await runCommand(command) }
                    },
                    onChanged: {
                        Task { await refreshRunRowAndSnapshot() }
                    },
                    onAction: nil,
                    actionsBusy: busyCommandID != nil,
                    onAddPhoto: nil,
                    onEdit: nil,
                    onCreateRelation: { creatingRelation = $0 },
                    onOpenConnections: { openConnections() },
                    onMoreItemsChanged: { pageMoreItems = $0 },
                    externalRevealSectionID: $revealSectionID,
                    externalOpenTabID: $openTabID
                )
            } else if let error = session.error {
                LoadFailureView(title: "Couldn’t load run", message: error) {
                    await initialLoad()
                }
            } else {
                LoadingIndicator.screen(label: "Loading run")
            }
        }
        .cubbyScreen()
        .accessibilityIdentifier("run.console")
        #if os(iOS)
            .navigationTitle(descriptor.singular)
            .navigationBarTitleDisplayMode(.inline)
        #else
            .navigationTitle(row?.title ?? descriptor.singular)
            .navigationSubtitle(row == nil ? "" : descriptor.singular)
        #endif
        .toolbar {
            ToolbarItem { RunEvidenceLink(runID: runID) }
            if let row {
                ToolbarItem {
                    Menu {
                        moreMenu(row: row, commands: commands)
                    } label: {
                        Label("More", icon: .more)
                    }
                    .accessibilityIdentifier("detail.run.more")
                }
            }
        }
        .environment(\.reportBatchStore, reportBatches)
        .environment(\.detailRefreshToken, detailRefreshToken)
        .refreshControl {
            detailRefreshToken += 1
            await refreshRunRowAndSnapshot()
            await batch?.refresh()
        }
        .task(id: runID) { await follow() }
        // A poll tick never refreshes the whole record (relations/quality/activity). It refreshes
        // photo processing on photo runs and reloads only the lightweight Run row if status moved
        // so `availableCommands` and its revision stay current.
        .onChange(of: batch?.revision) { _, revision in
            guard (revision ?? 0) > 1 else { return }
            Task { await handlePollTick() }
        }
        .onChange(of: commands) { _, updated in
            if RunCommandRunner.shouldCloseConfirmation(confirming: confirmingCommand, available: updated) {
                confirmingCommand = nil
            }
        }
        // Ordinary session refreshes leave actionRevision unchanged, so photo refreshes never loop
        // back into batch refreshes. Starting grouping makes the Run live again, resuming polling.
        .task(id: session.actionRevision) {
            guard session.actionRevision > 0, session.snapshot?.purpose == .photoInventory,
                let batch
            else { return }
            await batch.refresh()
            if batch.live { batch.restartPolling() }
        }
        .reloadsForEntityChanges(of: [.run]) {
            await refreshRunRowAndSnapshot()
            await batch?.refresh()
        }
        .confirmationDialog(
            confirmingCommand?.label ?? "",
            isPresented: Binding(
                get: { confirmingCommand != nil },
                set: { if !$0 { confirmingCommand = nil } }),
            titleVisibility: .visible,
            presenting: confirmingCommand
        ) { command in
            Button(command.label, role: command.tone == .destructive ? .destructive : nil) {
                confirmingCommand = nil
                Task { await runCommand(command) }
            }
        } message: { command in
            Text(command.description)
        }
        .sheet(isPresented: $showingRunEvidence) {
            NavigationStack {
                RunEvidenceView(runID: runID, context: row?.title)
            }
        }
        #if os(iOS)
            .fullScreenCover(isPresented: $showingConnections) {
                NavigationStack {
                    HostedWorkspaceView(
                        surface: .connections(entity: EntityKey.run.rawValue, id: runID),
                        title: "Connections",
                        context: row?.title)
                }
            }
        #endif
        .sheet(item: $creatingRelation) { section in
            EntityEditorSheet(
                key: section.target.key,
                mode: .create(prefill: section.createPrefill),
                createFields: section.createFields
            ) { _ in
                Task {
                    await section.list.refresh()
                    await section.loadConnectionEvidence()
                }
            }
            .environment(appModel)
        }
    }

    // MARK: More Menu (no Edit on runs)

    @ViewBuilder
    private func moreMenu(row: EntityRow, commands: [RunCommand]) -> some View {
        let nonDestructive = commands.filter { $0.tone != .destructive }
        let destructive = commands.filter { $0.tone == .destructive }

        if !nonDestructive.isEmpty {
            Section {
                ForEach(nonDestructive) { command in
                    Button {
                        triggerMoreCommand(command)
                    } label: {
                        Text(command.label)
                    }
                    .disabled(busyCommandID != nil)
                    .accessibilityIdentifier("detail.run.more.\(command.id)")
                }
            }
        }

        Section {
            Button("Transcript, logs and AI usage", systemImage: CubbyIcon.evidence.systemName) {
                showingRunEvidence = true
            }
            #if os(iOS)
                Button("Open connections", systemImage: CubbyIcon.maximize.systemName) {
                    showingConnections = true
                }
            #else
                ConnectionsWorkspaceLink(
                    entity: EntityKey.run.rawValue, recordID: runID, recordTitle: row.title)
            #endif
        }

        Section {
            Button("Copy link", systemImage: CubbyIcon.link.systemName) {
                Clipboard.copy(appModel.webHandoff.url(.record(key: .run, id: runID)).absoluteString)
            }
            Button("Copy shortcode", systemImage: CubbyIcon.number.systemName) {
                Clipboard.copy(runID)
            }
            ShareLink(item: appModel.webHandoff.url(.record(key: .run, id: runID))) {
                Label("Share", icon: .share)
            }
        }

        Section {
            OpenOnWebButton(target: .record(key: .run, id: runID), label: "Open on web")
            ForEach(NativePresentationCoverage.recordHandoffs(descriptor, row: row), id: \.label) {
                handoff in
                OpenOnWebButton(target: handoff.target(key: .run, id: runID), label: handoff.label)
            }
        }

        let sections = pageMoreItems.compactMap { item -> (String, String)? in
            if case .section(let id, let title) = item { return (id, title) }
            return nil
        }
        if !sections.isEmpty || pageMoreItems.contains(.all) {
            Section("Sections") {
                ForEach(sections, id: \.0) { id, title in
                    Button(title) { openTabID = id }
                }
                if pageMoreItems.contains(.all) {
                    Button("All sections") { openTabID = "__all__" }
                }
            }
        }

        if !destructive.isEmpty {
            Section {
                ForEach(destructive) { command in
                    Button(role: .destructive) {
                        triggerMoreCommand(command)
                    } label: {
                        Text(command.label)
                    }
                    .disabled(busyCommandID != nil)
                    .accessibilityIdentifier("detail.run.more.\(command.id)")
                }
            }
        }
    }

    private func triggerMoreCommand(_ command: RunCommand) {
        if command.confirm {
            confirmingCommand = command
        } else {
            Task { await runCommand(command) }
        }
    }

    private func openConnections() {
        #if os(iOS)
            showingConnections = true
        #else
            appModel.navigator.push(.graph(EntityRef(entity: .run, id: runID)))
        #endif
    }

    // MARK: Lifecycle & Screen-Owned Session

    /// Loads the Run once, initializes screen-owned relations/sidecars, then holds the shared
    /// batched report poll for the entire screen lifetime so scrolling sections off never stops
    /// progress.
    private func follow() async {
        guard !isPreview else { return }
        await initialLoad()
        let batch = reportBatches.batch(
            service: appModel.client,
            id: runID,
            shownStatus: detail?.raw["status"]?.stringValue ?? session.snapshot?.status.rawValue
        )
        self.batch = batch
        await batch.hold()
    }

    private func initialLoad() async {
        await refreshRunRowAndSnapshot()
        if opening == nil {
            let status =
                batch?.status
                ?? session.snapshot?.status.rawValue
                ?? detail?.raw["status"]?.stringValue
                ?? ""
            opening = SharedConstants.activeRunStatuses.contains(status) ? .live : .finished
        }
        if relationSections.isEmpty || relationSections.first?.recordID != runID {
            relationSections = RelationSectionModel.pageSections(
                of: descriptor, recordID: runID, client: appModel.client)
        }
        if connectedRecords?.source.id != runID, !descriptor.presentation.connectedViews.isEmpty {
            let preview = ConnectedRecordsPreviewModel(
                source: EntityRef(entity: .run, id: runID), client: appModel.client)
            connectedRecords = preview
            await preview.loadInitial()
        }
        if quality?.subject.id != runID, DetailQualityModel.applies(to: descriptor), let detail {
            let q = DetailQualityModel(
                subject: EntityRef(entity: .run, id: runID), client: appModel.client)
            quality = q
            await q.load(row: detail)
        }
    }

    /// Lightweight poll handler: never invalidates relations, quality, or activity.
    private func handlePollTick() async {
        let shown = detail?.raw["status"]?.stringValue
        let polledStatus = batch?.status
        if session.snapshot?.purpose == .photoInventory {
            await session.refresh(runID: runID, client: appModel.client)
            guard !Task.isCancelled else { return }
            await session.autoStartGroupingWhenAnalyzed(runID: runID, client: appModel.client)
        }
        if polledStatus != nil && polledStatus != shown {
            await refreshRunRowOnly()
            batch?.shownStatus = detail?.raw["status"]?.stringValue ?? polledStatus
        }
    }

    private func refreshRunRowOnly() async {
        do {
            let row = try await appModel.client.row(descriptor, id: runID)
            try Task.checkCancellation()
            if let row { detail = row }
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "run.console.detail")
        }
    }

    private func refreshRunRowAndSnapshot() async {
        await refreshRunRowOnly()
        guard !Task.isCancelled else { return }
        await session.refresh(runID: runID, client: appModel.client)
        guard !Task.isCancelled else { return }
        await session.autoStartGroupingWhenAnalyzed(runID: runID, client: appModel.client)
    }

    private func runCommand(_ command: RunCommand) async {
        guard busyCommandID == nil else { return }
        busyCommandID = command.id
        commandError = nil
        defer { busyCommandID = nil }
        do {
            let outcome = try await RunCommandRunner.execute(
                runID: runID, command: command, service: appModel.client)
            if let successorID = outcome.successorID {
                appModel.navigator.openRecord(RecordSelection(key: .run, id: successorID))
            } else {
                await refreshRunRowAndSnapshot()
                await batch?.refresh()
                if batch?.live == true { batch?.restartPolling() }
            }
            appModel.recordEntityMutation(keys: [.run])
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "run.command")
            commandError = error.userMessage
        }
    }
}
