import CubbyAppCore
import CubbyDesignSystem
import CubbyKit
import CubbyPhoto
import CubbyRecords
import SwiftUI

#if os(iOS)
    import VisionKit
#endif

#if os(iOS)
    /// A single-shot code lookup, presented from Search's toolbar on iPhone and iPad:
    /// scan or type a code, then act on what it resolves to. Mac has no camera here; its search field
    /// resolves codes on submit. Unlike Camera Count's sweep, there is no location and
    /// no tally — this answers "what is this" and hands off, it never writes stock itself.
    struct ScanLookupSheet: View {
        /// Called when the resolved value is plain text (not a code at all); the caller feeds it back
        /// into `SearchModel.query` so the field's search takes over.
        var onTextResolved: (String) -> Void = { _ in }

        @Environment(AppModel.self) private var model
        @Environment(\.dismiss) private var dismiss
        @State private var manualEntry = ""
        @State private var acceptingReads = true
        @State private var codes = CodeLookupSession(context: "scanLookup")

        var body: some View {
            NavigationStack {
                content
                    .cubbyScreen()
                    .navigationTitle("Scan a code")
                    .toolbar {
                        ToolbarItem(placement: .cancellationAction) {
                            Button("Cancel", action: dismissLookup)
                        }
                    }
            }
            .onAppear { acceptingReads = true }
            .onDisappear { stopReading() }
        }

        private var content: some View {
            ScrollView {
                VStack(alignment: .leading, spacing: CubbyTokens.Space.md) {
                    scannerSlot
                    manualEntryField
                    if codes.resolving {
                        LoadingIndicator(label: "Resolving code").frame(maxWidth: .infinity)
                    } else {
                        if let outcome = codes.outcome { outcomePanel(outcome) }
                        // Beside the result: creating its product can fail while it stays up.
                        if let error = codes.error {
                            SheetCard {
                                Text(error)
                                    .font(.cubbyBody)
                                    .foregroundStyle(CubbyTokens.destructive)
                            }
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
                    "No camera on this device. Type or paste a code.", icon: .noMatch
                )
                .font(.footnote)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("scanLookup.noCamera")
            }
        }

        private var viewfinder: some View {
            RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                .fill(CubbyTokens.well)
                .aspectRatio(4.0 / 3.0, contentMode: .fit)
                .frame(maxWidth: .infinity, maxHeight: 260)
                .overlay { ScannerSlot { raw in handleRead(raw) } }
                .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet, style: .continuous)
                        .strokeBorder(CubbyTokens.hairline, lineWidth: CubbyTokens.hairlineWidth)
                )
        }

        private var manualEntryField: some View {
            VStack(alignment: .leading, spacing: CubbyTokens.Space.sm) {
                Text("Barcode, ISBN, or label").cubbyEyebrow()
                CodeEntryField(
                    prompt: "Barcode, ISBN, or label", text: $manualEntry, actionTitle: "Look up"
                ) { handleRead(manualEntry) }
            }
        }

        @ViewBuilder
        private func outcomePanel(_ outcome: LookupOutcome) -> some View {
            switch outcome {
            case .products(let rows, let code):
                ProductMatchesPanel(rows: rows, code: code) { openProduct($0.id) }
            case .unknownCode(let code, let catalog):
                UnknownCodePanel(code: code, catalog: catalog, creating: codes.creatingProduct) {
                    Task {
                        if let id = await codes.createProduct(code: code, client: model.client),
                            acceptingReads
                        {
                            openProduct(id)
                        }
                    }
                } onStock: {
                    model.navigator.pendingCaptureCode = code
                    dismissLookup()
                    model.navigator.open(.capture(location: nil))
                }
            case .link, .text:
                // `handleRead(_:)` acts on both at once (navigate or hand off to search)
                // and never linger as the panel's state.
                EmptyView()
            }
        }

        private func handleRead(_ raw: String) {
            guard acceptingReads else { return }
            codes.read(raw, service: model.client) { outcome in
                switch outcome {
                case .link(let link):
                    dismissLookup()
                    model.navigator.openInPlace(link)
                case .products(let rows, _) where rows.count == 1:
                    openProduct(rows[0].id)
                case .text(let value):
                    dismissLookup()
                    onTextResolved(value)
                case .products, .unknownCode:
                    return false
                }
                return true
            }
        }

        private func stopReading() {
            acceptingReads = false
            codes.cancelLookup()
        }

        private func dismissLookup() {
            stopReading()
            dismiss()
        }

        private func openProduct(_ id: String) {
            RecentEntities.record(id)
            dismissLookup()
            model.navigator.openInPlace(.entity(.product, id: id))
        }
    }

#endif
