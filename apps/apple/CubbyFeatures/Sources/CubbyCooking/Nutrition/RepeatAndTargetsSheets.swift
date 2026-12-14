import CubbyAppServices
import CubbyDesignSystem
import CubbyKit
import SwiftUI

/// Repeat Day or Repeat Meal onto the selected diary day (`meal.copyRange` and `meal.duplicate`).
struct RepeatMealDaySheet: View {
    let model: NutritionDiaryModel
    let focusedMeal: NutritionMeal?

    @Environment(\.dismiss) private var dismiss

    @State private var sourceDay: String
    @State private var targetDay: String
    @State private var sourceMeals: [EntityRow] = []
    @State private var isLoadingPreview = false
    @State private var isCopying = false
    @State private var errorMessage: String?

    init(model: NutritionDiaryModel, focusedMeal: NutritionMeal? = nil) {
        self.model = model
        self.focusedMeal = focusedMeal
        let defaultSource = NutritionFormat.shiftDay(model.day, by: -1) ?? model.day
        _sourceDay = State(initialValue: focusedMeal?.date.rawValue ?? defaultSource)  // state-init-ok
        _targetDay = State(initialValue: model.day)  // state-init-ok
    }

    private var sourceDateBinding: Binding<Date> {
        Binding(
            get: { HouseholdDay.date(from: sourceDay) ?? .now },
            set: { sourceDay = HouseholdDay.string(for: $0) })
    }

    private var targetDateBinding: Binding<Date> {
        Binding(
            get: { HouseholdDay.date(from: targetDay) ?? .now },
            set: { targetDay = HouseholdDay.string(for: $0) })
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

                if let meal = focusedMeal {
                    Section("Repeat meal") {
                        LabeledContent("Meal", value: meal.displayName)
                        DatePicker("Copy onto", selection: targetDateBinding, displayedComponents: .date)
                            .environment(\.timeZone, HouseholdDay.timeZone)
                        HStack(spacing: CubbyTokens.Space.xs) {
                            CubbyButton("Today", role: .quiet) {
                                targetDay = HouseholdDay.string(for: .now)
                            }
                            if let tomorrow = NutritionFormat.shiftDay(HouseholdDay.string(for: .now), by: 1)
                            {
                                CubbyButton("Tomorrow", role: .quiet) {
                                    targetDay = tomorrow
                                }
                            }
                        }
                        CubbyButton("Copy meal", icon: .copy, role: .primary, fullWidth: true) {
                            Task { await copySingleMeal(meal) }
                        }
                        .disabled(isCopying)
                    }
                } else {
                    Section("Copy from day") {
                        HStack(spacing: CubbyTokens.Space.xs) {
                            if let yesterday = NutritionFormat.shiftDay(model.day, by: -1) {
                                CubbyButton("Yesterday", role: sourceDay == yesterday ? .primary : .quiet) {
                                    sourceDay = yesterday
                                }
                            }
                            if let twoDaysAgo = NutritionFormat.shiftDay(model.day, by: -2) {
                                CubbyButton("2 days ago", role: sourceDay == twoDaysAgo ? .primary : .quiet) {
                                    sourceDay = twoDaysAgo
                                }
                            }
                            if let lastWeek = NutritionFormat.shiftDay(model.day, by: -7) {
                                CubbyButton("Last week", role: sourceDay == lastWeek ? .primary : .quiet) {
                                    sourceDay = lastWeek
                                }
                            }
                        }
                        DatePicker("Source day", selection: sourceDateBinding, displayedComponents: .date)
                            .environment(\.timeZone, HouseholdDay.timeZone)
                    }

                    Section {
                        if isLoadingPreview {
                            LoadingIndicator(label: "Checking meals on that day")
                        } else if sourceMeals.isEmpty {
                            Text("No meals recorded on this day.")
                                .font(.callout)
                                .foregroundStyle(CubbyTokens.graphiteSecondary)
                        } else {
                            ForEach(sourceMeals) { row in
                                HStack(spacing: CubbyTokens.Space.sm) {
                                    let slot = DiaryMealSlot.from(
                                        mealType: row.raw.recordValue("mealType")?.stringValue)
                                    Image(slot.icon)
                                        .foregroundStyle(AppDomain.cook.color)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(row.title)
                                            .font(.subheadline.weight(.medium))
                                        let foodCount = row.raw["foodEntries"]?.arrayValue?.count ?? 0
                                        let recipeCount = row.raw["recipes"]?.arrayValue?.count ?? 0
                                        Text("\(recipeCount) recipes · \(foodCount) food entries")
                                            .font(.caption)
                                            .foregroundStyle(CubbyTokens.graphiteSecondary)
                                    }
                                    Spacer()
                                    CubbyButton("Copy meal", role: .quiet) {
                                        Task { await copyMealID(row.id) }
                                    }
                                    .disabled(isCopying)
                                }
                            }
                        }
                    } header: {
                        Text(
                            "Meals on \(DatePresentation.format(day: sourceDay, as: .weekdayMonthDay) ?? sourceDay)"
                        )
                    } footer: {
                        Text("Copied meals are added as planned portions without duplicating photos.")
                    }

                    Section {
                        CubbyButton(
                            "Repeat entire day onto \(DatePresentation.format(day: targetDay, as: .monthDay) ?? targetDay)",
                            icon: .copy, role: .primary, fullWidth: true
                        ) {
                            Task { await copyWholeDay() }
                        }
                        .disabled(sourceMeals.isEmpty || isCopying)
                    }
                }
            }
            .navigationTitle(focusedMeal == nil ? "Repeat day or meal" : "Repeat meal")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
            .task(id: sourceDay) {
                guard focusedMeal == nil else { return }
                await loadSourcePreview()
            }
        }
    }

    private func loadSourcePreview() async {
        isLoadingPreview = true
        defer { isLoadingPreview = false }
        do {
            sourceMeals = try await model.previewMeals(on: sourceDay)
            errorMessage = nil
        } catch {
            if !Task.isCancelled { errorMessage = error.userMessage }
        }
    }

    private func copyWholeDay() async {
        errorMessage = nil
        isCopying = true
        defer { isCopying = false }
        do {
            _ = try await model.repeatDay(from: sourceDay, to: targetDay)
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }

    private func copySingleMeal(_ meal: NutritionMeal) async {
        await copyMealID(meal.id)
    }

    private func copyMealID(_ mealID: String) async {
        errorMessage = nil
        isCopying = true
        defer { isCopying = false }
        do {
            try await model.repeatMeal(mealID: mealID, to: targetDay)
            dismiss()
        } catch {
            errorMessage = error.userMessage
        }
    }
}

/// Editable per-person daily calorie & macro targets (stored locally on device until parent wires
/// server coaching program targets via `DailyNutritionConfiguration.targetsByPerson`).
struct NutritionTargetsSheet: View {
    let model: NutritionDiaryModel
    let configuration: DailyNutritionConfiguration

    @Environment(\.dismiss) private var dismiss

    @State private var selectedPersonID: String
    @State private var caloriesText = ""
    @State private var proteinText = ""
    @State private var carbsText = ""
    @State private var fatText = ""
    @State private var fiberText = ""

    init(model: NutritionDiaryModel, configuration: DailyNutritionConfiguration) {
        self.model = model
        self.configuration = configuration
        _selectedPersonID = State(
            initialValue: model.activePersonID ?? model.people.first?.id ?? "")  // state-init-ok
    }

    private var hasServerTarget: Bool {
        configuration.targetsByPerson[selectedPersonID] != nil
    }

    var body: some View {
        NavigationStack {
            Form {
                if model.people.count > 1 {
                    Section {
                        ChoiceStrip(
                            "Person",
                            selection: $selectedPersonID,
                            options: model.people.map { ($0.id, $0.name) }
                        )
                    }
                }

                if hasServerTarget {
                    Section {
                        Text(
                            "This member's daily budget comes from their active coaching program. Edit it in Program settings."
                        )
                        .font(.callout)
                        .foregroundStyle(CubbyTokens.graphiteSecondary)
                    }
                }

                Section {
                    targetField("Daily calories (kcal)", text: $caloriesText)
                    targetField("Protein (g)", text: $proteinText)
                    targetField("Carbs (g)", text: $carbsText)
                    targetField("Fat (g)", text: $fatText)
                    targetField("Fiber (g, optional)", text: $fiberText)

                    if let p = Double(proteinText), let c = Double(carbsText), let f = Double(fatText) {
                        let computed = p * 4 + c * 4 + f * 9
                        Button("Match calories to macros (\(NutritionFormat.kcal(computed)) kcal)") {
                            caloriesText = "\(Int(computed.rounded()))"
                        }
                        .font(.caption.weight(.medium))
                        .disabled(hasServerTarget)
                    }
                } header: {
                    Text("Daily budget")
                } footer: {
                    Text(
                        "Local budgets power remaining calories, projections, and both-budget portion splits on this device until coaching program targets sync."
                    )
                }
                .disabled(hasServerTarget)

                if !hasServerTarget && model.localTargets[selectedPersonID] != nil {
                    Section {
                        Button("Clear local target", role: .destructive) {
                            model.setLocalTarget(nil, for: selectedPersonID)
                            loadCurrentFields()
                        }
                    }
                }
            }
            .navigationTitle("Daily budgets")
            #if os(iOS)
                .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") {
                        saveCurrentTarget()
                        dismiss()
                    }
                    .disabled(hasServerTarget || parsedTarget == nil)
                }
            }
            .onAppear { loadCurrentFields() }
            .onChange(of: selectedPersonID) { _, _ in loadCurrentFields() }
        }
    }

    private var parsedTarget: NutritionBudgetTarget? {
        guard let cal = Double(caloriesText.trimmingCharacters(in: .whitespaces)), cal > 0,
            let p = Double(proteinText.trimmingCharacters(in: .whitespaces)), p >= 0,
            let c = Double(carbsText.trimmingCharacters(in: .whitespaces)), c >= 0,
            let f = Double(fatText.trimmingCharacters(in: .whitespaces)), f >= 0
        else { return nil }
        let fiber = Double(fiberText.trimmingCharacters(in: .whitespaces))
        return NutritionBudgetTarget(
            calories: cal, protein: p, carbs: c, fat: f,
            fiber: fiber.flatMap { $0 > 0 ? $0 : nil }, isLocalFallback: true)
    }

    private func targetField(_ title: String, text: Binding<String>) -> some View {
        LabeledContent(title) {
            TextField("0", text: text)
                .multilineTextAlignment(.trailing)
                #if os(iOS)
                    .keyboardType(.decimalPad)
                #endif
                .frame(maxWidth: 110)
        }
    }

    private func loadCurrentFields() {
        if let current = model.target(for: selectedPersonID) {
            caloriesText = "\(Int(current.calories.rounded()))"
            proteinText = ValueFormat.number(current.protein)
            carbsText = ValueFormat.number(current.carbs)
            fatText = ValueFormat.number(current.fat)
            fiberText = current.fiber.map { ValueFormat.number($0) } ?? ""
        } else {
            caloriesText = ""
            proteinText = ""
            carbsText = ""
            fatText = ""
            fiberText = ""
        }
    }

    private func saveCurrentTarget() {
        guard let target = parsedTarget, !selectedPersonID.isEmpty else { return }
        model.setLocalTarget(target, for: selectedPersonID)
    }
}
