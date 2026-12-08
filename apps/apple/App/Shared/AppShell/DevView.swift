import CubbyAppCore
import CubbyDesignSystem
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
    @State private var apiError: ErrorDiagnostic?
    @State private var testError: ErrorDiagnostic?
    @State private var previewRetried = false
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
                if let apiError { DiagnosticMessage(diagnostic: apiError) }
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
                    guard !Diagnostics.isTestHost() else { return }
                    testError = nil
                    let id = SentrySDK.capture(message: "Cubby test event")
                    sentryResult = "message \(id)"
                }
                Button("Report test error") {
                    sentryResult = nil
                    testError = Diagnostics.report(TestError(), context: "dev.testError")
                }
                if let sentryResult { diagnostic(sentryResult) }
                if let testError { DiagnosticMessage(diagnostic: testError) }
            }

            Section("Recent errors") {
                Button("Preview error sheet") {
                    previewRetried = false
                    model.presentDiagnostic(Self.previewError) { previewRetried = true }
                }
                if previewRetried { Text("Preview retry completed.").font(.footnote) }
                ForEach(Diagnostics.log.entries) { entry in
                    Button {
                        model.presentDiagnostic(entry)
                    } label: {
                        VStack(alignment: .leading) {
                            Text(entry.title).font(.headline)
                            Text(entry.summary).font(.footnote)
                            Text(entry.timestamp.formatted()).font(.caption2).foregroundStyle(.secondary)
                        }
                    }
                }
                if !Diagnostics.log.entries.isEmpty {
                    Button("Clear", role: .destructive) { Diagnostics.log.clear() }
                }
            }
        }
        .formStyle(.grouped)
        .navigationTitle("Dev")
    }

    private static var previewError: ErrorDiagnostic {
        let raw = #"""
            {
              "code": "VALIDATION_FAILED", "message": "The sample record could not be saved.",
              "requestId": "preview-request", "reason": "invalid_input",
              "validationIssues": [{"path":["fields","title"],"code":"required","message":"Enter a title."}],
              "diagnostics": {
                "origin":"server", "operation":"entity.mutate", "entity":"product", "module":"preview", "stage":"validate",
                "sentryEventId":"0123456789abcdef0123456789abcdef", "cfRayId":"0000000000000001-SJC",
                "causes":[{"name":"ValidationError","message":"Missing title.","stack":"validateTitle()\nsavePreviewRecord()"}],
                "http":{"url":"https://example.invalid/preview","status":422,"statusText":"Unprocessable Content",
                        "contentType":"text/plain","elapsedMs":18,"body":"Missing title."}
              }
            }
            """#
        let error = CubbyAPIError.decode(status: 400, operationID: "entity.mutate", body: Data(raw.utf8))
        return ErrorDiagnostic(error: error, context: "dev.preview")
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
        apiResult = nil
        apiError = nil
        checking = true
        defer { checking = false }
        do {
            let page = try await model.client.list(EntityCatalog[.product], page: 1, pageSize: 1)
            apiResult =
                "\(page.meta.totalCount.map { $0.formatted() } ?? "Count unavailable") products · first: \(page.items.first?.title ?? "none")"
        } catch {
            apiError = model.handleInlineError(error, context: "dev.apiCheck")
        }
    }
}
