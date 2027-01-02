import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

#if os(iOS)
    import Vision
    import VisionKit
#endif

/// Barcode-to-log sheet for the Diary. Looks up existing Cubby products and UPC metadata without
/// creating or modifying inventory records; supports live VisionKit scanning on iOS plus manual
/// barcode entry on all platforms.
struct BarcodeFoodLogSheet: View {
    let model: NutritionDiaryModel
    let initialSlot: DiaryMealSlot
    let initialMealID: String?

    @Environment(\.dismiss) private var dismiss

    @State private var selectedSlot: DiaryMealSlot
    @State private var selectedPersonID: String
    @State private var logForBoth = false
    @State private var manualCode = ""
    #if os(iOS)
        @State private var scannerError: String?
        @State private var scanResetToken = 0
    #endif
    @State private var isLookingUp = false
    @State private var lookupResult: NutritionDiaryModel.BarcodeMatchResult?
    @State private var selectedProductID: String?
    @State private var selectedProductName: String?
    @State private var submittedCode: String?
    @State private var nutrition: CatalogFoodNutrition?
    @State private var memberDrafts: [String: FoodPortionContext.Draft] = [:]
    @State private var history: (request: FoodPortionHistoryRequest, amounts: [String: DiaryAmount])?
    @State private var resolvedRequest: FoodPortionHistoryRequest?
    @State private var isSaving = false
    @State private var errorMessage: String?

    init(model: NutritionDiaryModel, initialSlot: DiaryMealSlot, initialMealID: String? = nil) {
        self.model = model
        self.initialSlot = initialSlot
        self.initialMealID = initialMealID
        _selectedSlot = State(initialValue: initialSlot)  // state-init-ok
        _selectedPersonID = State(
            initialValue: model.activePersonID ?? model.people.first?.id ?? "")  // state-init-ok
    }

    private var otherPerson: NutritionPersonOption? {
        model.people.first(where: { $0.id != selectedPersonID })
    }

    private var currentCode: String { manualCode.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var historyRequest: FoodPortionHistoryRequest? {
        guard let selectedProductID, !selectedPersonID.isEmpty else { return nil }
        return .init(
            subject: .product(.init(productId: ProductCode(rawValue: selectedProductID))),
            personIDs: Set(model.people.map(\.id)).union([selectedPersonID]).sorted(),
            slot: selectedSlot)
    }

    private var portionContext: FoodPortionContext { nutrition?.portionContext ?? .init() }

    private func memberDraft(for id: String) -> FoodPortionContext.Draft {
        if let draft = memberDrafts[id] { return draft }
        let confirmed = history.flatMap { $0.request == historyRequest ? $0.amounts[id] : nil }
        return .init(confirmed ?? portionContext.defaultAmount)
    }

    private var assignments: [DiaryLogDraft.Assignment]? {
        guard let request = historyRequest, resolvedRequest == request, !isLookingUp,
            submittedCode == currentCode
        else { return nil }
        let diners = [selectedPersonID] + (logForBoth ? [otherPerson?.id].compactMap { $0 } : [])
        let portions = diners.compactMap { id -> DiaryLogDraft.Assignment? in
            guard let amount = portionContext.stored(memberDraft(for: id)) else { return nil }
            return (id, (amount.value, amount.unit), 1)
        }
        return portions.count == diners.count ? portions : nil
    }

    private func portionFields(for id: String, label: String) -> some View {
        FoodPortionFields(
            amountLabel: label, unitLabel: "Unit",
            draft: { memberDraft(for: id) }, setDraft: { memberDrafts[id] = $0 },
            portionContext: portionContext)
    }

    private func loadPortions() async {
        guard let request = historyRequest else { return }
        async let catalog = model.catalogNutrition(for: request.subject)
        async let amounts = request.fetch(using: model.client)
        let (loadedCatalog, loadedAmounts) = await (catalog, amounts)
        guard !Task.isCancelled, request == historyRequest else { return }
        if let loadedCatalog { nutrition = loadedCatalog }
        if let loadedAmounts { history = (request, loadedAmounts) }
        resolvedRequest = request
    }

    private func selectProduct(id: String?, name: String? = nil) {
        if selectedProductID != id {
            nutrition = nil
            memberDrafts = [:]
            history = nil
            resolvedRequest = nil
        }
        selectedProductID = id
        selectedProductName = name
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        ActionFailureNotice(message: errorMessage)
                    }
                }

                #if os(iOS)
                    if selectedProductID == nil, let scannerError {
                        Section("Scan package barcode") {
                            InlineLoadFailure(message: scannerError) { self.scannerError = nil }
                        }
                    } else if DataScannerViewController.isSupported && DataScannerViewController.isAvailable
                        && selectedProductID == nil
                    {
                        Section("Scan package barcode") {
                            NutritionBarcodeCameraView(resetToken: scanResetToken) { code in
                                guard !isLookingUp, !isSaving, code != lookupResult?.code else { return }
                                manualCode = code
                                Task { await lookup(code) }
                            } onUnavailable: { message in
                                scannerError = message
                            }
                            .frame(height: 220)
                            .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet))
                            .listRowInsets(EdgeInsets(top: 8, leading: 12, bottom: 8, trailing: 12))
                        }
                    }
                #endif

                Section("Barcode lookup") {
                    HStack(spacing: CubbyTokens.Space.sm) {
                        TextField("UPC / EAN barcode", text: $manualCode)
                            #if os(iOS)
                                .keyboardType(.numberPad)
                            #endif
                        CubbyButton("Look up", icon: .search, role: .secondary) {
                            Task { await lookup(manualCode) }
                        }
                        .disabled(currentCode.isEmpty || isLookingUp)
                    }
                    Text("Logs food straight to your diary without modifying household pantry inventory.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }

                if isLookingUp {
                    Section {
                        LoadingIndicator(label: "Checking Cubby products & barcode catalog")
                    }
                } else if let result = lookupResult, submittedCode == currentCode {
                    matchSection(result)
                }

                if let productName = selectedProductName, selectedProductID != nil,
                    submittedCode == currentCode
                {
                    Section("Portion & diner") {
                        LabeledContent("Product", value: productName)
                        MealSlotPicker(selection: $selectedSlot)
                        if !model.people.isEmpty {
                            DinerPicker(people: model.people, selection: $selectedPersonID)
                        }
                        if let other = otherPerson {
                            Toggle("Also log for \(other.name)", isOn: $logForBoth)
                        }
                        if resolvedRequest == historyRequest {
                            portionFields(for: selectedPersonID, label: "Amount")
                            if logForBoth, let other = otherPerson {
                                portionFields(for: other.id, label: "\(other.name)'s amount")
                            }
                        } else {
                            LoadingIndicator(label: "Loading portions")
                        }
                    }
                }
            }
            .task(id: historyRequest) { await loadPortions() }
            #if os(iOS)
                .onChange(of: currentCode) { _, code in
                    if code.isEmpty || (submittedCode != nil && code != submittedCode) {
                        scanResetToken += 1
                    }
                }
            #endif
            .navigationTitle("Barcode to log")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Log") {
                        Task { await saveSelectedProduct() }
                    }
                    .disabled(assignments == nil || isSaving)
                }
            }
            .interactiveDismissDisabled(isSaving)
        }
    }

    @ViewBuilder private func matchSection(_ result: NutritionDiaryModel.BarcodeMatchResult) -> some View {
        if !result.existingProducts.isEmpty {
            Section("In your Cubby products") {
                ForEach(result.existingProducts) { row in
                    Button {
                        selectProduct(id: row.id, name: row.title)
                    } label: {
                        HStack(spacing: CubbyTokens.Space.sm) {
                            Image(.product).foregroundStyle(CubbyTokens.interaction)
                            VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                                Text(row.title)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(CubbyTokens.foreground)
                                Text(row.id)
                                    .font(.cubbyCode)
                                    .foregroundStyle(CubbyTokens.graphiteSecondary)
                            }
                            Spacer()
                            if selectedProductID == row.id {
                                Image(.check).foregroundStyle(CubbyTokens.positive)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                }
            }
        } else {
            Section("New barcode (\(result.code))") {
                if let upc = result.upcLookup {
                    VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                        Text(upc.name.isEmpty ? "Unlabeled barcode item" : upc.name)
                            .font(.cubbyTitle)
                        if let brand = upc.manufacturerOrBrand {
                            Text(brand)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                    }
                } else {
                    Text("Not found in your Cubby products yet.")
                        .font(.callout)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
                CubbyButton(
                    "Create product catalog entry & select", icon: .add, role: .primary, fullWidth: true
                ) {
                    Task { await createProductFromBarcode(result.code) }
                }
                .disabled(isSaving)
            }
        }
    }

    private func lookup(_ raw: String) async {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed == currentCode, !isLookingUp, !isSaving else { return }
        selectProduct(id: nil)
        lookupResult = nil
        submittedCode = trimmed
        errorMessage = nil
        isLookingUp = true
        defer { isLookingUp = false }
        do {
            let result = try await model.lookupBarcode(trimmed)
            guard !Task.isCancelled, submittedCode == trimmed, trimmed == currentCode else { return }
            lookupResult = result
            if result.existingProducts.count == 1, let product = result.existingProducts.first {
                selectProduct(id: product.id, name: product.title)
            }
        } catch {
            guard !Task.isCancelled, submittedCode == trimmed, trimmed == currentCode else { return }
            errorMessage = error.userMessage
            #if os(iOS)
                scanResetToken += 1
            #endif
        }
    }

    private func createProductFromBarcode(_ code: String) async {
        guard !isSaving, !isLookingUp, submittedCode == code, currentCode == code,
            lookupResult?.code == code, lookupResult?.existingProducts.isEmpty == true
        else { return }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            let created = try await model.findOrCreateProduct(forBarcode: code)
            guard submittedCode == code, currentCode == code else { return }
            selectProduct(id: created.product.id.rawValue, name: created.product.name)
        } catch {
            guard submittedCode == code, currentCode == code else { return }
            errorMessage = error.userMessage
        }
    }

    private func saveSelectedProduct() async {
        guard submittedCode == currentCode, let productID = selectedProductID, let assignments, !isSaving
        else {
            return
        }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            try await model.saveFoodEntries(
                slot: selectedSlot, existingMealID: selectedSlot == initialSlot ? initialMealID : nil,
                sourceKind: "product",
                productID: productID, assignments: assignments, isEstimate: false)
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }
}

#if os(iOS)
    private struct NutritionBarcodeCameraView: UIViewControllerRepresentable {
        let resetToken: Int
        let onBarcode: (String) -> Void
        let onUnavailable: @MainActor (String) -> Void

        static let symbologies: [VNBarcodeSymbology] = [.ean13, .ean8, .upce, .code128, .itf14]

        func makeUIViewController(context: Context) -> DataScannerViewController {
            let controller = DataScannerViewController(
                recognizedDataTypes: [.barcode(symbologies: Self.symbologies)],
                qualityLevel: .balanced,
                recognizesMultipleItems: false,
                isHighFrameRateTrackingEnabled: false,
                isPinchToZoomEnabled: true,
                isGuidanceEnabled: true,
                isHighlightingEnabled: true)
            controller.delegate = context.coordinator
            return controller
        }

        func updateUIViewController(_ controller: DataScannerViewController, context: Context) {
            context.coordinator.onBarcode = onBarcode
            if context.coordinator.lastResetToken != resetToken {
                context.coordinator.lastResetToken = resetToken
                context.coordinator.resetLastReported()
            }
            guard !controller.isScanning, !context.coordinator.failedToStart else { return }
            do {
                try controller.startScanning()
            } catch {
                context.coordinator.failedToStart = true
                let message = "Scanner unavailable. \(error.userMessage)"
                Task { @MainActor in onUnavailable(message) }
            }
        }

        static func dismantleUIViewController(
            _ controller: DataScannerViewController, coordinator: Coordinator
        ) {
            controller.stopScanning()
        }

        func makeCoordinator() -> Coordinator {
            Coordinator(resetToken: resetToken, onBarcode: onBarcode)
        }

        final class Coordinator: NSObject, DataScannerViewControllerDelegate {
            var onBarcode: (String) -> Void
            var failedToStart = false
            var lastResetToken: Int
            private var lastReported: String?

            init(resetToken: Int, onBarcode: @escaping (String) -> Void) {
                self.lastResetToken = resetToken
                self.onBarcode = onBarcode
            }

            func resetLastReported() {
                lastReported = nil
            }

            func dataScanner(
                _ dataScanner: DataScannerViewController,
                didAdd addedItems: [RecognizedItem],
                allItems: [RecognizedItem]
            ) {
                for item in addedItems {
                    if case .barcode(let barcode) = item, let payload = barcode.payloadStringValue,
                        !payload.isEmpty, payload != lastReported
                    {
                        lastReported = payload
                        onBarcode(payload)
                        return
                    }
                }
            }
        }
    }
#endif
