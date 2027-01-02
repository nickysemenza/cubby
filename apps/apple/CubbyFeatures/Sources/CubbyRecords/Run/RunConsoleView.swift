import CubbyAPI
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
/// One screen-owned `RunScreenState` holds polling (`ReportBatchModel`), the shared
/// `ReportBatchStore`, photo grouping (`RunConsoleSession`), and `availableCommands` execution
/// via `run.command`. Scrolling a section off screen never stops progress, switching runs drops
/// the old session cleanly, and a poll tick never fans out into a full record refresh. Runs have
/// no Edit action.
package struct RunConsoleView: View {
    package let runID: String
    private let isPreview: Bool

    @Environment(AppModel.self) private var appModel
    @State private var screen: RunScreenState
    @State private var detailRefreshToken = 0
    @State private var showingRunEvidence = false
    @State private var pageMenu = RecordPageMenu()
    #if os(iOS)
        @State private var showingConnections = false
    #endif

    package init(runID: String, previewSession: RunConsoleSession? = nil) {
        self.runID = runID
        isPreview = previewSession != nil
        _screen = State(
            initialValue: RunScreenState(runID: runID, previewSession: previewSession)
        )  // state-init-ok: screen-owned session
    }

    private var descriptor: EntityDescriptor { EntityCatalog[.run] }

    package var body: some View {
        // Switching runs draws nothing of the old one while the new one loads.
        let session = screen.session
        let row = screen.activeRunID == runID ? screen.composedRow() : nil
        let commands = row.map { RunCommand.decodeList(from: $0.raw) } ?? []
        Group {
            if let row {
                RecordPageContent(
                    descriptor: descriptor,
                    row: row,
                    relationSections: screen.relationSections,
                    connectedRecords: screen.connectedRecords,
                    quality: screen.quality,
                    runReportBatch: screen.batch,
                    runReportBatches: screen.reportBatches,
                    runSession: screen.session,
                    runCommands: commands,
                    busyRunCommandID: screen.busyCommandID,
                    runCommandError: screen.commandError,
                    runLoadError: screen.detailError,
                    runOpening: screen.opening,
                    onRunCommand: { trigger($0, session: session) },
                    onChanged: {
                        Task { await refreshRunRowAndSnapshot(session: session) }
                    },
                    onOpenConnections: { openConnections() },
                    menu: pageMenu
                )
                // The page's loads and open tab belong to one run.
                .id(runID)
            } else if let error = screen.session.error {
                LoadFailureView(title: "run", message: error) {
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
            ToolbarItem { RunEvidenceLink(runID: runID, section: RunEvidenceView.section(for: row)) }
            if let row {
                ToolbarItem {
                    Menu {
                        moreMenu(row: row, commands: commands, session: session)
                    } label: {
                        Label("More", icon: .more)
                    }
                    .accessibilityIdentifier("detail.run.more")
                }
            }
        }
        .environment(\.reportBatchStore, screen.reportBatches)
        .environment(\.detailRefreshToken, detailRefreshToken)
        .refreshControl {
            detailRefreshToken += 1
            await refreshCurrentRunReports()
        }
        .task(id: runID) { await follow() }
        // A poll tick never refreshes the whole record while the run is live. It refreshes photo
        // processing on photo runs, and the Run row + work snapshot when commands or status move.
        // The first batch counts: the run may have ended since the row was read.
        .onChange(of: screen.batch?.revision) { _, revision in
            guard let revision, revision > 0 else { return }
            let session = screen.session
            let batch = screen.batch
            Task {
                guard screen.session === session, screen.batch === batch else { return }
                await handlePollTick()
            }
        }
        .onChange(of: commands) { _, updated in screen.closeOutdatedConfirmation(offered: updated) }
        // Ordinary session refreshes leave actionRevision unchanged, so photo refreshes never loop
        // back into batch refreshes. Starting grouping makes the Run live again, resuming polling.
        .task(id: screen.session.actionRevision) {
            guard screen.session.actionRevision > 0, screen.session.snapshot?.purpose == .photoInventory,
                let batch = screen.batch
            else { return }
            await batch.refresh()
            if !Task.isCancelled, screen.batch === batch, batch.live { batch.restartPolling() }
        }
        .reloadsForEntityChanges(of: [.run]) {
            await refreshCurrentRunReports()
        }
        .confirmationDialog(
            screen.confirmingCommand?.label ?? "",
            isPresented: Binding(
                get: { screen.confirmingCommand != nil },
                set: { if !$0 { screen.confirmingCommand = nil } }),
            titleVisibility: .visible,
            presenting: screen.confirmingCommand
        ) { command in
            Button(command.label, role: command.tone == .destructive ? .destructive : nil) {
                guard screen.session === session, screen.confirmingCommand == command else { return }
                screen.confirmingCommand = nil
                Task { await runCommand(command, session: session) }
            }
        } message: { command in
            Text(command.description)
        }
        .sheet(isPresented: $showingRunEvidence) {
            NavigationStack {
                RunEvidenceView(
                    runID: runID, context: row?.title, section: RunEvidenceView.section(for: row))
            }
        }
        #if os(iOS)
            .connectionsPresentation(
                isPresented: $showingConnections,
                entity: EntityKey.run.rawValue,
                id: runID,
                context: row?.title)
        #endif
    }

    // MARK: More Menu (no Edit on runs)

    @ViewBuilder
    private func moreMenu(row: EntityRow, commands: [RunCommand], session: RunConsoleSession) -> some View {
        let menuCommands = RunCommandPlacement.partition(
            commands, presentation: session.snapshot?.presentation
        ).menu
        let nonDestructive = menuCommands.filter { $0.tone != .destructive }
        let destructive = menuCommands.filter { $0.tone == .destructive }

        if !nonDestructive.isEmpty {
            Section {
                ForEach(nonDestructive) { command in
                    Button {
                        trigger(command, session: session)
                    } label: {
                        Text(command.label)
                    }
                    .disabled(screen.busyCommandID != nil)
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
            Button("Copy shortcode", systemImage: CubbyIcon.copy.systemName) {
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

        RecordPageMenuItems(menu: pageMenu)

        if !destructive.isEmpty {
            Section {
                ForEach(destructive) { command in
                    Button(role: .destructive) {
                        trigger(command, session: session)
                    } label: {
                        Text(command.label)
                    }
                    .disabled(screen.busyCommandID != nil)
                    .accessibilityIdentifier("detail.run.more.\(command.id)")
                }
            }
        }
    }

    private func trigger(_ command: RunCommand, session: RunConsoleSession) {
        guard isCurrent(session), screen.canExecute(command, from: session) else { return }
        if command.confirm {
            screen.confirmingCommand = command
        } else {
            Task { await runCommand(command, session: session) }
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

    /// Drops any previous run's session, loads this run once, initializes screen-owned
    /// relations/sidecars, then holds the shared batched report poll for the entire screen
    /// lifetime so scrolling sections off never stops progress.
    private func follow() async {
        guard !isPreview else { return }
        screen.switchRun(to: runID)
        let session = screen.session
        await initialLoad()
        guard isCurrent(session) else { return }
        screen.reportBatches.currentMutationRevision = { [appModel] in
            appModel.entityMutationRevision
        }
        let batch = screen.reportBatches.batch(
            service: appModel.client,
            id: runID,
            shownStatus: screen.detail?.raw["status"]?.stringValue
                ?? screen.session.snapshot?.status.rawValue
        )
        screen.batch = batch
        if let aside = screen.reportBatches.closedEvidenceBatch(service: appModel.client, id: runID) {
            Task { await aside.loadOnce() }
        }
        await batch.hold()
    }

    private func initialLoad() async {
        let session = screen.session
        guard isCurrent(session) else { return }
        // Before the row: the page draws as soon as it has one, and loads the sections it is given.
        if screen.relationSections.isEmpty || screen.relationSections.first?.recordID != runID {
            screen.relationSections = RelationSectionModel.pageSections(
                of: descriptor, recordID: runID, client: appModel.client)
        }
        await refreshRunRowAndSnapshot(session: session)
        guard isCurrent(session) else { return }
        screen.recordOpeningIfKnown()
        if screen.connectedRecords?.source.id != runID, !descriptor.presentation.connectedViews.isEmpty {
            let preview = ConnectedRecordsPreviewModel(
                source: EntityRef(entity: .run, id: runID),
                client: appModel.client,
                allowedDirectRelations: descriptor.nativeConnectedDirectRelations
            )
            screen.connectedRecords = preview
            await preview.loadInitial()
        }
        if isCurrent(session), screen.quality?.subject.id != runID,
            DetailQualityModel.applies(to: descriptor),
            let detail = screen.detail
        {
            let q = DetailQualityModel(
                subject: EntityRef(entity: .run, id: runID), client: appModel.client)
            screen.quality = q
            await q.load(row: detail)
        }
    }

    private func handlePollTick() async {
        let session = screen.session
        guard isCurrent(session) else { return }
        await screen.handlePollTick(
            refreshPhoto: {
                await session.refresh(runID: runID, client: appModel.client)
                guard isCurrent(session) else { return }
                await session.autoStartGroupingWhenAnalyzed(runID: runID, client: appModel.client)
            },
            refreshRowOnly: {
                await refreshRunRowOnly()
            },
            refreshSnapshot: {
                await session.refresh(runID: runID, client: appModel.client)
            },
            refreshFinished: {
                detailRefreshToken += 1
                await screen.connectedRecords?.refresh()
                if isCurrent(session), let detail = screen.detail {
                    await screen.quality?.load(row: detail)
                }
            }
        )
    }

    private func refreshRunRowOnly() async {
        await screen.refreshDetail {
            try await appModel.client.row(descriptor, id: runID, nativePresentation: true)
        }
    }

    private func isCurrent(_ session: RunConsoleSession) -> Bool {
        !Task.isCancelled && screen.activeRunID == runID && screen.session === session
    }

    private func refreshCurrentRunReports() async {
        let session = screen.session
        await refreshRunRowAndSnapshot(session: session)
        guard isCurrent(session) else { return }
        await screen.batch?.refresh()
        guard isCurrent(session) else { return }
        await screen.reportBatches.refreshLoadedSecondary(id: runID)
    }

    private func refreshRunRowAndSnapshot(session: RunConsoleSession) async {
        guard isCurrent(session) else { return }
        async let rowLoad: Void = refreshRunRowOnly()
        async let snapshotLoad: Void = session.refresh(runID: runID, client: appModel.client)
        _ = await (rowLoad, snapshotLoad)
        guard isCurrent(session) else { return }
        await session.autoStartGroupingWhenAnalyzed(runID: runID, client: appModel.client)
    }

    private func runCommand(_ command: RunCommand, session: RunConsoleSession) async {
        guard isCurrent(session), screen.canExecute(command, from: session) else { return }
        screen.busyCommandID = command.id
        screen.commandError = nil
        defer {
            if screen.session === session { screen.busyCommandID = nil }
        }
        do {
            let outcome = try await RunCommandRunner.execute(
                runID: runID, command: command, service: appModel.client)
            defer { appModel.recordEntityMutation(keys: [.run]) }
            guard isCurrent(session) else { return }
            if let successorID = outcome.successorID {
                appModel.navigator.openRecord(RecordSelection(key: .run, id: successorID))
            } else {
                await refreshRunRowAndSnapshot(session: session)
                guard isCurrent(session), let batch = screen.batch else { return }
                await batch.refresh()
                if isCurrent(session), batch.live { batch.restartPolling() }
            }
        } catch  where Task.isCancelled || error.isCancellation {
        } catch {
            Diagnostics.report(error, context: "run.command")
            if isCurrent(session) { screen.commandError = error.userMessage }
        }
    }
}

#if os(iOS)
    extension View {
        func connectionsPresentation(
            isPresented: Binding<Bool>, entity: String, id: String, context: String?
        ) -> some View {
            fullScreenCover(isPresented: isPresented) {
                NavigationStack {
                    HostedWorkspaceView(
                        surface: .connections(entity: entity, id: id),
                        title: "Connections",
                        context: context)
                }
            }
        }
    }
#endif
