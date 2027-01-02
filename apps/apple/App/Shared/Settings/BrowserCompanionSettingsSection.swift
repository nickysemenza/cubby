import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

#if os(macOS)
    import AppKit
    import SafariServices
#else
    import UIKit
#endif

/// Browser Companion: Chrome and Safari extensions syncing with this member's Cubby
/// session, plus Safari enablement and Chrome macOS setup. The Mac Settings window shows
/// it as the Browser pane; iOS shows it in Settings and as a sheet for `cubby://settings/browser`.
struct BrowserCompanionSettingsSection: View {
    @Environment(AppModel.self) private var model
    @State private var overview: BrowserCompanionOverview?
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var loadGeneration = 0
    @State private var loadedSession: Int?
    @State private var busyIDs: Set<String> = []
    @State private var copiedInstallCommand = false
    @State private var pendingRevoke: BrowserCompanionGrantSummary?

    var body: some View {
        Group {
            connectedSection
            safariSection
            installSection
            webSettingsSection
        }
        .task(id: "\(model.phase)-\(model.sessionGeneration)") { await load() }
        .confirmationDialog(
            "Disable this browser?", isPresented: revokePrompt, presenting: pendingRevoke
        ) { grant in
            Button("Disable \(grant.deviceLabel)", role: .destructive) {
                Task { await revoke(grant) }
            }
            Button("Cancel", role: .cancel) { pendingRevoke = nil }
        } message: { _ in
            Text("Its extension stops syncing until you re-enable it from that browser.")
        }
    }

    // MARK: Sections

    private var connectedSection: some View {
        Section {
            if let loadError {
                InlineLoadFailure(message: loadError) { await load() }
            } else if loadedSession == model.sessionGeneration, let overview {
                if overview.activeGrants.isEmpty {
                    Text("No browsers connected yet.").foregroundStyle(.secondary)
                }
                ForEach(overview.activeGrants) { grant in
                    grantRow(grant)
                }
            } else {
                LoadingIndicator(label: "Loading browsers")
            }
            if let actionError {
                ActionFailureNotice(title: "Couldn’t update browser", message: actionError)
            }
        } header: {
            Text("Connected browsers")
        }
    }

    private func grantRow(_ grant: BrowserCompanionGrantSummary) -> some View {
        let isBusy = busyIDs.contains(grant.id)
        return HStack(alignment: .center, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                Text(grant.deviceLabel)
                WrappingFactsLayout(spacing: CubbyTokens.Space.xs) {
                    Text(grant.extensionVersion.map { "Extension \($0)" } ?? "Not synced yet")
                    if let seen = grant.lastSeenAt {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            Text("·").accessibilityHidden(true)
                            Text("Seen")
                            DateDisplay(date: seen, relativeOnly: true)
                        }
                    }
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Text("·").accessibilityHidden(true)
                        Text(Self.grantCounts(grant))
                    }
                }
                .font(.cubbyLabel)
                .foregroundStyle(.secondary)
            }
            .accessibilityElement(children: .combine)
            Spacer(minLength: CubbyTokens.Space.sm)
            HStack(spacing: CubbyTokens.Space.xs) {
                if isBusy {
                    LoadingIndicator.spinner(label: "Disabling")
                }
                Button(role: .destructive) {
                    pendingRevoke = grant
                } label: {
                    Text("Disable")
                        .frame(
                            minWidth: CubbyTokens.hitTarget,
                            minHeight: CubbyTokens.hitTarget,
                            alignment: .trailing
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.borderless)
                .foregroundStyle(CubbyTokens.destructive)
                .disabled(isBusy)
                .accessibilityLabel("Disable \(grant.deviceLabel)")
                .accessibilityIdentifier("settings.browser.revoke.\(grant.id)")
            }
        }
    }

    private var safariSection: some View {
        Section {
            #if os(macOS)
                Button(
                    "Open Safari Extensions Settings",
                    systemImage: CubbyIcon.externalLink.systemName
                ) {
                    Task { await openSafariExtensionPreferences() }
                }
                .accessibilityIdentifier("settings.browser.openSafariExtensions")
                Text(
                    """
                    Cubby Capture is bundled with this app and uses your Cubby app sign-in. Enable it once in Safari → Settings → Extensions and allow websites.
                    """
                )
                .font(.cubbyLabel)
                .foregroundStyle(.secondary)
            #else
                Text(
                    """
                    Cubby Capture is bundled with this app and uses your Cubby app sign-in. Enable it once in Settings → Apps → Safari → Extensions → Cubby Capture and allow websites.
                    """
                )
                .font(.cubbyLabel)
                .foregroundStyle(.secondary)
            #endif
        } header: {
            Text("Safari")
        }
    }

    private var installSection: some View {
        Section {
            Button(
                copiedInstallCommand ? "Copied setup command" : "Copy setup command",
                systemImage: CubbyIcon.copy.systemName
            ) {
                Clipboard.copy(Self.installCommand)
                copiedInstallCommand = true
            }
            .task(id: copiedInstallCommand) {
                guard copiedInstallCommand else { return }
                try? await Task.sleep(for: .seconds(2))
                guard !Task.isCancelled else { return }
                copiedInstallCommand = false
            }
            .accessibilityIdentifier("settings.browser.copySetupCommand")
            Text(
                """
                1. Run the setup command once in Terminal on macOS.
                2. Load the revealed Extension folder in chrome://extensions (Developer mode → Load unpacked).
                3. Sign in to Cubby in Chrome — Cubby Capture syncs automatically using your session.
                """
            )
            .font(.cubbyLabel)
            .foregroundStyle(.secondary)
        } header: {
            #if os(macOS)
                Text("Chrome on this Mac")
            #else
                Text("Chrome on macOS")
            #endif
        }
    }

    private var webSettingsSection: some View {
        Section {
            OpenOnWebButton(
                target: .route(path: "/settings/connections", fragment: "browser-companion"),
                label: "All browser settings on the web"
            )
        } footer: {
            Text("Manage additional browser permissions and history on the web.")
        }
    }

    // MARK: Actions

    private var revokePrompt: Binding<Bool> {
        Binding(
            get: { pendingRevoke != nil },
            set: { if !$0 { pendingRevoke = nil } })
    }

    private func load() async {
        guard model.phase == .signedIn, !Task.isCancelled else { return }
        let session = model.sessionGeneration
        if loadedSession != session {
            overview = nil
            loadError = nil
            actionError = nil
            pendingRevoke = nil
            busyIDs.removeAll()
            loadedSession = session
        }
        loadGeneration += 1
        let generation = loadGeneration
        let client = model.client
        do {
            let result = try await client.fetchBrowserCompanionOverview()
            guard generation == loadGeneration, session == model.sessionGeneration,
                !Task.isCancelled, client === model.client
            else { return }
            overview = result
            loadError = nil
        } catch {
            if !error.isCancellation, generation == loadGeneration, session == model.sessionGeneration {
                loadError = error.userMessage
            }
        }
    }

    private func revoke(_ grant: BrowserCompanionGrantSummary) async {
        let session = model.sessionGeneration
        guard session == loadedSession, model.phase == .signedIn, busyIDs.insert(grant.id).inserted
        else { return }
        pendingRevoke = nil
        defer {
            if session == loadedSession { busyIDs.remove(grant.id) }
        }
        do {
            _ = try await model.client.revokeBrowserCompanionGrant(
                RevokeBrowserCompanionGrantInput(grantId: grant.id))
            guard session == model.sessionGeneration else { return }
            actionError = nil
            await load()
        } catch {
            if session == model.sessionGeneration, !error.isCancellation {
                actionError = error.userMessage
            }
        }
    }

    #if os(macOS)
        private func openSafariExtensionPreferences() async {
            guard let appBundleID = Bundle.main.bundleIdentifier else { return }
            let extensionID = "\(appBundleID).SafariExtension"
            do {
                try await SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionID)
                actionError = nil
            } catch {
                // device-error-ok: Safari
                actionError = error.localizedDescription
            }
        }
    #endif

    // MARK: Formatting

    private static let installCommand =
        "curl -fsSL https://raw.githubusercontent.com/nickysemenza/cubby/main/apps/chrome/updater/install.sh | bash"

    /// "Extension 2.72.0 · Seen 3 hours ago · 12 captures · 2 sites".
    static func grantDetail(_ grant: BrowserCompanionGrantSummary, now: Date = .now) -> String {
        var parts: [String] = []
        parts.append(grant.extensionVersion.map { "Extension \($0)" } ?? "Not synced yet")
        if let seen = grant.lastSeenAt {
            parts.append("Seen \(DatePresentation.relativeInstant(seen, now: now))")
        }
        parts.append(grantCounts(grant))
        return parts.joined(separator: " · ")
    }

    private static func grantCounts(_ grant: BrowserCompanionGrantSummary) -> String {
        let captures =
            grant.captureCount == 1
            ? "1 capture" : "\(ValueFormat.count(grant.captureCount)) captures"
        let sitesCount = grant.grantedOrigins.count
        let sites = sitesCount == 1 ? "1 site" : "\(ValueFormat.count(sitesCount)) sites"
        return "\(captures) · \(sites)"
    }
}

/// The Browser Companion pane on its own, for the iOS sheet a link opens.
struct BrowserCompanionSettingsSheet: View {
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                BrowserCompanionSettingsSection()
            }
            .formStyle(.grouped)
            .font(.cubbyBody)
            .navigationTitle("Browser")
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("Done") { dismiss() } }
            }
        }
    }
}
