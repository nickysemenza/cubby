import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI
import UserNotifications

#if os(macOS)
    import AppKit
#else
    import UIKit
#endif

/// Browser Companion: the Chrome installations connected to this member, a one-time connection
/// code for another, paused sign-in handoffs, and the Mac sign-in notification default. The Mac
/// Settings window shows it as the Browser pane; iOS shows it in Settings and as a sheet for
/// `cubby://settings/browser` and `cubby://browser-handoff`. Per-account settings stay on the web.
struct BrowserCompanionSettingsSection: View {
    /// A handoff to highlight, from a `cubby://browser-handoff` link.
    var focusedHandoffID: String?
    @Environment(AppModel.self) private var model
    @State private var overview: BrowserCompanionOverview?
    @State private var handoffs: [BrowserCaptureHandoff] = []
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var loading = false
    @State private var busyIDs: Set<String> = []
    @State private var deviceLabel = Self.defaultDeviceLabel
    @State private var issuing = false
    @State private var issued: CreateBrowserCompanionGrantResult?
    @State private var savingNotifications = false
    @State private var pendingRevoke: BrowserCompanionGrantSummary?

    var body: some View {
        Group {
            connectedSection
            if !handoffs.isEmpty { handoffSection }
            connectSection
            notificationSection
        }
        .task(id: "\(model.phase)-\(model.host)") { await load() }
        .confirmationDialog(
            "Revoke this browser?", isPresented: revokePrompt, presenting: pendingRevoke
        ) { grant in
            Button("Revoke \(grant.deviceLabel)", role: .destructive) {
                Task { await revoke(grant) }
            }
            Button("Cancel", role: .cancel) { pendingRevoke = nil }
        } message: { _ in
            Text("Its extension stops capturing until you connect it again with a new code.")
        }
    }

    // MARK: Sections

    private var connectedSection: some View {
        Section {
            if let loadError {
                Text(loadError).foregroundStyle(CubbyTokens.destructive)
                Button("Try again") { Task { await load() } }
            } else if let overview {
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
                Text(actionError).foregroundStyle(CubbyTokens.destructive)
            }
        } header: {
            Text("Connected browsers")
        }
    }

    private func grantRow(_ grant: BrowserCompanionGrantSummary) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: CubbyTokens.Space.sm) {
            VStack(alignment: .leading, spacing: 2) {
                Text(grant.deviceLabel)
                Text(Self.grantDetail(grant))
                    .font(.cubbyLabel)
                    .foregroundStyle(.secondary)
            }
            Spacer(minLength: CubbyTokens.Space.sm)
            Button("Revoke", role: .destructive) { pendingRevoke = grant }
                .foregroundStyle(CubbyTokens.destructive)
                .disabled(busyIDs.contains(grant.id))
                .accessibilityIdentifier("settings.browser.revoke.\(grant.id)")
        }
        .accessibilityElement(children: .combine)
    }

    private var handoffSection: some View {
        Section {
            ForEach(handoffs) { handoff in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    Text("Sign in to \(handoff.vendorName)")
                    Text(
                        handoff.reason.isEmpty
                            ? "Paused a \(handoff.targetKind.noun) capture" : handoff.reason
                    )
                    .font(.cubbyLabel)
                    .foregroundStyle(.secondary)
                    HStack(spacing: CubbyTokens.Space.sm) {
                        if let url = handoff.safeTargetURL {
                            Button("Open in Chrome", systemImage: "arrow.up.forward.app") {
                                BrowserCompanionNotificationCoordinator.openInBrowser(url)
                            }
                            .accessibilityIdentifier("settings.browser.handoff.open.\(handoff.id)")
                        }
                        Button("Resume") { Task { await resume(handoff) } }
                            .disabled(busyIDs.contains(handoff.id))
                            .accessibilityIdentifier("settings.browser.handoff.resume.\(handoff.id)")
                    }
                    .buttonStyle(.bordered)
                }
                .listRowBackground(handoff.id == focusedHandoffID ? CubbyTokens.warningSurface : nil)
            }
        } header: {
            Text("Sign-in needed")
        } footer: {
            Text(
                "Sign in on the retailer's own page in Chrome, then choose Resume so the extension tries again."
            )
        }
    }

    private var connectSection: some View {
        Section {
            if let issued {
                LabeledContent("Connection code") {
                    Text(issued.connectionCode)
                        .font(.cubbyCode)
                        .textSelection(.enabled)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
                Button("Copy code", systemImage: "doc.on.doc") { Self.copy(issued.connectionCode) }
                    .accessibilityIdentifier("settings.browser.copyCode")
                Text(
                    """
                    1. Install Cubby Browser Companion from the Chrome Web Store (trusted testers) or load it unpacked.
                    2. Open the extension and choose Connect.
                    3. Paste this code. It works once.
                    """
                )
                .font(.cubbyLabel)
                .foregroundStyle(.secondary)
                Button("Done") { self.issued = nil }
            } else {
                TextField("Browser name", text: $deviceLabel)
                    .autocorrectionDisabled()
                    .accessibilityIdentifier("settings.browser.deviceLabel")
                if issuing {
                    LoadingIndicator(label: "Creating code")
                } else {
                    Button("Create connection code", systemImage: "key") { Task { await issueCode() } }
                        .disabled(deviceLabel.trimmingCharacters(in: .whitespaces).isEmpty)
                        .accessibilityIdentifier("settings.browser.createCode")
                }
            }
        } header: {
            #if os(macOS)
                Text("Connect this Mac's Chrome")
            #else
                Text("Connect a browser")
            #endif
        }
    }

    private var notificationSection: some View {
        Section {
            Toggle("Mac sign-in notifications", isOn: notificationsBinding)
                .disabled(overview == nil || savingNotifications)
                .accessibilityIdentifier("settings.browser.macSignInNotifications")
            Link(destination: model.webHandoff.url(.route(path: "/settings", fragment: "browser-companion")))
            {
                Label("All browser settings on the web", systemImage: "arrow.up.forward.app")
            }
        } footer: {
            Text(
                "When a retailer asks you to sign in, your Mac shows one notification per account that opens the sign-in page in Chrome."
            )
        }
    }

    // MARK: Actions

    private var revokePrompt: Binding<Bool> {
        Binding(
            get: { pendingRevoke != nil },
            set: { if !$0 { pendingRevoke = nil } })
    }

    private var notificationsBinding: Binding<Bool> {
        Binding(
            get: { overview?.settings.macSignInNotifications ?? false },
            set: { enabled in Task { await setNotifications(enabled) } })
    }

    private func load() async {
        guard model.phase == .signedIn, !loading else { return }
        loading = true
        defer { loading = false }
        let client = model.client
        do {
            async let overview = client.fetchBrowserCompanionOverview()
            async let handoffs = client.fetchBrowserCaptureHandoffs()
            let (loaded, pending) = try await (overview, handoffs)
            self.overview = loaded
            self.handoffs = pending
            loadError = nil
            BrowserCompanionNotificationCoordinator.shared.apply(loaded.settings)
            BrowserCompanionNotificationCoordinator.shared.apply(handoffs: pending)
        } catch  where !error.isCancellation {
            loadError = error.userMessage
        } catch {}
    }

    private func issueCode() async {
        let label = deviceLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !label.isEmpty else { return }
        issuing = true
        defer { issuing = false }
        do {
            issued = try await model.client.createBrowserCompanionGrant(deviceLabel: label)
            actionError = nil
            await load()
        } catch {
            actionError = error.userMessage
        }
    }

    private func revoke(_ grant: BrowserCompanionGrantSummary) async {
        pendingRevoke = nil
        busyIDs.insert(grant.id)
        defer { busyIDs.remove(grant.id) }
        do {
            try await model.client.revokeBrowserCompanionGrant(id: grant.id)
            actionError = nil
            await load()
        } catch {
            actionError = error.userMessage
        }
    }

    private func resume(_ handoff: BrowserCaptureHandoff) async {
        busyIDs.insert(handoff.id)
        defer { busyIDs.remove(handoff.id) }
        do {
            try await model.client.resumeBrowserCaptureHandoff(id: handoff.id)
            actionError = nil
            handoffs.removeAll { $0.id == handoff.id }
            BrowserCompanionNotificationCoordinator.shared.apply(handoffs: handoffs)
        } catch {
            actionError = error.userMessage
        }
    }

    private func setNotifications(_ enabled: Bool) async {
        savingNotifications = true
        defer { savingNotifications = false }
        do {
            if enabled, await NotificationSystemPermission.status() == .notDetermined {
                _ = try await UNUserNotificationCenter.current().requestAuthorization(options: [
                    .alert, .sound,
                ])
            }
            let settings = try await model.client.updateBrowserCompanionSettings(
                BrowserCompanionSettingsPatch(macSignInNotifications: enabled))
            if let current = overview {
                overview = BrowserCompanionOverview(grants: current.grants, settings: settings)
            }
            actionError = nil
            BrowserCompanionNotificationCoordinator.shared.apply(settings)
            if enabled { await BrowserCompanionNotificationCoordinator.shared.check() }
        } catch {
            actionError = error.userMessage
        }
    }

    // MARK: Formatting

    static var defaultDeviceLabel: String {
        "\(AppModel.suggestedDeviceName) Chrome"
    }

    /// "Extension 0.8.0 · Seen 3 hours ago · 12 captures · 2 sites".
    static func grantDetail(_ grant: BrowserCompanionGrantSummary, now: Date = .now) -> String {
        var parts: [String] = []
        parts.append(grant.extensionVersion.map { "Extension \($0)" } ?? "Not connected yet")
        if let seen = grant.lastSeenAt {
            parts.append("Seen \(seen.formatted(.relative(presentation: .named, unitsStyle: .wide)))")
        }
        parts.append(grant.captureCount == 1 ? "1 capture" : "\(grant.captureCount) captures")
        let sites = grant.grantedOrigins.count
        parts.append(sites == 1 ? "1 site" : "\(sites) sites")
        return parts.joined(separator: " · ")
    }

    private static func copy(_ value: String) {
        #if os(macOS)
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(value, forType: .string)
        #else
            UIPasteboard.general.string = value
        #endif
    }
}

/// The Browser Companion pane on its own, for the iOS sheet a link opens.
struct BrowserCompanionSettingsSheet: View {
    let request: BrowserCompanionRequest
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            Form {
                BrowserCompanionSettingsSection(focusedHandoffID: request.handoffID)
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
