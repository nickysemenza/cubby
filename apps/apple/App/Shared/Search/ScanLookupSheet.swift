import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhoto
import CubbyRecords
import SwiftUI

#if os(iOS)
    import VisionKit
#endif

#if os(iOS)
    /// A single-shot code lookup, presented from Search's toolbar and empty state on iPhone and iPad:
    /// scan or type a code, then act on what it resolves to. Mac has no camera here; its search field
    /// resolves codes on submit. Unlike Camera Count's sweep, there is no location and
    /// no tally — this answers "what is this" and hands off, it never writes stock itself.
    struct ScanLookupSheet: View {
        /// Called when the resolved value is plain text (not a code at all); the caller feeds it back
        /// into `SearchModel.query` so the field's search takes over.
        var onTextResolved: (String) -> Void = { _ in }

        @Environment(AppModel.self) private var model
        @Environment(\.dismiss) private var dismiss
        @Environment(\.dynamicTypeSize) private var dynamicTypeSize
        @State private var manualEntry = ""
        @State private var resolving = false
        @State private var outcome: LookupOutcome?
        @State private var errorMessage: String?
        @State private var creatingProduct = false
        /// When each raw value was last accepted. Keyed per code because the scanner reports every
        /// code in frame, so two labels alternating (A, B, A…) must each keep their own window.
        @State private var recentReads: [String: Date] = [:]

        /// A repeat of a raw value inside this window is a re-read, not a new code — mirrors
        /// `ScanSession.debounceInterval` without touching `ScanDrain`, which this screen has no
        /// session to anchor.
        private static let repeatWindow: TimeInterval = 1.5

        var body: some View {
            NavigationStack {
                content
                    .cubbyScreen()
                    .navigationTitle("Scan a code")
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Cancel") { dismiss() }
                        }
                    }
            }
        }

        private var content: some View {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    scannerSlot
                    manualEntryField
                    if resolving {
                        LoadingIndicator(label: "Resolving code").frame(maxWidth: .infinity)
                    } else if let outcome {
                        outcomePanel(outcome)
                    } else if let errorMessage {
                        SheetCard {
                            Text(errorMessage)
                                .font(.cubbyBody)
                                .foregroundStyle(CubbyTokens.destructive)
                        }
                    }
                }
                .padding(CubbyTokens.Space.md)
                .frame(maxWidth: CubbyTokens.readingWidth, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
            .cubbyScreen()
        }

        /// A device without a camera gets one quiet line, not a large empty viewfinder above the
        /// field it actually uses; a camera that is off or failing keeps its explanation and
        /// Settings or Retry inside the viewfinder.
        @ViewBuilder
        private var scannerSlot: some View {
            if DataScannerViewController.isSupported {
                viewfinder
            } else {
                Label(
                    "No camera on this device. Type or paste a code.", systemImage: "camera.metering.unknown"
                )
                .font(.footnote)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("scanLookup.noCamera")
            }
        }

        private var viewfinder: some View {
            RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous)
                .fill(CubbyTokens.inset)
                .aspectRatio(4.0 / 3.0, contentMode: .fit)
                .frame(maxWidth: .infinity, maxHeight: 260)
                .overlay { ScannerSlot { raw in handleRead(raw) } }
                .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.radiusPanel, style: .continuous)
                        .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                )
        }

        private var manualEntryField: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Barcode, ISBN, or label").cubbyEyebrow()
                // Accessibility sizes put Look up under the field so neither is squeezed.
                let layout =
                    dynamicTypeSize.isAccessibilitySize
                    ? AnyLayout(VStackLayout(alignment: .leading, spacing: CubbyTokens.Space.sm))
                    : AnyLayout(HStackLayout(spacing: CubbyTokens.Space.sm))
                layout {
                    TextField("Barcode, ISBN, or label", text: $manualEntry)
                        .keyboardDismissBar()
                        .font(.cubbyCode)
                        .textFieldStyle(.plain)
                        .autocorrectionDisabled()
                        .keyboardType(.asciiCapable)
                        .textInputAutocapitalization(.characters)
                        .onSubmit { handleRead(manualEntry) }
                        .padding(.horizontal, CubbyTokens.Space.md)
                        .frame(minHeight: CubbyTokens.touchTarget)
                        .background(
                            RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                                .fill(CubbyTokens.surface)
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: CubbyTokens.radiusControl, style: .continuous)
                                .strokeBorder(
                                    CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                        )
                    Button("Look up") { handleRead(manualEntry) }
                        .font(.cubbyTitle)
                        .buttonStyle(.borderedProminent)
                        .buttonBorderShape(.roundedRectangle(radius: CubbyTokens.radiusControl))
                        .tint(CubbyTokens.interaction)
                        .frame(height: CubbyTokens.touchTarget)
                        .disabled(manualEntry.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }

        @ViewBuilder
        private func outcomePanel(_ outcome: LookupOutcome) -> some View {
            switch outcome {
            case .products(let rows, let code):
                ProductMatchesPanel(rows: rows, code: code) { row in
                    RecentEntities.record(row.id)
                    dismiss()
                    model.navigator.openInPlace(.entity(.product, id: row.id))
                }
            case .unknownCode(let code, let catalog):
                UnknownCodePanel(code: code, catalog: catalog, creating: creatingProduct) {
                    Task { await createProduct(code: code) }
                } onStock: {
                    model.navigator.pendingCaptureCode = code
                    dismiss()
                    model.navigator.open(.capture(location: nil))
                }
            case .link, .text:
                // Both are handled synchronously by `resolve(_:)` (navigate or hand off to search)
                // and never linger as the panel's state.
                EmptyView()
            }
        }

        private func handleRead(_ raw: String) {
            let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty else { return }
            let now = Date.now
            if let last = recentReads[value], now.timeIntervalSince(last) < Self.repeatWindow { return }
            recentReads[value] = now
            // Single-shot: the first code to reach the server wins. A second read while one is in
            // flight would race it for `outcome`, and the panel's Create/Stock buttons would then act
            // on whichever answer landed last.
            guard !resolving else { return }
            Task { await resolve(value) }
        }

        private func resolve(_ raw: String) async {
            resolving = true
            errorMessage = nil
            defer { resolving = false }
            do {
                let result = try await CodeLookup(service: model.client).resolve(raw)
                switch result {
                case .link(let link):
                    dismiss()
                    model.navigator.openInPlace(link)
                case .products(let rows, _) where rows.count == 1:
                    if let row = rows.first {
                        RecentEntities.record(row.id)
                        dismiss()
                        model.navigator.openInPlace(.entity(.product, id: row.id))
                    }
                case .text(let value):
                    dismiss()
                    onTextResolved(value)
                default:
                    outcome = result
                }
            } catch {
                errorMessage = error.userMessage
                Diagnostics.report(error, context: "scanLookup.resolve")
            }
        }

        private func createProduct(code: String) async {
            creatingProduct = true
            defer { creatingProduct = false }
            do {
                let found = try await model.client.findOrCreateProduct(raw: code)
                RecentEntities.record(found.product.id.rawValue)
                dismiss()
                model.navigator.openInPlace(.entity(.product, id: found.product.id.rawValue))
            } catch {
                errorMessage = error.userMessage
                Diagnostics.report(error, context: "scanLookup.createProduct")
            }
        }
    }

#endif
