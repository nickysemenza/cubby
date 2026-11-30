import CubbyKit
import Sentry
import SwiftUI

/// Developer utilities: the Rust parser over FFI, a one-tap API check, and the app's own
/// coordinates. This is where a new capability gets its first visible proof before it has a real
/// screen — so it shows raw values, in the data voice, and formats nothing away.
struct DevView: View {
    @Environment(AppModel.self) private var model
    @State private var line = "2 cups flour"
    @State private var apiResult: String?
    @State private var checking = false
    @State private var sentryResult: String?
    @AppStorage("developerOverlays") private var developerOverlays = false

    /// A deliberately thrown, locally defined error so a Sentry test event is recognisable as
    /// one and never mistaken for a real failure.
    private struct TestError: Error {}

    private var parsed: IngredientParser.Parsed { IngredientParser.parse(line) }

    private var amountsLabel: String {
        let amounts = parsed.amounts.map { amount in
            "\(amount.value)\(amount.upperValue.map { "-\($0)" } ?? "") \(amount.unit)"
        }
        return amounts.isEmpty ? "none" : amounts.joined(separator: ", ")
    }

    var body: some View {
        Form {
            Section("Rust ingredient parser (UniFFI)") {
                TextField("Ingredient line", text: $line)
                    .keyboardDismissBar()
                    .font(.fieldGuideCode)
                    .autocorrectionDisabled()
                value("Name", parsed.name)
                value("Amounts", amountsLabel, font: .fieldGuideData)
                if let modifier = parsed.modifier { value("Modifier", modifier) }
                value("Optional", parsed.optional ? "Yes" : "No")
                value(
                    "Unit aliases", IngredientParser.sizeUnitAliases.count.formatted(), font: .fieldGuideData)
            }

            Section("API") {
                Button {
                    Task { await check() }
                } label: {
                    HStack(spacing: FieldGuideTokens.Space.sm) {
                        if checking { LoadingIndicator(label: "Fetching product").controlSize(.small) }
                        Text(checking ? "Checking…" : "Fetch first product")
                    }
                }
                .disabled(checking)
                if let apiResult { diagnostic(apiResult) }
            }

            Section("App") {
                #if os(macOS)
                    SettingsLink { Text("Settings") }
                #else
                    NavigationLink("Settings") { SettingsView() }
                #endif
                value("CubbyKit", CubbyKitInfo.version, font: .fieldGuideCode)
                value("Host", model.host, font: .fieldGuideCode)
            }

            Section {
                Toggle("Developer overlays", isOn: $developerOverlays)
            } header: {
                Text("Debug")
            } footer: {
                Text(
                    "Shows analysis timings, score breakdowns, route decisions, ids and request timing on every screen."
                )
            }

            Section("Sentry") {
                value("Enabled", SentrySDK.isEnabled ? "Yes" : "No")
                value("Environment", Diagnostics.environment(for: model.baseURL), font: .fieldGuideCode)
                value("Release", Diagnostics.release, font: .fieldGuideCode)
                Button("Send test event") {
                    let id = SentrySDK.capture(message: "Cubby test event")
                    sentryResult = "message \(id)"
                }
                Button("Report test error") {
                    Diagnostics.report(TestError(), context: "dev.testError")
                    sentryResult = "reported TestError via Diagnostics.report"
                }
                if let sentryResult { diagnostic(sentryResult) }
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Dev")
    }

    /// Raw values stay selectable so a diagnostic can be copied out of the form.
    private func value(_ label: String, _ text: String, font: Font = .fieldGuideBody) -> some View {
        LabeledContent(label) {
            Text(text).font(font).textSelection(.enabled)
        }
    }

    private func diagnostic(_ text: String) -> some View {
        Text(text)
            .font(.fieldGuideCode)
            .foregroundStyle(.secondary)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
    }

    private func check() async {
        checking = true
        defer { checking = false }
        do {
            let page = try await model.client.list(EntityCatalog[.product], page: 1, pageSize: 1)
            apiResult =
                "\(page.meta.totalCount.map { $0.formatted() } ?? "Count unavailable") products · first: \(page.items.first?.title ?? "none")"
        } catch {
            apiResult = String(describing: error)
            model.handle(error)
        }
    }
}

#Preview(traits: .modifier(SignedInPreview())) {
    NavigationStack { DevView() }
}
