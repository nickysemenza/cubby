import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import CubbyRecordUI
import CubbyRecords
import FoundationModels
import SwiftUI

#if os(macOS)
    import AppKit
#else
    import UIKit
#endif

/// iPhone pushes Settings from Today, iPad shows it in the sidebar, and Mac opens a Settings window.
struct SettingsView: View {
    var isSidebarRoot = false
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    /// On iOS Settings is a view-based `NavigationLink` destination. Pushing Dev through the
    /// tab's value path before popping Settings makes SwiftUI animate two independent stacks at
    /// once, which can leave the destination visually blank. Pop first, then append the route
    /// from this view's disappearance callback.
    @State private var opensDeveloperToolsAfterDismissal = false

    var body: some View {
        Form {
            ServerSettingsSection()
            ThisDeviceSettingsSection()
            NotificationSettingsSection()
            if model.phase == .signedIn {
                BrowserCompanionSettingsSection()
                AdvancedSettingsSection(openDeveloperTools: openDeveloperTools)
                if model.photoAnalysisStore != nil { PhotoAnalysisSettingsSection() }
            }
            AboutSettingsSection()
        }
        .formStyle(.grouped)
        .font(.cubbyBody)
        .cubbyScreen()
        .navigationTitle("Settings")
        #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            .onDisappear {
                guard opensDeveloperToolsAfterDismissal else { return }
                opensDeveloperToolsAfterDismissal = false
                model.navigator.openDev()
            }
            .toolbar {
                if !isSidebarRoot {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
                }
            }
        #endif
    }

    private func openDeveloperTools() {
        #if os(iOS)
            if isSidebarRoot {
                model.navigator.openDev()
            } else {
                opensDeveloperToolsAfterDismissal = true
                dismiss()
            }
        #else
            model.navigator.openDev()
        #endif
    }
}

#if os(macOS)
    /// The Mac Settings window (app menu › Settings…, ⌘,), one pane per Settings section. It is a
    /// separate window, so checking a setting never replaces what the main window shows, and it
    /// works before sign-in for server setup.
    struct SettingsWindow: View {
        @Environment(AppModel.self) private var model
        @Environment(\.openWindow) private var openWindow
        @State private var selection = SettingsPane.server

        enum SettingsPane: Hashable {
            case server, thisDevice, notifications, browser, advanced, about
        }

        var body: some View {
            TabView(selection: $selection) {
                Tab("Server", systemImage: CubbyIcon.server.systemName, value: .server) {
                    pane { ServerSettingsSection() }
                }
                Tab("This device", systemImage: CubbyIcon.laptop.systemName, value: .thisDevice) {
                    pane {
                        ThisDeviceSettingsSection { selection in
                            model.navigator.openRecord(selection)
                            openWindow(id: "main")
                        }
                    }
                }
                Tab("Notifications", systemImage: CubbyIcon.notification.systemName, value: .notifications) {
                    pane { NotificationSettingsSection() }
                }
                if model.phase == .signedIn {
                    Tab("Browser", systemImage: CubbyIcon.web.systemName, value: .browser) {
                        pane { BrowserCompanionSettingsSection() }
                    }
                    Tab("Advanced", systemImage: CubbyIcon.settings.systemName, value: .advanced) {
                        pane {
                            AdvancedSettingsSection {
                                model.navigator.openDev()
                                openWindow(id: "main")
                            }
                            if model.photoAnalysisStore != nil { PhotoAnalysisSettingsSection() }
                        }
                    }
                }
                Tab("About", systemImage: CubbyIcon.info.systemName, value: .about) {
                    pane { AboutSettingsSection() }
                }
            }
            .frame(width: 540, height: 460)
            // `RootView` opens this window for a Browser Companion link; the pane takes it here,
            // whether the window was already open or is appearing for it.
            .onChange(of: model.navigator.pendingBrowserCompanion, initial: true) { _, request in
                guard request != nil, model.phase == .signedIn else { return }
                selection = .browser
                model.navigator.pendingBrowserCompanion = nil
            }
        }

        private func pane(@ViewBuilder _ content: () -> some View) -> some View {
            Form(content: content)
                .formStyle(.grouped)
                .font(.cubbyBody)
                // The toolbar pane already names the section.
                .environment(\.settingsPaneHeadersHidden, true)
        }
    }
#endif

extension EnvironmentValues {
    /// Set by a Mac Settings window pane, whose toolbar title already names its section, so the
    /// section's own header would repeat it.
    @Entry var settingsPaneHeadersHidden = false
}

/// A settings section header, omitted inside the Mac pane that already names it.
struct SettingsSectionHeader: View {
    let title: String
    @Environment(\.settingsPaneHeadersHidden) private var hidden

    init(_ title: String) { self.title = title }

    var body: some View {
        if !hidden { Text(title) }
    }
}

extension View {
    /// iOS rows keep a comfortable touch height; the Mac grouped form uses system row metrics.
    fileprivate func settingsRowHeight() -> some View {
        #if os(iOS)
            frame(minHeight: CubbyTokens.touchTarget - 12)
        #else
            self
        #endif
    }
}

/// Server choice, the active host and credential, and Sign out.
private struct ServerSettingsSection: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var selectedServer = SettingsServer.production
    @State private var draftURL = ""
    @State private var confirmingSignOut = false
    @State private var signingOut = false

    var body: some View {
        Section {
            Picker("Server", selection: serverSelection) {
                ForEach(SettingsServer.allCases) { server in
                    Text(server.title).tag(server)
                }
            }
            .accessibilityIdentifier("settings.serverPicker")
            .onAppear(perform: synchronizeServerSelection)
            .onChange(of: model.baseURL) { _, _ in synchronizeServerSelection() }

            if selectedServer == .custom {
                // A visible label on both platforms; only the value is mono.
                LabeledContent("URL") {
                    TextField("URL", text: $draftURL, prompt: Text("https://"))
                        .labelsHidden()
                        .multilineTextAlignment(.trailing)
                        .keyboardDismissBar()
                        .font(.cubbyCode)
                        .autocorrectionDisabled()
                        #if os(iOS)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                        #endif
                        .onSubmit(applyCustomServer)
                        .accessibilityIdentifier("settings.customServerURL")
                }
                .settingsRowHeight()

                if let customURLValidationMessage {
                    Text(customURLValidationMessage)
                        .font(.cubbyLabel)
                        .foregroundStyle(CubbyTokens.destructive)
                }

                if customServerURL != model.baseURL {
                    Button("Use custom server", action: applyCustomServer)
                        .disabled(customServerURL == nil)
                        .accessibilityIdentifier("settings.useCustomServer")
                }
            }

            // A custom URL row already shows the host it is using.
            if selectedServer != .custom || customServerURL != model.baseURL {
                LabeledContent("Host") {
                    Text(CubbyBaseURL.host(of: model.baseURL)).font(.cubbyCode)
                }
                .id(model.baseURL)
                .settingsRowHeight()
            }
            LabeledContent("Credential") {
                Text(model.credentialSummary).font(.cubbyData)
            }
            .settingsRowHeight()
            if model.phase == .signedIn {
                Button(role: .destructive) {
                    confirmingSignOut = true
                } label: {
                    if signingOut {
                        LoadingIndicator(label: "Signing out")
                    } else {
                        Text("Sign out")
                    }
                }
                .disabled(signingOut)
                // The window's interaction tint overrides the destructive role's red.
                .foregroundStyle(CubbyTokens.destructive)
                .settingsRowHeight()
                .confirmationDialog(
                    "Sign out of Cubby?",
                    isPresented: $confirmingSignOut,
                    titleVisibility: .visible
                ) {
                    Button("Sign out", role: .destructive) {
                        guard !signingOut else { return }
                        signingOut = true
                        Task {
                            defer { signingOut = false }
                            await model.signOut()
                            #if os(iOS)
                                dismiss()
                            #endif
                        }
                    }
                    Button("Cancel", role: .cancel) {}
                } message: {
                    Text(signOutWarningMessage)
                }
            }
        } header: {
            SettingsSectionHeader("Server")
        } footer: {
            Text(
                "Each host keeps its own credential, so switching never sends one server's token to another."
            )
        }
    }

    private var signOutWarningMessage: String {
        switch (model.hasUnsentPhotoCommitsForSignOut, model.hasCountDraftsForSignOut) {
        case (true, true):
            "Signing out discards unsent photo commits and saved count drafts on this device."
        case (true, false):
            "Signing out discards unsent photo commits on this device."
        case (false, true):
            "Signing out discards saved count drafts on this device."
        case (false, false):
            "You can sign back in to this server at any time."
        }
    }

    private var customServerURL: URL? {
        SettingsServer.customURL(from: draftURL)
    }

    private var serverSelection: Binding<SettingsServer> {
        Binding(
            get: { selectedServer },
            set: { server in
                selectedServer = server
                guard let url = server.presetURL else { return }
                draftURL = ""
                model.baseURL = url
            })
    }

    private var customURLValidationMessage: String? {
        SettingsServer.customURLValidationMessage(for: draftURL)
    }

    private func applyCustomServer() {
        guard let url = customServerURL else { return }
        model.baseURL = url
    }

    private func synchronizeServerSelection() {
        let server = SettingsServer(baseURL: model.baseURL)
        selectedServer = server
        if server == .custom { draftURL = model.baseURL.absoluteString }
    }
}

/// This physical machine (`DEV-…`) and running app copy (`DVI-…`), plus the selectable bundle
/// and installation identifier for troubleshooting.
private struct ThisDeviceSettingsSection: View {
    var openRecord: ((RecordSelection) -> Void)? = nil
    @Environment(AppModel.self) private var model
    @State private var registering = false

    var body: some View {
        Section {
            if model.phase == .signedIn {
                if let registered = model.registeredDevice {
                    let deviceRef = RecordReference(
                        entity: .device,
                        id: registered.deviceId,
                        title: registered.deviceName,
                        qualifier: registered.deviceId)
                    let installRef = RecordReference(
                        entity: .deviceInstall,
                        id: registered.deviceInstallId,
                        title: AppMachineIdentity.bundleLabel,
                        qualifier: registered.deviceInstallId)
                    LabeledContent("Device") {
                        RecordReferenceLink(
                            ref: deviceRef,
                            style: .chip,
                            openAction: openAction(for: deviceRef))
                    }
                    .settingsRowHeight()
                    .accessibilityIdentifier("settings.thisDevice.device")
                    LabeledContent("Install") {
                        RecordReferenceLink(
                            ref: installRef,
                            style: .chip,
                            openAction: openAction(for: installRef))
                    }
                    .settingsRowHeight()
                    .accessibilityIdentifier("settings.thisDevice.install")
                } else {
                    LabeledContent("Device") {
                        if registering {
                            LoadingIndicator(label: "Registering device")
                        } else {
                            Button("Register now") {
                                Task { await registerNow() }
                            }
                        }
                    }
                    .settingsRowHeight()
                }
            }
            Text("\(AppMachineIdentity.bundleLabel) · \(AppInstallationID.current.uuidString.lowercased())")
                .font(.cubbyCode)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .accessibilityIdentifier("settings.thisDevice.identity")
        } header: {
            SettingsSectionHeader("This device")
        }
        .task(id: "\(model.phase)-\(model.host)") {
            guard model.phase == .signedIn, model.registeredDevice == nil else { return }
            await registerNow()
        }
    }

    private func openAction(for ref: RecordReference) -> (() -> Void)? {
        guard let openRecord else { return nil }
        return { openRecord(RecordSelection(key: ref.entity, id: ref.targetID)) }
    }

    private func registerNow() async {
        guard !registering else { return }
        registering = true
        defer { registering = false }
        await model.syncDeviceParticipation()
    }
}

/// This device's share of household work: the master "Automatic work" switch and what it
/// controls, how many image jobs run at once, the temporary "Pause analysis" toggle while photo
/// analysis is ready, and the way into Dev.
private struct AdvancedSettingsSection: View {
    let openDeveloperTools: () -> Void

    /// The on-device model's availability in words, not the raw `SystemLanguageModel` enum.
    static var appleDescriptionStatus: String {
        let model = SystemLanguageModel.default
        switch model.availability {
        case .available:
            return model.capabilities.contains(.vision) ? "Available" : "This model can't read images"
        case .unavailable(let reason):
            switch reason {
            case .deviceNotEligible: return "This device doesn't support Apple Intelligence"
            case .appleIntelligenceNotEnabled: return "Apple Intelligence is turned off"
            case .modelNotReady: return "The model is still downloading"
            @unknown default: return "Unavailable"
            }
        }
    }

    @Environment(AppModel.self) private var model
    @AppStorage("photoAnalysisPaused") private var photoAnalysisPaused = false

    var body: some View {
        Section {
            Toggle("Automatic work on this device", isOn: automaticWorkBinding)
                .settingsRowHeight()
                .accessibilityIdentifier("settings.device.automaticWork")
            let worker = model.companionImageActivity
            if worker.remotePaused || worker.phase == .updateRequired {
                LabeledContent("Status") {
                    Text(worker.statusTitle)
                        .foregroundStyle(CubbyTokens.destructive)
                }
                .settingsRowHeight()
            }
            ImageWorkConcurrencyRow()
            LabeledContent("Apple image descriptions") {
                Text(Self.appleDescriptionStatus)
                    .foregroundStyle(.secondary)
            }
            if model.photoAnalysisStore != nil {
                Toggle("Pause analysis", isOn: pausedBinding)
                    .settingsRowHeight()
            }
            // Opens another screen, so it reads as a navigation row rather than a push button.
            Button(action: openDeveloperTools) {
                HStack {
                    Label("Developer tools", icon: .maintenance)
                        .foregroundStyle(CubbyTokens.foreground)
                    Spacer(minLength: CubbyTokens.Space.sm)
                    Image(.chevronRight)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.tertiary)
                        .accessibilityHidden(true)
                }
                .contentShape(Rectangle())
                .settingsRowHeight()
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("settings.developerTools")
        } header: {
            SettingsSectionHeader("Advanced")
        } footer: {
            Text(
                "Automatic work covers companion image jobs, library matching, and background analysis on this device; explicit photo imports always work. Image descriptions and subject lifts share the image job slots, and Automatic uses the value measured for this kind of device."
            )
        }
    }

    private var automaticWorkBinding: Binding<Bool> {
        Binding(
            get: { model.participation.automaticWork },
            set: { model.setParticipation(automaticWork: $0) })
    }

    private var pausedBinding: Binding<Bool> {
        Binding(
            get: { photoAnalysisPaused },
            set: {
                photoAnalysisPaused = $0
                model.photoClassificationSweep?.setPaused($0)
            })
    }
}

/// How many image jobs this device runs at once, one pool shared by descriptions and subject
/// lifts. Stored per device; 0 is Automatic. The worker picks up a change on its next pull.
private struct ImageWorkConcurrencyRow: View {
    @Environment(AppModel.self) private var model
    @AppStorage(CompanionImageConcurrency.defaultsKey) private var stored = 0

    var body: some View {
        // A menu of explicit choices: Automatic is a named option, not a stepper's hidden zero.
        Picker("Image jobs at once", selection: choice) {
            Text("Automatic (\(CompanionImageConcurrency.automatic))").tag(0)
            ForEach(Array(CompanionImageConcurrency.range), id: \.self) { slots in
                Text("\(slots)").monospacedDigit().tag(slots)
            }
        }
        .settingsRowHeight()
        .accessibilityIdentifier("settings.imageWork.jobs")
    }

    /// Automatic stores 0; an out-of-range stored value reads as its clamped slot count.
    private var choice: Binding<Int> {
        Binding(
            get: { stored == 0 ? 0 : CompanionImageConcurrency.slots(for: stored) },
            set: {
                stored = $0
                model.applyImageWorkConcurrency()
            })
    }
}

/// The on-device photo analysis window, its progress, and the cache database it lives in. Shown
/// once `AppModel.photoAnalysisStore` is open.
private struct PhotoAnalysisSettingsSection: View {
    @Environment(AppModel.self) private var model
    @AppStorage("photoAnalysisWindow") private var photoAnalysisWindowRaw = PhotoAnalysisWindow.thisYear
        .rawValue
    @State private var photoStorageSummary: PhotoAnalysisStorageSummary?
    @State private var photoStorageError: String?

    var body: some View {
        Section {
            Picker("Analysis window", selection: photoAnalysisWindowBinding) {
                ForEach(PhotoAnalysisWindow.allCases) { window in
                    Text(window.title).tag(window)
                }
            }
            LabeledContent("Analysed") {
                if let photoStorageSummary {
                    Text(
                        "\(ValueFormat.count(photoStorageSummary.classifiedCount)) of \(ValueFormat.count(model.photoLibrary.count))"
                    )
                    .monospacedDigit()
                } else if photoStorageError != nil {
                    Text("Unavailable").foregroundStyle(.secondary)
                } else {
                    LoadingIndicator.spinner(label: "Loading photo analysis summary")
                }
            }
            .settingsRowHeight()
            .task(id: model.photoLibrary.count) { await loadPhotoAnalysisSummary() }
            PhotoStorageRows(summary: photoStorageSummary)
            if let photoStorageError {
                InlineLoadFailure(message: photoStorageError) { await loadPhotoAnalysisSummary() }
            }
        } header: {
            Text("Photo analysis")
        } footer: {
            Text(
                "On-device category classification runs quietly while Photos is open. Months you scroll to are checked whatever the window. This database is an on-device cache Cubby can rebuild at any time."
            )
        }
    }

    private var photoAnalysisWindowBinding: Binding<PhotoAnalysisWindow> {
        Binding(
            get: { PhotoAnalysisWindow(rawValue: photoAnalysisWindowRaw) ?? .thisYear },
            set: { window in
                photoAnalysisWindowRaw = window.rawValue
                model.photoClassificationSweep?.setWindow(window)
            })
    }

    private func loadPhotoAnalysisSummary() async {
        guard let analysisStore = model.photoAnalysisStore else { return }
        do {
            let summary = try await analysisStore.storageSummary(
                classifyVersion: PhotoClassificationSweep.classifyVersion)
            try Task.checkCancellation()
            photoStorageSummary = summary
            photoStorageError = nil
        } catch {
            guard !Task.isCancelled, !error.isCancellation else { return }
            photoStorageError = error.userMessage
            Diagnostics.report(error, context: "settings.photoStorage")
        }
    }
}

/// The installed version and build, the TestFlight update while the server refuses this build's
/// writes (the same latch as `UpdateAvailableBanner`), and the web app on the selected server.
private struct AboutSettingsSection: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        Section {
            LabeledContent("Version") {
                Text(Self.version).monospacedDigit().textSelection(.enabled)
            }
            .settingsRowHeight()
            if model.requestTrace.clientUpdateRequired {
                LabeledContent("Update") {
                    Text("Required to save changes").foregroundStyle(CubbyTokens.destructive)
                }
                .settingsRowHeight()
                OpenTestFlightButton()
            }
            OpenOnWebButton(target: .route(path: "/"), label: "Open Cubby on the web")
                .accessibilityIdentifier("settings.openOnWeb")
        } header: {
            SettingsSectionHeader("About")
        }
    }

    /// `MARKETING_VERSION (CURRENT_PROJECT_VERSION)`, the pair TestFlight lists for a build.
    static var version: String {
        let info = Bundle.main.infoDictionary ?? [:]
        let version = info["CFBundleShortVersionString"] as? String ?? "0"
        let build = info["CFBundleVersion"] as? String ?? "0"
        return "\(version) (\(build))"
    }
}

/// The "Database" / "Size" / "Rows" rows under Settings › Photo analysis, plus the platform reveal action.
private struct PhotoStorageRows: View {
    let summary: PhotoAnalysisStorageSummary?

    var body: some View {
        if let summary, let url = summary.url {
            LabeledContent("Database") {
                VStack(alignment: .trailing, spacing: CubbyTokens.Space.xs) {
                    Text(url.lastPathComponent)
                    Text(url.path(percentEncoded: false))
                        .font(.cubbyCode)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                        .help(url.path(percentEncoded: false))
                }
            }
            .settingsRowHeight()
            LabeledContent("Size") {
                Text(summary.bytesOnDisk, format: .byteCount(style: .file))
            }
            .settingsRowHeight()
            LabeledContent("Rows") {
                Text(
                    "\(ValueFormat.count(summary.hashedCount)) hashed · \(ValueFormat.count(summary.classifiedCount)) classified · \(ValueFormat.count(summary.syncedSightingCount)) synced"
                )
            }
            .settingsRowHeight()
            #if os(macOS)
                Button("Show in Finder") {
                    NSWorkspace.shared.activateFileViewerSelecting([url])
                }
            #else
                Button("Copy path") {
                    Clipboard.copy(url.path(percentEncoded: false))
                }
            #endif
        } else {
            LabeledContent("Database") {
                LoadingIndicator.spinner(label: "Loading storage")
            }
            .settingsRowHeight()
        }
    }
}

enum SettingsServer: String, CaseIterable, Identifiable {
    case production
    case local
    case custom

    var id: Self { self }

    var title: String {
        switch self {
        case .production: "Production"
        case .local: "Local dev server"
        case .custom: "Custom"
        }
    }

    var presetURL: URL? {
        switch self {
        case .production: AppModel.productionBaseURL
        case .local: AppModel.localBaseURL
        case .custom: nil
        }
    }

    init(baseURL: URL) {
        if Self.sameServer(baseURL, AppModel.productionBaseURL) {
            self = .production
        } else if Self.sameServer(baseURL, AppModel.localBaseURL) {
            self = .local
        } else {
            self = .custom
        }
    }

    static func customURL(from value: String) -> URL? {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: value),
            let scheme = components.scheme?.lowercased(),
            scheme == "http" || scheme == "https",
            components.host?.isEmpty == false
        else {
            return nil
        }
        return components.url
    }

    static func customURLValidationMessage(for value: String) -> String? {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return nil }
        guard let components = URLComponents(string: value), let scheme = components.scheme else {
            return "Enter a full http:// or https:// URL."
        }
        guard scheme.lowercased() == "http" || scheme.lowercased() == "https" else {
            return "Use an http:// or https:// URL."
        }
        guard components.host?.isEmpty == false else { return "Enter a URL with a host." }
        return nil
    }

    private static func sameServer(_ lhs: URL, _ rhs: URL) -> Bool {
        guard let left = URLComponents(url: lhs, resolvingAgainstBaseURL: false),
            let right = URLComponents(url: rhs, resolvingAgainstBaseURL: false)
        else {
            return lhs == rhs
        }
        let leftPath = left.path == "/" ? "" : left.path
        let rightPath = right.path == "/" ? "" : right.path
        return left.scheme?.lowercased() == right.scheme?.lowercased()
            && left.host?.lowercased() == right.host?.lowercased()
            && (left.port ?? CubbyBaseURL.defaultPort(forScheme: left.scheme))
                == (right.port ?? CubbyBaseURL.defaultPort(forScheme: right.scheme))
            && leftPath == rightPath
            && left.query == right.query
    }
}

extension AppModel {
    /// One phrase for "what are we authenticating with", shown on Today and in Settings.
    var credentialSummary: String {
        switch credential {
        case .bearer(let token): "Session token (\(token.prefix(6))…)"
        case .apiKey: "API key"
        case nil: "None"
        }
    }
}
