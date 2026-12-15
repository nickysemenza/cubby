import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

#if os(macOS)
    import AppKit
#else
    import UIKit
#endif

/// Browser Companion: the Chrome installations connected to this member and a one-time connection
/// code for another. The Mac Settings window shows it as the Browser pane; iOS shows it in
/// Settings and as a sheet for `cubby://settings/browser`.
struct BrowserCompanionSettingsSection: View {
    @Environment(AppModel.self) private var model
    @State private var overview: BrowserCompanionOverview?
    @State private var loadError: String?
    @State private var actionError: String?
    @State private var loading = false
    @State private var busyIDs: Set<String> = []
    @State private var deviceLabel = Self.defaultDeviceLabel
    @State private var issuing = false
    @State private var issued: CreateBrowserCompanionGrantOut?
    @State private var pendingRevoke: BrowserCompanionGrantSummary?

    var body: some View {
        Group {
            connectedSection
            connectSection
            webSettingsSection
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
                Button("Copy code", systemImage: CubbyIcon.copy.systemName) {
                    Self.copy(issued.connectionCode)
                }
                .accessibilityIdentifier("settings.browser.copyCode")
                Button("Copy setup command", systemImage: CubbyIcon.copy.systemName) {
                    Self.copy(Self.installCommand)
                }
                Text(
                    """
                    1. Run the setup command in Terminal (one time on macOS).
                    2. Load the revealed Extension folder in chrome://extensions (Developer mode → Load unpacked).
                    3. Open Cubby Capture and click Connect to Cubby (or paste this code).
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
                    Button("Create connection code", systemImage: CubbyIcon.key.systemName) {
                        Task { await issueCode() }
                    }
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

    private var webSettingsSection: some View {
        Section {
            Link(
                destination: model.webHandoff.url(
                    .route(path: "/settings/connections", fragment: "browser-companion"))
            ) {
                Label("All browser settings on the web", systemImage: CubbyIcon.externalLink.systemName)
            }
        } footer: {
            Text("Approved stores and capture defaults are managed on the web.")
        }
    }

    // MARK: Actions

    private var revokePrompt: Binding<Bool> {
        Binding(
            get: { pendingRevoke != nil },
            set: { if !$0 { pendingRevoke = nil } })
    }

    private func load() async {
        guard model.phase == .signedIn, !loading else { return }
        loading = true
        defer { loading = false }
        let client = model.client
        do {
            overview = try await client.fetchBrowserCompanionOverview()
            loadError = nil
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
            issued = try await model.client.createBrowserCompanionGrant(
                CreateBrowserCompanionGrantInput(deviceLabel: label))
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
            _ = try await model.client.revokeBrowserCompanionGrant(
                RevokeBrowserCompanionGrantInput(grantId: grant.id))
            actionError = nil
            await load()
        } catch {
            actionError = error.userMessage
        }
    }

    // MARK: Formatting

    private static let installCommand =
        "curl -fsSL https://raw.githubusercontent.com/nickysemenza/cubby/main/apps/chrome/updater/install.sh | bash"

    static var defaultDeviceLabel: String {
        "\(AppModel.suggestedDeviceName) Chrome"
    }

    /// "Extension 0.12.0 · Seen 3 hours ago · 12 captures · 2 sites".
    static func grantDetail(_ grant: BrowserCompanionGrantSummary, now: Date = .now) -> String {
        var parts: [String] = []
        parts.append(grant.extensionVersion.map { "Extension \($0)" } ?? "Not connected yet")
        if let seen = grant.lastSeenAt {
            parts.append("Seen \(DatePresentation.relativeInstant(seen, now: now))")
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
