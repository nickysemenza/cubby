import CoreGraphics
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import PhotosUI
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// Photo & Voice food estimation with correction-first review.
/// Uses on-device `FoundationModels` (multimodal vision for photos, text generation for voice/notes)
/// with deterministic fallback and full item-level editing before saving via `meal.saveFood` (`isEstimate: true`).
struct PhotoVoiceEstimateSheet: View {
    enum Mode: Hashable {
        case photo
        case voice
    }

    let model: NutritionDiaryModel
    let initialMode: Mode
    let initialSlot: DiaryMealSlot
    let initialMealID: String?

    @Environment(\.dismiss) private var dismiss

    @State private var mode: Mode
    @State private var selectedSlot: DiaryMealSlot
    @State private var selectedPersonID: String
    @State private var logForBoth = false
    @State private var secondPersonScale: Double = 1.0

    // Photo capture & estimation
    @State private var pickerItem: PhotosPickerItem?
    @State private var selectedCGImage: CGImage?
    @State private var showingCamera = false
    @State private var photoHint = ""

    // Voice & text estimation
    @State private var voiceController = VoiceDictationController()
    @State private var spokenText = ""

    // Shared review & correction items
    @State private var isEstimating = false
    @State private var items: [EditableFoodEstimateItem] = []
    @State private var estimateNote: String?
    @State private var isSaving = false
    @State private var errorMessage: String?

    init(
        model: NutritionDiaryModel,
        initialMode: Mode,
        initialSlot: DiaryMealSlot,
        initialMealID: String? = nil
    ) {
        self.model = model
        self.initialMode = initialMode
        self.initialSlot = initialSlot
        self.initialMealID = initialMealID
        _mode = State(initialValue: initialMode)  // state-init-ok
        _selectedSlot = State(initialValue: initialSlot)  // state-init-ok
        _selectedPersonID = State(
            initialValue: model.activePersonID ?? model.people.first?.id ?? "")  // state-init-ok
    }

    private var otherPerson: NutritionPersonOption? {
        model.people.first(where: { $0.id != selectedPersonID })
    }

    private var includedValidItems: [EditableFoodEstimateItem] {
        items.filter { $0.included && $0.isValid }
    }

    private var totalSelectedMacros: (calories: Double, protein: Double, carbs: Double, fat: Double) {
        includedValidItems.reduce((0, 0, 0, 0)) { acc, item in
            (
                acc.0 + (item.calories ?? 0),
                acc.1 + (item.protein ?? 0),
                acc.2 + (item.carbs ?? 0),
                acc.3 + (item.fat ?? 0)
            )
        }
    }

    private var previewImpacts: [BudgetImpactPreview] {
        guard !includedValidItems.isEmpty, !selectedPersonID.isEmpty else { return [] }
        let totals = totalSelectedMacros
        var deltas: [String: (calories: Double, protein: Double, carbs: Double, fat: Double)] = [
            selectedPersonID: totals
        ]
        if logForBoth, let other = otherPerson {
            deltas[other.id] = (
                totals.calories * secondPersonScale,
                totals.protein * secondPersonScale,
                totals.carbs * secondPersonScale,
                totals.fat * secondPersonScale
            )
        }
        return model.budgetImpacts(deltasByPerson: deltas)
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

                Section {
                    ChoiceStrip(
                        "Capture mode",
                        selection: $mode,
                        options: [(.photo, "Photo estimate"), (.voice, "Voice & note")]
                    )
                }

                Section("Meal & diner") {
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
                        if logForBoth {
                            Picker("\(other.name)'s share", selection: $secondPersonScale) {
                                Text("Same (1×)").tag(1.0)
                                Text("Three-quarters (0.75×)").tag(0.75)
                                Text("Half (0.5×)").tag(0.5)
                                Text("Larger (1.25×)").tag(1.25)
                            }
                        }
                    }
                }

                if mode == .photo {
                    photoCaptureSection
                } else {
                    voiceCaptureSection
                }

                if isEstimating {
                    Section {
                        LoadingIndicator(label: "Estimating foods & macros on device")
                    }
                }

                reviewAndCorrectionSection

                if !previewImpacts.isEmpty {
                    Section {
                        BothBudgetsImpactCard(impacts: previewImpacts)
                    }
                }
            }
            .navigationTitle(mode == .photo ? "Photo estimate" : "Voice estimate")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        voiceController.stop()
                        dismiss()
                    }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save \(includedValidItems.count)") {
                        Task { await saveAll() }
                    }
                    .disabled(includedValidItems.isEmpty || isSaving || selectedPersonID.isEmpty)
                }
            }
            .onChange(of: pickerItem) { _, next in
                guard let next else { return }
                Task { await loadPickedPhoto(next) }
            }
            .onChange(of: voiceController.transcript) { _, next in
                if !next.isEmpty {
                    spokenText = next
                }
            }
            .onDisappear {
                voiceController.stop()
            }
            #if os(iOS)
                .sheet(isPresented: $showingCamera) {
                    NutritionCameraPicker { image in
                        selectedCGImage = image
                        Task { await estimateFromSelectedPhoto() }
                    }
                }
            #endif
        }
    }

    // MARK: - Photo Section

    private var photoCaptureSection: some View {
        Section("Meal photo") {
            if let cgImage = selectedCGImage {
                Image(decorative: cgImage, scale: 1)
                    .resizable()
                    .scaledToFit()
                    .frame(maxHeight: 210)
                    .frame(maxWidth: .infinity)
                    .clipShape(RoundedRectangle(cornerRadius: CubbyTokens.Radius.sheet))
            }

            let photoButtonTitle = selectedCGImage == nil ? "Choose photo" : "Change photo"
            HStack(spacing: CubbyTokens.Space.sm) {
                #if os(iOS)
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        CubbyButton("Take photo", icon: .camera, role: .secondary) {
                            showingCamera = true
                        }
                    }
                #endif
                PhotosPicker(selection: $pickerItem, matching: .images) {
                    Label(photoButtonTitle, systemImage: CubbyIcon.photos.systemName)
                        .font(.subheadline.weight(.semibold))
                }
                .buttonStyle(.cubbySecondary)
            }

            TextField("Optional context (e.g. half portion, olive oil on salad)", text: $photoHint)

            if selectedCGImage != nil {
                CubbyButton(
                    "Estimate from photo", icon: .ai, role: .primary, fullWidth: true
                ) {
                    Task { await estimateFromSelectedPhoto() }
                }
                .disabled(isEstimating)
            }

            if let unavailable = FoodEstimateEngine.photoUnavailableReason {
                Text(unavailable)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }
        }
    }

    // MARK: - Voice Section

    private var voiceCaptureSection: some View {
        Section("Describe what you ate") {
            HStack(spacing: CubbyTokens.Space.sm) {
                CubbyButton(
                    voiceController.isRecording ? "Stop listening" : "Dictate meal",
                    icon: voiceController.isRecording ? .stop : .activity,
                    role: voiceController.isRecording ? .destructive : .secondary
                ) {
                    Task { await voiceController.toggleRecording() }
                }
                if voiceController.isRecording {
                    StatusPill(text: "Listening", tone: .warning, symbol: .activity)
                }
            }

            if let status = voiceController.statusMessage {
                Text(status)
                    .font(.caption)
                    .foregroundStyle(CubbyTokens.graphiteSecondary)
            }

            TextField(
                "e.g. 2 scrambled eggs, slice of sourdough toast with butter, oat latte",
                text: $spokenText,
                axis: .vertical
            )
            .lineLimit(3...6)

            CubbyButton(
                "Estimate items & macros", icon: .ai, role: .primary, fullWidth: true
            ) {
                voiceController.stop()
                Task { await estimateFromSpokenText() }
            }
            .disabled(spokenText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isEstimating)
        }
    }

    // MARK: - Review & Correction Section

    private var reviewAndCorrectionSection: some View {
        Section {
            if let estimateNote {
                HStack(alignment: .top, spacing: CubbyTokens.Space.xs) {
                    Image(.info)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    Text(estimateNote)
                        .font(.caption)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                }
            }

            ForEach($items) { $item in
                VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
                    HStack(spacing: CubbyTokens.Space.xs) {
                        Button {
                            item.included.toggle()
                        } label: {
                            Image(item.included ? .checkboxChecked : .checkbox)
                                .foregroundStyle(
                                    item.included ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(item.included ? "Included" : "Excluded")

                        TextField("Food name", text: $item.name)
                            .font(.subheadline.weight(.semibold))

                        Button(role: .destructive) {
                            items.removeAll { $0.id == item.id }
                        } label: {
                            Image(.delete)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove \(item.name)")
                    }

                    HStack(spacing: CubbyTokens.Space.xs) {
                        TextField("Qty", text: $item.amountValueText)
                            .frame(width: 58)
                            #if os(iOS)
                                .keyboardType(.decimalPad)
                            #endif
                        TextField("unit", text: $item.amountUnit)
                            .frame(width: 78)
                            #if os(iOS)
                                .textInputAutocapitalization(.never)
                            #endif
                        Spacer()
                        StatusPill(text: "Est.", tone: .warning)
                    }
                    .font(.caption)

                    HStack(spacing: CubbyTokens.Space.xs) {
                        compactMacroField("kcal", text: $item.caloriesText)
                        compactMacroField("P (g)", text: $item.proteinText)
                        compactMacroField("C (g)", text: $item.carbsText)
                        compactMacroField("F (g)", text: $item.fatText)
                    }
                }
                .opacity(item.included ? 1 : 0.45)
                .padding(.vertical, CubbyTokens.Space.xs)
            }

            Button {
                items.append(
                    EditableFoodEstimateItem(
                        name: "", amountValue: 1, amountUnit: "serving",
                        calories: nil, protein: nil, carbs: nil, fat: nil))
            } label: {
                Label("Add item manually", icon: .add)
                    .font(.subheadline.weight(.medium))
            }
        } header: {
            Text("Review & correct before saving")
        } footer: {
            Text("Every saved estimate is flagged as a rough estimate (~) and can be edited later.")
        }
    }

    private func compactMacroField(_ label: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label)
                .font(.caption2)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            TextField("0", text: text)
                .font(.caption.monospacedDigit())
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .background(CubbyTokens.well, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well))
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
        }
    }

    // MARK: - Actions

    private func loadPickedPhoto(_ item: PhotosPickerItem) async {
        errorMessage = nil
        do {
            guard let data = try await item.loadTransferable(type: Data.self),
                let cgImage = FoodEstimateEngine.downscaleForVision(data)
            else {
                errorMessage = "Could not decode the selected image."
                return
            }
            selectedCGImage = cgImage
            await estimateFromSelectedPhoto()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func estimateFromSelectedPhoto() async {
        guard let cgImage = selectedCGImage else { return }
        errorMessage = nil
        isEstimating = true
        defer { isEstimating = false }
        do {
            let result = try await FoodEstimateEngine.estimateFromPhoto(cgImage, contextNote: photoHint)
            items = result.items
            estimateNote = result.summaryNote ?? "Review each estimated food and tweak portions or macros."
        } catch {
            estimateNote = error.localizedDescription
            if items.isEmpty {
                items = [
                    EditableFoodEstimateItem(
                        name: photoHint.isEmpty ? "Meal from photo" : photoHint,
                        amountValue: 1, amountUnit: "serving",
                        calories: nil, protein: nil, carbs: nil, fat: nil)
                ]
            }
        }
    }

    private func estimateFromSpokenText() async {
        errorMessage = nil
        isEstimating = true
        defer { isEstimating = false }
        let result = await FoodEstimateEngine.estimateFromDescription(spokenText)
        items = result.items
        estimateNote = result.summaryNote
    }

    private func saveAll() async {
        let toSave = includedValidItems
        guard !toSave.isEmpty, !selectedPersonID.isEmpty else { return }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            let mealID: String
            if let initialMealID {
                mealID = initialMealID
            } else {
                mealID = try await model.ensureMealID(for: selectedSlot)
            }
            var entries: [JSONValue] = []
            for item in toSave {
                let name = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
                var assignments: [(String, (value: Double, unit: String)?, Double)] = [
                    (selectedPersonID, item.parsedAmount, 1.0)
                ]
                if logForBoth, let other = otherPerson {
                    let scaledAmount = item.parsedAmount.map {
                        (
                            value: max(0.01, ($0.value * secondPersonScale * 10).rounded() / 10),
                            unit: $0.unit
                        )
                    }
                    assignments.append((other.id, scaledAmount, secondPersonScale))
                }
                for (personID, amount, scale) in assignments {
                    var entry: [String: JSONValue] = [
                        "mealId": .string(mealID), "ledgerPartyId": .string(personID),
                        "sourceKind": .string("manual"), "name": .string(name), "isEstimate": .bool(true),
                        "nutrients": .object(item.nutrientsDictionary.mapValues { .number($0 * scale) }),
                    ]
                    if let amount {
                        entry["amount"] = .object([
                            "value": .number(amount.value), "unit": .string(amount.unit),
                        ])
                    } else {
                        entry["amount"] = .null
                    }
                    entries.append(.object(entry))
                }
            }
            try await model.saveBatch(entries)
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }
}

#if os(iOS)
    private struct NutritionCameraPicker: UIViewControllerRepresentable {
        let onCapture: (CGImage) -> Void
        @Environment(\.dismiss) private var dismiss

        func makeUIViewController(context: Context) -> UIImagePickerController {
            let picker = UIImagePickerController()
            picker.sourceType = .camera
            picker.delegate = context.coordinator
            return picker
        }

        func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

        func makeCoordinator() -> Coordinator {
            Coordinator(onCapture: onCapture, dismiss: dismiss)
        }

        final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
            let onCapture: (CGImage) -> Void
            let dismiss: DismissAction

            init(onCapture: @escaping (CGImage) -> Void, dismiss: DismissAction) {
                self.onCapture = onCapture
                self.dismiss = dismiss
            }

            func imagePickerController(
                _ picker: UIImagePickerController,
                didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
            ) {
                if let image = info[.originalImage] as? UIImage,
                    let data = image.jpegData(compressionQuality: 0.85),
                    let cgImage = FoodEstimateEngine.downscaleForVision(data)
                {
                    onCapture(cgImage)
                }
                dismiss()
            }

            func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
                dismiss()
            }
        }
    }
#endif
