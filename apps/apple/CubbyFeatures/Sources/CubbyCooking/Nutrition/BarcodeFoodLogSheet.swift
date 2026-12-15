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
    @State private var isLookingUp = false
    @State private var lookupResult: NutritionDiaryModel.BarcodeMatchResult?
    @State private var selectedProductID: String?
    @State private var selectedProductName: String?
    @State private var amountValueText = "1"
    @State private var amountUnit = "serving"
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

    private var parsedAmount: (value: Double, unit: String)? {
        guard let value = Double(amountValueText.trimmingCharacters(in: .whitespaces)), value > 0 else {
            return nil
        }
        let unit = amountUnit.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !unit.isEmpty else { return nil }
        return (value, unit)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        Text(errorMessage)
                            .font(.callout)
                            .foregroundStyle(CubbyTokens.destructive)
                    }
                }

                #if os(iOS)
                    if DataScannerViewController.isSupported && DataScannerViewController.isAvailable
                        && selectedProductID == nil
                    {
                        Section("Scan package barcode") {
                            NutritionBarcodeCameraView { code in
                                guard !isLookingUp, code != lookupResult?.code else { return }
                                manualCode = code
                                Task { await lookup(code) }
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
                        .disabled(manualCode.trimmingCharacters(in: .whitespaces).isEmpty || isLookingUp)
                    }
                    Text("Logs food straight to your diary without modifying household pantry inventory.")
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }

                if isLookingUp {
                    Section {
                        LoadingIndicator(label: "Checking Cubby products & barcode catalog")
                    }
                } else if let result = lookupResult {
                    matchSection(result)
                }

                if let productName = selectedProductName, selectedProductID != nil {
                    Section("Portion & diner") {
                        LabeledContent("Product", value: productName)
                        Picker("Meal", selection: $selectedSlot) {
                            ForEach(DiaryMealSlot.allCases.filter { $0 != .unslotted }) { slot in
                                Label(slot.title, icon: slot.icon).tag(slot)
                            }
                        }
                        if !model.people.isEmpty {
                            Picker("For", selection: $selectedPersonID) {
                                ForEach(model.people) { person in
                                    Text(person.name).tag(person.id)
                                }
                            }
                        }
                        if let other = otherPerson {
                            Toggle("Also log for \(other.name)", isOn: $logForBoth)
                        }
                        HStack(spacing: CubbyTokens.Space.sm) {
                            TextField("Amount", text: $amountValueText)
                                #if os(iOS)
                                    .keyboardType(.decimalPad)
                                #endif
                            Picker("Unit", selection: $amountUnit) {
                                ForEach(["serving", "g", "oz", "each", "ml", "cup"], id: \.self) { unit in
                                    Text(unit).tag(unit)
                                }
                            }
                            .labelsHidden()
                        }
                    }
                }
            }
            .navigationTitle("Barcode to log")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Log") {
                        Task { await saveSelectedProduct() }
                    }
                    .disabled(selectedProductID == nil || parsedAmount == nil || isSaving)
                }
            }
        }
    }

    @ViewBuilder private func matchSection(_ result: NutritionDiaryModel.BarcodeMatchResult) -> some View {
        if !result.existingProducts.isEmpty {
            Section("In your Cubby products") {
                ForEach(result.existingProducts) { row in
                    Button {
                        selectedProductID = row.id
                        selectedProductName = row.title
                    } label: {
                        HStack(spacing: CubbyTokens.Space.sm) {
                            Image(.product).foregroundStyle(CubbyTokens.interaction)
                            VStack(alignment: .leading, spacing: 2) {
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
                    VStack(alignment: .leading, spacing: 4) {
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
        guard !trimmed.isEmpty else { return }
        errorMessage = nil
        isLookingUp = true
        defer { isLookingUp = false }
        do {
            let result = try await model.lookupBarcode(trimmed)
            lookupResult = result
            if let first = result.existingProducts.first {
                selectedProductID = first.id
                selectedProductName = first.title
            } else {
                selectedProductID = nil
                selectedProductName = nil
            }
        } catch {
            errorMessage = error.userMessage
        }
    }

    private func createProductFromBarcode(_ code: String) async {
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            let created = try await model.findOrCreateProduct(forBarcode: code)
            selectedProductID = created.product.id.rawValue
            selectedProductName = created.product.name
        } catch {
            errorMessage = error.userMessage
        }
    }

    private func saveSelectedProduct() async {
        guard let productID = selectedProductID, let amount = parsedAmount, !selectedPersonID.isEmpty else {
            return
        }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        var assignments: [(String, (value: Double, unit: String)?, Double)] = [
            (selectedPersonID, amount, 1.0)
        ]
        if logForBoth, let other = otherPerson {
            assignments.append((other.id, amount, 1.0))
        }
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
        let onBarcode: (String) -> Void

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
            try? controller.startScanning()
            return controller
        }

        func updateUIViewController(_ controller: DataScannerViewController, context: Context) {
            context.coordinator.onBarcode = onBarcode
            if !controller.isScanning {
                try? controller.startScanning()
            }
        }

        static func dismantleUIViewController(
            _ controller: DataScannerViewController, coordinator: Coordinator
        ) {
            controller.stopScanning()
        }

        func makeCoordinator() -> Coordinator {
            Coordinator(onBarcode: onBarcode)
        }

        final class Coordinator: NSObject, DataScannerViewControllerDelegate {
            var onBarcode: (String) -> Void
            private var lastReported: String?

            init(onBarcode: @escaping (String) -> Void) {
                self.onBarcode = onBarcode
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
