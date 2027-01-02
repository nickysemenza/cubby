import CoreGraphics
import CubbyAppCore
import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import CubbyPhotoServices
import SwiftUI

#if os(iOS)
    import UIKit
#endif

/// Photo & Voice food estimation with correction-first review.
/// Uses on-device `FoundationModels` (multimodal vision for photos, text generation for voice/notes)
/// with deterministic fallback and full item-level editing before saving via `model.saveBatch`
/// (`diary.log` or `meal.saveFoods`, `isEstimate: true`).
struct PhotoVoiceEstimateSheet: View {
    enum Mode: Hashable {
        case photo
        case voice
    }

    let model: NutritionDiaryModel
    let initialSlot: DiaryMealSlot
    let initialMealID: String?

    @Environment(\.dismiss) private var dismiss

    @State private var mode: Mode
    @State private var selectedSlot: DiaryMealSlot
    @State private var selectedPersonID: String
    @State private var logForBoth = false
    @State private var secondPersonScale: Double = 1.0

    // Photo capture & estimation
    @State private var picking: PhotoPickerRequest?
    @State private var selectedCGImage: CGImage?
    @State private var photoHint = ""

    // Voice & text estimation
    @State private var voiceController = VoiceDictationController()
    @State private var spokenText = ""

    // Shared review & correction items
    @State private var acceptsCapture = false
    @State private var estimateID: UUID?
    private var isEstimating: Bool { estimateID != nil }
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

    private var hasInvalidNumbers: Bool { items.contains { $0.included && $0.hasInvalidNumbers } }

    /// Every included item, keeping a figure left blank as missing rather than zero.
    private var selectedPortion: MacroRollup {
        includedValidItems.reduce(into: MacroRollup()) { total, item in
            total = total + MacroRollup(manual: item.nutrientsDictionary, isEstimate: true)
        }
    }

    private var previewImpacts: [BudgetImpactPreview] {
        guard !includedValidItems.isEmpty, !selectedPersonID.isEmpty else { return [] }
        var portions = [selectedPersonID: selectedPortion]
        if logForBoth, let other = otherPerson {
            portions[other.id] = selectedPortion.scaled(by: secondPersonScale)
        }
        return model.budgetImpacts(portionsByPerson: portions)
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section {
                        ActionFailureNotice(message: errorMessage)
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
                    MealSlotPicker(selection: $selectedSlot)
                    if !model.people.isEmpty {
                        DinerPicker(people: model.people, selection: $selectedPersonID)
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
                    .disabled(isEstimating || isSaving)

                if hasInvalidNumbers {
                    NutritionWarningLine(
                        message: "Enter nonnegative nutrient values and a positive quantity with a unit.")
                }

                if !hasInvalidNumbers, !previewImpacts.isEmpty {
                    Section {
                        LiveBudgetImpactStrip(impacts: previewImpacts)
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
                        acceptsCapture = false
                        estimateID = nil
                        voiceController.stop()
                        dismiss()
                    }
                    .disabled(isSaving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save \(includedValidItems.count)") {
                        Task { await saveAll() }
                    }
                    .disabled(
                        includedValidItems.isEmpty || hasInvalidNumbers || isEstimating || isSaving
                            || selectedPersonID.isEmpty)
                }
            }
            .interactiveDismissDisabled(isSaving)
            .sheet(item: $picking) { request in AppHooks.photoPicker(request.mode) }
            .onChange(of: voiceController.transcript) { _, next in
                if !next.isEmpty {
                    spokenText = next
                }
            }
            .onChange(of: mode) {
                estimateID = nil
                voiceController.stop()
            }
            .onAppear { acceptsCapture = true }
            .onDisappear {
                acceptsCapture = false
                estimateID = nil
                voiceController.stop()
            }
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
            // Cubby's picker in select-only mode: library, camera or files; nothing is uploaded.
            CubbyButton(photoButtonTitle, icon: .photos, role: .secondary) {
                picking = PhotoPickerRequest(
                    mode: .selectOnly(title: "Meal photo", limit: 1) { items in
                        guard let item = items.first else { return }
                        Task { await loadPickedPhoto(item) }
                    })
            }
            .accessibilityIdentifier("estimate.photo.choose")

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
                    Task {
                        guard acceptsCapture, mode == .voice else { return }
                        await voiceController.toggleRecording()
                    }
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
                                    item.included ? CubbyTokens.interaction : CubbyTokens.graphiteSecondary
                                )
                                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(item.included ? "Included" : "Excluded")

                        TextField("Food name", text: $item.name)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(
                                item.included ? CubbyTokens.foreground : CubbyTokens.graphiteSecondary)

                        DestructiveButton {
                            items.removeAll { $0.id == item.id }
                        } label: {
                            Image(.delete)
                                .font(.caption)
                                .foregroundStyle(CubbyTokens.destructive)
                                .frame(minWidth: CubbyTokens.hitTarget, minHeight: CubbyTokens.hitTarget)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Remove \(item.name)")
                    }

                    HStack(spacing: CubbyTokens.Space.xs) {
                        TextField("Qty", text: $item.amountValueText)
                            .frame(minWidth: 58, idealWidth: 68)
                            #if os(iOS)
                                .keyboardType(.decimalPad)
                            #endif
                        TextField("unit", text: $item.amountUnit)
                            .frame(minWidth: 78, idealWidth: 96)
                            #if os(iOS)
                                .textInputAutocapitalization(.never)
                            #endif
                        Spacer()
                        if !item.included {
                            StatusPill(text: "Excluded", tone: .neutral, symbol: .excluded)
                        }
                        StatusPill(text: "Est.", tone: .warning)
                    }
                    .font(.caption)

                    HStack(spacing: CubbyTokens.Space.xs) {
                        compactMacroField("kcal", text: $item.caloriesText)
                        compactMacroField("P (g)", text: $item.proteinText)
                        compactMacroField("C (g)", text: $item.carbsText)
                        compactMacroField("F (g)", text: $item.fatText)
                    }
                    compactMacroField("Fiber (g)", text: $item.fiberText)
                }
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
        VStack(alignment: .leading, spacing: CubbyTokens.Space.xs) {
            Text(label)
                .font(.caption2)
                .foregroundStyle(CubbyTokens.graphiteSecondary)
            TextField("0", text: text)
                .font(.caption.monospacedDigit())
                .padding(.horizontal, CubbyTokens.Space.sm)
                .padding(.vertical, CubbyTokens.Space.xs)
                .background(CubbyTokens.well, in: RoundedRectangle(cornerRadius: CubbyTokens.Radius.well))
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
        }
    }

    // MARK: - Actions

    private func beginEstimate(replacingInput: Bool = true) -> UUID {
        let id = UUID()
        estimateID = id
        errorMessage = nil
        if replacingInput { items = [] }
        estimateNote = nil
        return id
    }

    private func loadPickedPhoto(_ item: PhotoSelectionItem) async {
        guard acceptsCapture, mode == .photo, !isSaving else { return }
        let id = beginEstimate()
        selectedCGImage = nil
        let hint = photoHint
        defer { if estimateID == id { estimateID = nil } }
        do {
            let file = try await item.materialize()
            let data = try await Task.detached(priority: .userInitiated) { try Data(contentsOf: file.url) }
                .value
            guard estimateID == id, mode == .photo else { return }
            guard let cgImage = FoodEstimateEngine.downscaleForVision(data) else {
                errorMessage = "Could not decode the selected image."
                return
            }
            selectedCGImage = cgImage
            await estimatePhoto(cgImage, hint: hint, id: id)
        } catch {
            guard estimateID == id, mode == .photo else { return }
            // device-error-ok: selected photo materialization
            errorMessage = error.localizedDescription
        }
    }

    private func estimateFromSelectedPhoto() async {
        guard acceptsCapture, let cgImage = selectedCGImage, mode == .photo, !isSaving else { return }
        let id = beginEstimate(replacingInput: false)
        defer { if estimateID == id { estimateID = nil } }
        await estimatePhoto(cgImage, hint: photoHint, id: id)
    }

    private func estimatePhoto(_ image: CGImage, hint: String, id: UUID) async {
        do {
            let result = try await FoodEstimateEngine.estimateFromPhoto(image, contextNote: hint)
            guard estimateID == id, mode == .photo else { return }
            items = result.items
            estimateNote = result.summaryNote ?? "Review each estimated food and tweak portions or macros."
        } catch {
            guard estimateID == id, mode == .photo else { return }
            // device-error-ok: the on-device model
            errorMessage = error.localizedDescription
            if items.isEmpty {
                items = [
                    EditableFoodEstimateItem(
                        name: hint.isEmpty ? "Meal from photo" : hint,
                        amountValue: 1, amountUnit: "serving",
                        calories: nil, protein: nil, carbs: nil, fat: nil)
                ]
            }
        }
    }

    private func estimateFromSpokenText() async {
        guard acceptsCapture, mode == .voice, !isSaving else { return }
        let id = beginEstimate()
        defer { if estimateID == id { estimateID = nil } }
        let result = await FoodEstimateEngine.estimateFromDescription(spokenText)
        guard estimateID == id, mode == .voice else { return }
        items = result.items
        estimateNote = result.summaryNote
    }

    private func saveAll() async {
        let toSave = includedValidItems
        guard !toSave.isEmpty, !hasInvalidNumbers, !isEstimating, !isSaving, !selectedPersonID.isEmpty
        else { return }
        errorMessage = nil
        isSaving = true
        defer { isSaving = false }
        do {
            var entries: [JSONValue] = []
            for item in toSave {
                let name = item.name.trimmingCharacters(in: .whitespacesAndNewlines)
                var assignments: [(String, (value: Double, unit: String)?, Double)] = [
                    (selectedPersonID, item.parsedAmount, 1.0)
                ]
                if logForBoth, let other = otherPerson {
                    let scaledAmount = item.parsedAmount.map {
                        let scaled = $0.value * secondPersonScale
                        let rounded = scaled < Double(Int.max) ? (scaled * 10).rounded() / 10 : scaled
                        return (value: max(0.01, rounded), unit: $0.unit)
                    }
                    assignments.append((other.id, scaledAmount, secondPersonScale))
                }
                for (personID, amount, scale) in assignments {
                    let baseNutrients = item.nutrientsDictionary
                    guard
                        baseNutrients.values.allSatisfy({ ($0 * scale).isFinite }),
                        amount?.value.isFinite != false
                    else {
                        errorMessage = "Enter smaller portions or nutrient amounts before saving."
                        return
                    }
                    let draft = DiaryLogDraft(
                        id: item.id.uuidString,
                        name: name,
                        source: .manual(nutrients: baseNutrients),
                        personID: personID,
                        amount: amount.map { DiaryAmount(value: $0.value, unit: $0.unit) },
                        isEstimate: true
                    )
                    entries.append(draft.entry(manualScale: scale))
                }
            }
            try await model.saveBatch(
                entries, slot: selectedSlot, mealID: selectedSlot == initialSlot ? initialMealID : nil)
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }
}
