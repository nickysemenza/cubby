import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import CubbyRecordWorkflows
import SwiftUI
import UserNotifications

/// One bulk-upload surface for adding a photo selection to a photo-inventory import run.
/// Presented like `PhotoAssignSheet`'s `PhotoSelectionBatch`: the caller builds `flow` once per
/// batch and owns it, rather than seeding it from this view's own `@State` (apps/apple/AGENTS.md,
/// "Traps that cost real time" — a re-presented `.sheet(item:)` can otherwise show stale state).
struct PhotoImportRunSheet: View {
    let items: [PhotoSelectionItem]
    @Bindable var flow: PhotoImportRunFlow
    let onDone: (RunShortcode) -> Void

    @Environment(AppModel.self) private var appModel
    @Environment(\.dismiss) private var dismiss
    @State private var pickingOwner = false
    @State private var pickingLocation = false

    var body: some View {
        NavigationStack {
            content
                #if os(iOS)
                    .safeAreaBar(edge: .bottom) {
                        if case .choosingRun = flow.step {
                            startNewRunButton
                            .padding(.horizontal, CubbyTokens.Space.md)
                            .padding(.vertical, CubbyTokens.Space.sm)
                        }
                    }
                #endif
                .navigationTitle("Add to import run")
                #if os(iOS)
                    .navigationBarTitleDisplayMode(.inline)
                #endif
                .toolbar { toolbar }
        }
        .nativeSheet(.photoImport)
        .task { await flow.loadOpenRuns(client: appModel.client) }
        .onAppActivation { await flow.refreshNotificationPermission() }
        .sheet(isPresented: $pickingOwner) {
            EntityPickerSheet(
                target: .ledgerParty, selected: [flow.selectedOwnerID].compactMap { $0 }
            ) { picks in
                guard let owner = picks.first else { return }
                flow.selectedOwnerID = owner.id
            }
        }
        .sheet(isPresented: $pickingLocation) {
            EntityPickerSheet(
                target: .location, selected: [flow.selectedLocationID?.rawValue].compactMap { $0 }
            ) {
                picks in
                guard let location = picks.first else { return }
                flow.selectedLocationID = LocationCode(location.id)
            }
        }
    }

    @ViewBuilder private var content: some View {
        switch flow.step {
        case .choosingRun:
            choosingRunView
        case .preparing(let completed, let total):
            preparingView(completed, total)
        case .preparationNeedsAttention:
            preparationFailuresView
        case .running:
            RunningView(session: flow.session, onRetryUpload: flow.retryFailedUploads)
        }
    }

    private var preparationFailuresView: some View {
        List {
            Section("Photos need attention") {
                if let error = flow.prepareError {
                    Text(error).foregroundStyle(CubbyTokens.destructive).textSelection(.enabled)
                }
                ForEach(flow.failedPreparationItems) { item in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(item.importFilename)
                        if let error = flow.preparationErrors[item.id] {
                            Text(error).foregroundStyle(CubbyTokens.destructive).textSelection(.enabled)
                        }
                        Button("Retry this photo") { flow.retryPreparation(item.id) }
                    }
                }
                ForEach(flow.unavailablePreparationItems) { item in
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(item.entry.filename ?? "Unavailable photo")
                        Text(item.error).foregroundStyle(CubbyTokens.destructive).textSelection(.enabled)
                    }
                }
                if flow.prepareError != nil || !flow.unavailablePreparationItems.isEmpty {
                    Button("Retry recovery") { flow.retryRecovery() }
                }
            }
            Section {
                if !flow.failedPreparationItems.isEmpty {
                    Button("Retry failed photos") { flow.retryPreparation() }
                }
                Button("Continue without failed photos") { flow.continueWithoutPreparationFailures() }
                    .disabled(!flow.canContinuePreparation)
            } footer: {
                Text("Failed photos stay selected. Continuing imports only the photos that are ready.")
            }
        }
    }

    private var importTitle: String { "Import \(items.count) photo\(items.count == 1 ? "" : "s")" }

    /// The phone's fixed bottom action. Mac uses the toolbar's default action instead.
    private var startNewRunButton: some View {
        Button {
            flow.startNewRun(items: items)
        } label: {
            Label(importTitle, icon: .share)
                .frame(maxWidth: .infinity)
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.large)
        .disabled(items.isEmpty)
        .accessibilityIdentifier("photos.run.startNew")
    }

    private var choosingRunView: some View {
        Form {
            if items.isEmpty {
                Section {
                    Label("No photos selected", icon: .photos)
                    Text("Go back and select the photos to import.")
                        .font(.caption).foregroundStyle(.secondary)
                }
            }
            if let error = flow.prepareError {
                Section {
                    Label(error, icon: .warning)
                        .foregroundStyle(CubbyTokens.destructive)
                }
            }
            Section {
                Button {
                    pickingOwner = true
                } label: {
                    LabeledContent("Owner") {
                        if let id = flow.selectedOwnerID {
                            StoredRecordSelection(id: id, entity: .ledgerParty)
                        } else {
                            Text("You (signed-in member)")
                        }
                    }
                }
                .accessibilityIdentifier("photos.run.owner")
                Toggle("I own these items now", isOn: $flow.ownsItemsNow)
                    .accessibilityIdentifier("photos.run.owned")
                if flow.ownsItemsNow {
                    Button {
                        pickingLocation = true
                    } label: {
                        LabeledContent("Storage location") {
                            if let id = flow.selectedLocationID {
                                StoredRecordSelection(id: id.rawValue, entity: .location)
                            } else {
                                Text("Choose later on web")
                            }
                        }
                    }
                    .accessibilityIdentifier("photos.run.location")
                    Text(
                        "Location is optional now. Nothing is added to inventory until you review and approve."
                    )
                    .font(.caption).foregroundStyle(.secondary)
                }
                DisclosureGroup("Import options") {
                    Picker("Process with", selection: $flow.usesExternalProcessor) {
                        Text("Cubby / Pi").tag(false)
                        Text("Claude / Codex").tag(true)
                    }
                    .accessibilityIdentifier("photos.run.processor")
                }
                Toggle(
                    "Notify me for this import",
                    isOn: Binding(
                        get: { flow.notifyWhenReady }, set: { flow.setNotificationPreference($0) }))
                LabeledContent(
                    "Notifications",
                    value: NotificationSystemPermission.label(flow.notificationPermission))
                if flow.notifyWhenReady && flow.notificationPermission == .denied {
                    Text("This import can't alert you while notifications are off. Your choice is kept.")
                        .font(.caption).foregroundStyle(.secondary)
                    Button("Open System Settings", systemImage: CubbyIcon.externalLink.systemName) {
                        NotificationSystemPermission.openSystemSettings()
                    }
                    .accessibilityIdentifier("photos.run.notificationSystemSettings")
                }
                if let error = flow.notificationError {
                    Text(error).foregroundStyle(CubbyTokens.destructive)
                }
                DisclosureGroup("Add a note") {
                    TextField("Notes for this batch", text: $flow.notes, axis: .vertical)
                }
            } header: {
                Text("New run")
            } footer: {
                if !items.isEmpty {
                    Text(
                        "\(items.count) photo\(items.count == 1 ? "" : "s") will upload. The agent will propose item groups for you to review before anything is created."
                    )
                }
            }
            if flow.loadingRuns {
                Section { LoadingIndicator(label: "Loading open runs").controlSize(.small) }
            } else if !flow.openRuns.isEmpty {
                Section("Open runs") {
                    Text(
                        "Adding photos to a Cubby / Pi run replaces all unapproved groups and edits. Approved items are retained."
                    )
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    ForEach(flow.openRuns) { row in
                        Button {
                            flow.useExistingRun(row.id, items: items)
                        } label: {
                            EntityRowView(key: .run, row: row)
                        }
                        .buttonStyle(.plain)
                        .recordListRowInsets()
                        .disabled(items.isEmpty)
                        .accessibilityIdentifier("photos.run.existing.\(row.id)")
                    }
                }
            }
        }
        .formStyle(.grouped)
    }

    private func preparingView(_ completed: Int, _ total: Int) -> some View {
        VStack(spacing: CubbyTokens.Space.md) {
            ProgressView(value: Double(completed), total: Double(max(total, 1)))
            Text(flow.preparingWaitingReason ?? "Preparing \(completed) of \(total)…")
                .font(.cubbyBody)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
        }
        .padding(CubbyTokens.Space.md)
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            Button("Done") {
                if let runID = flow.session.runID { finish(runID) } else { dismiss() }
            }
            .accessibilityIdentifier("photos.run.done")
        }
        if flow.isBusy || flow.needsAttention {
            ToolbarItem(placement: .primaryAction) {
                Button("Cancel remaining work", role: .destructive) { flow.cancel() }
            }
        }
        #if os(macOS)
            if case .choosingRun = flow.step {
                ToolbarItem(placement: .confirmationAction) {
                    Button(importTitle) { flow.startNewRun(items: items) }
                        .disabled(items.isEmpty)
                        .keyboardShortcut(.defaultAction)
                        .accessibilityIdentifier("photos.run.startNew")
                }
            }
        #endif
    }

    private func finish(_ runID: RunShortcode) {
        onDone(runID)
        dismiss()
    }
}

/// The upload/analysis progress screen, driven directly by `PhotoImportRunSession`'s own
/// `@Observable` state — SwiftUI already re-renders on `session.phase`/`session.progress` changes,
/// so this needs no separate progress bridge.
private struct RunningView: View {
    @Bindable var session: PhotoImportRunSession
    let onRetryUpload: () -> Void
    @Environment(AppModel.self) private var appModel

    private func runDestination(_ runID: String) -> RouteDestinationView {
        RouteDestinationView(route: .entityDetail(.run, id: runID))
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                Text(stageTitle)
                    .font(.headline)
                ProgressView(
                    value: Double(session.progress.transferred),
                    total: Double(max(session.progress.total, 1))
                )
                Text("Transferred \(session.progress.transferred) of \(session.progress.total)")
                    .font(.cubbyBody)
                Text("Imported \(session.progress.uploaded) of \(session.progress.total)")
                    .font(.cubbyLabel)
                if let reason = session.progress.waitingReason {
                    Label(reason, icon: .waiting)
                }
                if let runID = session.runID, session.phase != .complete {
                    NavigationLink("View import") { runDestination(runID) }
                }
                if let runID = session.runID {
                    ShareLink(
                        item: appModel.webHandoff.url(
                            .record(id: runID, section: RecordSectionKey.Run.work))
                    ) {
                        Label("Send to computer", icon: .share)
                    }
                    Text(
                        "Open this same import on your computer to review the items. Your photos and progress stay with the run."
                    )
                    .font(.caption).foregroundStyle(.secondary)
                }
                ProgressView(
                    value: Double(session.progress.analyzed), total: Double(max(session.progress.total, 1))
                )
                Text("Analyzed \(session.progress.analyzed) of \(session.progress.total)")
                    .font(.cubbyLabel)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                if session.progress.excluded > 0 {
                    Text("Skipped \(session.progress.excluded) photos")
                        .font(.cubbyLabel)
                }
                if !session.progress.failedIDs.isEmpty {
                    Label(
                        "\(session.progress.failedIDs.count) photo\(session.progress.failedIDs.count == 1 ? "" : "s") need a retry",
                        icon: .warning
                    )
                    .foregroundStyle(CubbyTokens.destructive)
                }
                if !session.failedUploadPhotos.isEmpty {
                    ForEach(session.failedUploadPhotos, id: \.id) { photo in
                        HStack {
                            Text(photo.file.filename)
                            Spacer()
                            Button {
                                session.retryPhoto(photo.id)
                            } label: {
                                Text("Retry")
                                    .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.bordered)
                            .disabled(session.hasActiveWork || !session.canRetry)
                        }
                    }
                    Button("Continue without failed photos") { session.continueWithoutFailedUploads() }
                        .buttonStyle(.cubbySecondary)
                        .disabled(session.hasActiveWork || !session.canRetry)
                }
                if !session.failedAnalysisPhotos.isEmpty {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        ForEach(session.failedAnalysisPhotos, id: \.id) { photo in
                            Label(photo.file.filename, icon: .image)
                                .font(.cubbyLabel)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                    .accessibilityIdentifier("photos.run.failedAnalysis")
                }
                statusAction
            }
            .padding(CubbyTokens.Space.md)
            .frame(maxWidth: .infinity, alignment: .topLeading)
        }
    }

    private var stageTitle: String {
        switch session.phase {
        case .complete: "Photos imported"
        case .cancelled: "Remaining work cancelled"
        case .interrupted: "Waiting to continue on this device"
        case .failed: "Upload needs attention"
        case .idle, .running:
            session.progress.uploaded == session.progress.total
                ? "Analyzing photos" : "Uploading photos"
        }
    }

    @ViewBuilder private var statusAction: some View {
        switch session.phase {
        case .idle, .running:
            EmptyView()
        case .complete:
            if let runID = session.runID {
                Label("\(session.progress.uploaded) photos imported", icon: .success)
                    .foregroundStyle(CubbyTokens.positive)
                if session.progress.analysisPending > 0,
                    session.progress.failedIDs.isEmpty
                {
                    Label("Photo details are still processing on this device.", icon: .waiting)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                Text("The agent will propose item groups for your review before products are created.")
                    .font(.cubbyBody)
                NavigationLink {
                    runDestination(runID)
                } label: {
                    Label("View import", icon: .stack)
                        .frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.large)
                if session.canRetryAnalysis {
                    Button("Continue without device details") { session.skipFailedAnalysis() }
                        .buttonStyle(.bordered)
                    Button("Retry photo details") { session.retryFailedAnalysis() }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("photos.run.retryAnalysis")
                }
            }
        case .cancelled:
            Text("Uploaded photos remain in the import.")
        case .interrupted:
            Text("This device will continue automatically when the app reopens.")
        case .failed(let message):
            Label(message, icon: .warning)
                .foregroundStyle(CubbyTokens.destructive)
            Button("Retry failed photos") { onRetryUpload() }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("photos.run.retryUpload")
        }
    }
}
